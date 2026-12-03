'use strict';

import fs from 'fs';
import path from 'path';
import { foldSearchText } from '@augmentd-labs/canvas-synapsd/src/utils/search-text.js';
import { classifyDocument } from '../../db/classifier.js';
import { currentActor, currentHandler } from '../../runtime/actor.js';

/**
 * Workspace transaction log: what was ingested, changed, filed, unfiled and
 * deleted, one JSON object per line in `<var>/log/transactions.jsonl`.
 *
 * The source is synapsd's write journal, which reports every committed
 * document write, including the ones that emit no events (rule links, trash
 * moves, imports). Tree changes come from the workspace's tree events.
 *
 * A line (keys in this order, absent when empty):
 *   { ts, op, id, schema, title, paths, by, via, origin, handler, causedBy,
 *     from, url, mime, features, moved, recursive, silent }
 *
 *   op      insert | update | move | link | unlink | delete, or tree.path.* / tree.* for a tree change
 *   paths   tree-qualified: ctx:/a/b, dir:/a, backends:/imap/account/INBOX
 *   by      user:<email> | user:owner | agent:<name> | share-token for a request,
 *           else the automation origin (rule, hook, backfill, …) or `system`
 *   via     client app and device of the request, when known
 *   origin, causedBy   provenance of an automated write (causedBy = the
 *           triggering eventId, as in the hook run log)
 *   handler the rule id or hook file whose run made the write, as in the hook
 *           run log. A folder a rule creates while filing has it too.
 *
 * A `link` leaves the context root out of `paths`: every document is there,
 * so it says nothing about where the document was filed.
 *
 * Read it with tail, grep and jq, or through `query()`.
 *
 * Rotation: at maxBytes the file becomes `.1`, `.1` becomes `.2`, up to
 * `keep` older generations. Writes are buffered and appended in the
 * background; a failing disk never fails a document write.
 */

const DEFAULTS = Object.freeze({ enabled: true, maxBytes: 16 * 1024 * 1024, keep: 5 });
const FLUSH_MS = 250;
const HYDRATE_MAX = 500;
const TITLE_CAP = 200;
export const TRANSACTION_OPS = Object.freeze(['insert', 'update', 'move', 'link', 'unlink', 'delete']);
const TREE_EVENTS = ['tree.created', 'tree.renamed', 'tree.deleted',
    'tree.path.inserted', 'tree.path.moved', 'tree.path.copied', 'tree.path.removed',
    'tree.layer.merged', 'tree.layer.subtracted'];

const clip = (value) => {
    if (typeof value !== 'string' || !value) return undefined;
    const line = value.replace(/\s+/g, ' ').trim();
    return line.length > TITLE_CAP ? `${line.slice(0, TITLE_CAP)}…` : line || undefined;
};

const selectorPaths = (selector) => {
    if (selector == null) return [];
    if (typeof selector === 'string') return [selector];
    if (Array.isArray(selector)) return selector.filter((p) => typeof p === 'string');
    return [selector.paths ?? selector.path ?? []].flat().filter((p) => typeof p === 'string' && p);
};

/** What a reader needs to recognise a document without opening it. */
export function describeDocument(document) {
    if (!document) return {};
    const c = classifyDocument(document, {});
    const data = document.data || {};
    const title = c.subject || data.title || data.label || data.name || data.displayName || c.filename
        || (typeof c.body === 'string' && !c.url ? c.body : null) || c.url;
    return {
        schema: typeof document.schema === 'string' ? document.schema.replace(/^data\/schema\//, '') : undefined,
        title: clip(title),
        from: c.from || c.sender || undefined,
        url: c.url && c.url !== title ? c.url : undefined,
        mime: c.mime && c.mime !== 'application/json' ? c.mime : undefined,
    };
}

export default class TransactionLog {
    #workspace;
    #queue = [];
    #timer = null;
    #writing = Promise.resolve();
    #size = null;
    #treeListener = null;

    constructor({ workspace }) {
        this.#workspace = workspace;
    }

    get settings() {
        const configured = this.#workspace.config?.transactions || {};
        return {
            enabled: configured.enabled !== false,
            maxBytes: Number(configured.maxBytes) > 0 ? Number(configured.maxBytes) : DEFAULTS.maxBytes,
            keep: Number.isInteger(configured.keep) && configured.keep >= 0 ? configured.keep : DEFAULTS.keep,
        };
    }

    get filePath() { return path.join(this.#workspace.varLogPath, 'transactions.jsonl'); }

    /**
     * synapsd `onJournal` sink. Synchronous and cheap: the entry is queued as it arrived.
     * Lines are stamped in queue order, so the file is in time order.
     */
    record(entry) {
        if (!this.settings.enabled) return;
        this.#queue.push({ entry, actor: currentActor(), handler: currentHandler(), at: Date.now() });
        this.#schedule();
    }

    /** Log tree changes of this workspace until `stop()`. */
    start() {
        this.stop();
        const log = this;
        this.#treeListener = function (payload = {}) {
            if (!TREE_EVENTS.includes(this.event) || !log.settings.enabled) return;
            log.#queue.push({ tree: { event: this.event, payload }, actor: currentActor(), handler: currentHandler(), at: Date.now() });
            log.#schedule();
        };
        this.#workspace.on('tree.**', this.#treeListener);
    }

    stop() {
        if (this.#treeListener) this.#workspace.off('tree.**', this.#treeListener);
        this.#treeListener = null;
    }

    #schedule() {
        if (this.#timer) return;
        this.#timer = setTimeout(() => { this.#timer = null; this.flush().catch(() => {}); }, FLUSH_MS);
        this.#timer.unref?.();
    }

    /** Write everything queued so far. Resolves when it is on disk (or was dropped on a write error). */
    flush() {
        const batch = this.#queue;
        this.#queue = [];
        if (batch.length) {
            this.#writing = this.#writing.then(async () => {
                const lines = [];
                for (const item of batch) lines.push(...await this.#lines(item));
                if (lines.length) await this.#append(`${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
            }).catch(() => { this.#size = null; });
        }
        return this.#writing;
    }

    #treeName(selector, fallback) {
        const ref = selector && typeof selector === 'object' && !Array.isArray(selector) ? (selector.tree ?? selector.treeId) : null;
        if (!ref) return fallback;
        try { return this.#workspace.db?.getTree(ref)?.name || String(ref); } catch { return String(ref); }
    }

    #qualify(selector, kind) {
        const name = this.#treeName(selector, kind);
        const prefix = name === 'context' ? 'ctx' : name === 'directory' ? 'dir' : name;
        return selectorPaths(selector).map((p) => `${prefix}:${p.startsWith('/') ? p : `/${p}`}`);
    }

    // Names a file location the way the storage API addresses it,
    // `stored://<backend>/<key>`. A mounted folder keeps its files under a
    // device path (`file://<device>/<abs>`), which says nothing to a reader.
    // A location that is not on a backend of this workspace stays as it is.
    async #locationNames(document) {
        const names = new Map();
        if ((document?.locations || []).some((location) => !String(location?.url).startsWith('stored://'))) {
            try {
                for (const { url, backend, key } of await this.#workspace.documentByteEndpoints(document)) names.set(url, `stored://${backend}/${key}`);
            } catch { /* the url is the name */ }
        }
        return (url) => names.get(url) ?? url;
    }

    async #lines({ entry, tree, actor, handler, at }) {
        if (tree) return [this.#treeLine(tree, actor, handler, at)];
        const { ids = [], provenance } = entry;
        let documents = entry.documents;
        if (!documents && ids.length <= HYDRATE_MAX) {
            documents = await Promise.all(ids.map(async (id) => {
                try { return await this.#workspace.db.get(id); } catch { return null; }
            }));
        }
        const automated = provenance?.origin && provenance.origin !== 'user' ? provenance.origin : null;
        const placed = [...this.#qualify(entry.context, 'context'), ...this.#qualify(entry.directory, 'directory')];
        const shared = {
            paths: entry.op === 'link' ? placed.filter((p) => p !== 'ctx:/') : placed,
            by: automated || actor?.by || 'system',
            via: automated ? undefined : actor?.via,
            origin: automated || undefined,
            handler: handler || undefined,
            causedBy: provenance?.causedBy || undefined,
        };
        const features = (entry.features || []).filter((key) => !key.startsWith('data/schema/'));
        const moves = new Map((entry.moves || []).map((move) => [move.id, move]));
        const ts = new Date(at).toISOString();
        const moved = await Promise.all(ids.map(async (id, index) => {
            const move = moves.get(id);
            if (!move) return undefined;
            const name = await this.#locationNames(documents?.[index]);
            return { from: [move.from ?? []].flat().map(name), to: [move.to ?? []].flat().map(name) };
        }));
        return ids.map((id, index) => {
            const described = describeDocument(documents?.[index]);
            return {
                ts, op: entry.op, id,
                schema: described.schema, title: described.title,
                paths: shared.paths.length ? shared.paths : undefined,
                by: shared.by, via: shared.via, origin: shared.origin, handler: shared.handler, causedBy: shared.causedBy,
                from: described.from, url: described.url, mime: described.mime,
                features: features.length ? features : undefined,
                moved: moved[index],
                recursive: entry.recursive || undefined,
                silent: entry.silent || undefined,
            };
        });
    }

    #treeLine({ event, payload }, actor, handler, at) {
        const name = this.#treeName({ tree: payload.treeId ?? payload.treeName ?? payload.id }, payload.treeName || payload.name || undefined);
        const prefix = name === 'context' ? 'ctx' : name === 'directory' ? 'dir' : name;
        const qualify = (p) => (typeof p === 'string' && p ? `${prefix ?? 'tree'}:${p}` : null);
        const paths = [payload.path, payload.pathFrom, payload.pathTo].map(qualify).filter(Boolean);
        const automated = payload.origin && payload.origin !== 'user' ? payload.origin : null;
        return {
            ts: new Date(at).toISOString(), op: event,
            // A tree-level change names the tree; a layer merge names the layer it folded.
            title: event.startsWith('tree.path.') ? undefined : (event.startsWith('tree.layer.') ? payload.source : name) || undefined,
            paths: paths.length ? paths : undefined,
            by: automated || actor?.by || 'system', via: automated ? undefined : actor?.via,
            origin: automated || undefined, handler: handler || undefined,
            causedBy: payload.causedBy || undefined,
            moved: payload.pathFrom && payload.pathTo ? { from: qualify(payload.pathFrom), to: qualify(payload.pathTo) } : undefined,
            recursive: payload.recursive || undefined,
        };
    }

    async #append(text) {
        const file = this.filePath;
        const { maxBytes, keep } = this.settings;
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        if (this.#size === null) this.#size = await fs.promises.stat(file).then((s) => s.size, () => 0);
        const bytes = Buffer.byteLength(text);
        if (this.#size > 0 && this.#size + bytes > maxBytes) {
            if (keep === 0) await fs.promises.rm(file, { force: true });
            for (let n = keep; n >= 1; n--) {
                await fs.promises.rename(n === 1 ? file : `${file}.${n - 1}`, `${file}.${n}`).catch(() => {});
            }
            this.#size = 0;
        }
        await fs.promises.appendFile(file, text, 'utf8');
        this.#size += bytes;
    }

    /**
     * Read the log, newest first.
     * @param {Object} [filter]
     * @param {number} [filter.limit=100] - at most 1000
     * @param {string} [filter.before] - the previous page's `nextBefore`; a plain ISO time also works
     * @param {string} [filter.since] - ISO time, inclusive
     * @param {string} [filter.until] - ISO time, exclusive
     * @param {string|string[]} [filter.op] - exact op, or `tree` for every tree change
     * @param {string} [filter.schema] - `email`, `message/email`, or a parent such as `message`
     * @param {string} [filter.by] - exact (`rule`) or prefix (`agent:`, `user:`)
     * @param {string} [filter.handler] - rule id or hook file that made the write
     * @param {string} [filter.path] - tree-qualified path prefix (`ctx:/projects`), or a bare path matched in any tree
     * @param {number} [filter.documentId]
     * @param {string} [filter.q] - case- and accent-insensitive text anywhere in the line
     * @returns {Promise<{ entries: Object[], nextBefore: string|null }>}
     */
    async query({ limit = 100, before, since, until, op, schema, by, handler, path: pathPrefix, documentId, q } = {}) {
        await this.flush();
        const max = Math.min(Math.max(1, Number(limit) || 100), 1000);
        const ops = op ? [op].flat().map(String) : null;
        const needle = q ? foldSearchText(q) : null;
        const schemaName = schema ? String(schema).replace(/^data\/schema\//, '').toLowerCase() : null;
        const id = documentId != null ? Number(documentId) : null;
        // Cursor `<ts>#<n>`: a bulk write shares one ts, so a page may end inside it;
        // n is how many entries of that ts earlier pages already returned.
        const [beforeTs, beforeSeen] = before ? String(before).split('#') : [null];
        let skip = Number(beforeSeen) || 0;
        const inPath = (candidate) => {
            const bare = !/^[^/]+:/.test(pathPrefix);
            const value = bare ? candidate.replace(/^[^/]+:/, '') : candidate;
            const prefix = pathPrefix.replace(/\/+$/, '') || '/';
            return prefix === '/' || prefix.endsWith(':') || value === prefix || value.startsWith(`${prefix}/`);
        };
        const matches = (line) => {
            if (beforeTs && line.ts > beforeTs) return false;
            if (beforeTs && beforeSeen === undefined && line.ts === beforeTs) return false;
            if (until && !(line.ts < until)) return false;
            if (ops && !ops.some((wanted) => wanted === line.op || (wanted === 'tree' && String(line.op).startsWith('tree.')))) return false;
            if (id != null && line.id !== id) return false;
            if (schemaName) {
                const actual = String(line.schema || '').toLowerCase();
                if (!(actual === schemaName || actual.startsWith(`${schemaName}/`) || actual.endsWith(`/${schemaName}`))) return false;
            }
            if (by && !(line.by === by || (by.endsWith(':') && String(line.by || '').startsWith(by)))) return false;
            if (handler && line.handler !== handler) return false;
            if (pathPrefix && !(line.paths || []).some(inPath)) return false;
            if (beforeTs && line.ts === beforeTs && skip > 0) { skip--; return false; }
            return true;
        };

        const entries = [];
        let more = false;
        const files = [this.filePath, ...Array.from({ length: this.settings.keep }, (_, n) => `${this.filePath}.${n + 1}`)];
        scan: for (const file of files) {
            const content = await fs.promises.readFile(file, 'utf8').catch(() => null);
            if (content === null) continue;
            const lines = content.split('\n');
            for (let i = lines.length - 1; i >= 0; i--) {
                const raw = lines[i];
                if (!raw) continue;
                if (needle && !foldSearchText(raw).includes(needle)) continue;
                let line;
                try { line = JSON.parse(raw); } catch { continue; }
                // Files are in time order: nothing older than `since` follows.
                if (since && line.ts < since) break scan;
                if (!matches(line)) continue;
                if (entries.length >= max) { more = true; break scan; }
                entries.push(line);
            }
        }
        if (!more) return { entries, nextBefore: null };
        const lastTs = entries[entries.length - 1].ts;
        const seen = entries.filter((line) => line.ts === lastTs).length + (lastTs === beforeTs ? Number(beforeSeen) || 0 : 0);
        return { entries, nextBefore: `${lastTs}#${seen}` };
    }
}
