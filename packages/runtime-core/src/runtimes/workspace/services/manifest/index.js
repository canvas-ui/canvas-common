'use strict';

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { availableLocations } from '@augmentd-labs/canvas-synapsd/src/utils/document-locations.js';
import { classifyDocument } from '../../db/classifier.js';
import { docName } from '../../../../utils/document-names.js';
import { DATA_BLOB_BACKEND } from '../../storage/index/contracts.js';

/**
 * Workspace manifest: what every blob of the content store is called and where
 * it is filed, kept as plain text beside the blobs in `<data>/manifest/`.
 *
 * The content store holds bytes under their SHA-256 and nothing else. Names,
 * folders, notes and every other document live in the database, so a lost or
 * unreadable database leaves a store of nameless files. The manifest is what a
 * person with a text editor, or `restore.mjs` next to it, needs to put the
 * workspace back together without any Canvas software.
 *
 *   manifest/
 *     README.md                   the format and how to restore
 *     restore.mjs                 standalone restore script (Node, no dependencies)
 *     snapshot-<id>.jsonl.gz      the whole workspace at one time
 *     journal-<id>.jsonl          every change since snapshot <id> was started
 *
 * A snapshot holds one JSON object per line: a `manifest` header, a `tree` per
 * tree, a `folder` per tree path, a `document` per document and an `end` line
 * with the counts. A `document` line is the stored document plus what a reader
 * needs without knowing schemas: `name` (as the mounts call it), `sha256`,
 * `size` and `mime` when its bytes are a blob, `stores` (the content stores
 * that hold the blob) and `placements` (its paths in every tree).
 *
 * A journal line is the state of one thing after a change: a `document` line
 * as above, `deleted` for a removed document, `folder` for a new tree path
 * (its label, colour and other settings come with the next snapshot).
 * Later lines win, so a reader applies the newest complete snapshot and then
 * every journal with the same or a later id, in order. A `stale` line says the
 * snapshot and the journal no longer describe the workspace exactly, and its
 * `reason` says why. A tree event name: the tree was reorganised (a folder
 * moved, renamed or removed, layers merged), which rewrites no document, so
 * paths of documents under it are as of the snapshot. `manifest.resumed`: the
 * manifest was turned off for a while and changes made then are missing.
 *
 * The `manifest` settings of the workspace say when a snapshot is written:
 * `onStart` (a minute after every start), `intervalHours` (that long after the
 * previous one), `journalLimitMb` (when the journal has grown that large) and
 * `whenStale` (ten minutes after the last `stale` line). Each can be off, and
 * with all of them off a snapshot is written only on request. The journal
 * takes every change whatever the settings, so nothing goes unrecorded, it
 * only grows until the next snapshot. Each snapshot is also uploaded, with the
 * README and the script, to every S3 content store of the workspace.
 *
 * A snapshot runs in the workspace's own process, so it is announced like any
 * long-running workspace job: `job.started`, `job.progress` (about once a
 * second) and `job.finished` on the workspace, each with
 * `{ workspaceId, workspaceName, source: 'manifest', job }` where `job.kind`
 * is `manifest` and `job.status` ends as done, failed or cancelled.
 */

const flag = { valid: (value) => typeof value === 'boolean', expects: 'true or false' };
const SETTINGS = Object.freeze({
    enabled: { ...flag, default: true },
    onStart: { ...flag, default: false },
    intervalHours: { default: 24, valid: (value) => value === null || (Number.isFinite(value) && value >= 1 && value <= 8760),
        expects: 'a number of hours between 1 and 8760, or null for no interval' },
    journalLimitMb: { default: 64, valid: (value) => value === null || (Number.isFinite(value) && value >= 1 && value <= 4096),
        expects: 'a number of megabytes between 1 and 4096, or null for no limit' },
    whenStale: { ...flag, default: true },
    keep: { default: 7, valid: (value) => Number.isInteger(value) && value >= 1 && value <= 365, expects: 'a whole number between 1 and 365' },
});
const invalid = (message) => Object.assign(new Error(message), { statusCode: 400 });
const FORMAT = 1;
const FLUSH_MS = 500;
const CHUNK = 200;
const MB = 1024 * 1024;
// A reorganisation is usually several moves; wait for it to end.
const SETTLE_MS = 10 * 60 * 1000;
// A snapshot that is already due when the workspace starts or the settings change waits this long.
const CATCH_UP_MS = 60 * 1000;
const RETRY_MS = 15 * 60 * 1000;
const PROGRESS_EVERY_MS = 1000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const SNAPSHOT_FILE = /^snapshot-([0-9TZ.]+)\.jsonl\.gz$/;
const JOURNAL_FILE = /^journal-([0-9TZ.]+)\.jsonl$/;
// Tree changes that move documents between paths without writing any document.
const REORGANISED = new Set(['tree.path.moved', 'tree.path.copied', 'tree.path.removed', 'tree.renamed', 'tree.deleted',
    'tree.layer.merged', 'tree.layer.subtracted']);
const KIT = Object.freeze([
    { source: 'RECOVERY.md', name: 'README.md', contentType: 'text/markdown; charset=utf-8' },
    { source: 'restore.mjs', name: 'restore.mjs', contentType: 'text/javascript; charset=utf-8' },
]);
const here = path.dirname(fileURLToPath(import.meta.url));
const aborted = () => Object.assign(new Error('Manifest snapshot stopped with the workspace'), { code: 'MANIFEST_STOPPED' });
const stampOf = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '');
const timeOf = (stamp) => Date.parse(stamp.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/, '$1-$2-$3T$4:$5:$6'));

export default class WorkspaceManifest {
    #workspace;
    #runtime;
    #started = false;
    #stopping = false;
    #touched = new Set();
    #pending = [];
    #flushTimer = null;
    #writing = Promise.resolve();
    #journal = null;
    // Bytes of changes in the open journal, its header line not counted.
    #journalSize = 0;
    #newest = '';
    #treeListener = null;
    #snapshotTimer = null;
    #dueAt = null;
    #dueReason = null;
    // When the snapshot of this start is due, until one is written.
    #startDue = null;
    // A `stale` line was journaled since the newest snapshot was started, and when the last one was.
    #stale = false;
    #staleAt = 0;
    // Id of the newest complete snapshot.
    #last = null;
    #running = null;
    #jobs = [];
    #uploads = new Map();

    constructor(workspace, runtime) {
        this.#workspace = workspace;
        this.#runtime = runtime;
    }

    get directory() { return path.join(this.#workspace.dataPath, 'manifest'); }

    get settings() {
        const configured = this.#workspace.config?.manifest || {};
        return Object.fromEntries(Object.entries(SETTINGS).map(([key, rule]) =>
            [key, key in configured && rule.valid(configured[key]) ? configured[key] : rule.default]));
    }

    /**
     * Change `manifest` in workspace.json and apply it to the running
     * workspace. `enabled` keeps a manifest at all. A snapshot is written:
     * `onStart` a minute after every start, `intervalHours` (1 to 8760, or
     * null) that long after the previous one, `journalLimitMb` (1 to 4096, or
     * null) when the journal has grown that large, `whenStale` ten minutes
     * after folders were reorganised. `keep` (1 to 365) is how many snapshots
     * stay. Returns the status.
     */
    async configure(patch = {}) {
        const unknown = Object.keys(patch).filter((key) => !(key in SETTINGS));
        if (unknown.length) throw invalid(`Unknown manifest setting: ${unknown.join(', ')}. Settings are ${Object.keys(SETTINGS).join(', ')}`);
        for (const [key, value] of Object.entries(patch)) {
            if (!SETTINGS[key].valid(value)) throw invalid(`${key} must be ${SETTINGS[key].expects}`);
        }
        this.#runtime.state.configStore.set('manifest', { ...this.settings, ...patch });
        if (!this.settings.onStart) this.#startDue = null;
        if (!this.settings.enabled) await this.stop();
        else if (this.#started) this.#replan();
        else if (this.#workspace.isActive) {
            await this.start();
            // What was written while it was off is in no journal.
            this.#outdated('manifest.resumed');
            this.#scheduleFlush();
        }
        return this.status();
    }

    /** synapsd `onJournal` sink. Only remembers which documents changed; their state is read when the journal is written. */
    record(entry) {
        if (!this.settings.enabled) return;
        for (const id of entry?.ids || []) this.#touched.add(id);
        this.#scheduleFlush();
    }

    /** Open the journal, follow tree changes and plan the next snapshot. The database must be open. */
    async start() {
        if (this.#started || !this.settings.enabled) return;
        this.#stopping = false;
        await fs.promises.mkdir(this.directory, { recursive: true, mode: 0o700 });
        for (const name of await fs.promises.readdir(this.directory)) {
            if (name.endsWith('.tmp')) await fs.promises.rm(path.join(this.directory, name), { force: true });
        }
        await this.#installKit();
        const { snapshots, journals } = await this.#generations();
        this.#newest = [...snapshots, ...journals].reduce((max, entry) => (entry.id > max ? entry.id : max), '');
        const open = journals.at(-1);
        if (open) {
            this.#journal = open.id;
            this.#journalSize = Math.max(0, open.size - await this.#headerLength(open.id));
        } else {
            await this.#openJournal(this.#nextStamp());
        }
        const manifest = this;
        this.#treeListener = function (payload = {}) {
            if (this.event === 'tree.path.inserted' && payload.path) manifest.#pending.push({ folder: payload });
            else if (REORGANISED.has(this.event)) manifest.#outdated(this.event);
            else return;
            manifest.#scheduleFlush();
        };
        this.#workspace.on('tree.**', this.#treeListener);
        this.#started = true;
        this.#last = snapshots.at(-1)?.id ?? null;
        this.#startDue = this.settings.onStart ? Date.now() + CATCH_UP_MS : null;
        this.#replan();
        this.#scheduleFlush();
        // A reorganisation shortly before the last stop is still waiting for its snapshot.
        this.#journaledStale(this.#journal).then((found) => {
            if (found && this.#started && !this.#stale) { this.#stale = true; this.#staleAt = Date.now(); this.#replan(); }
        }, () => {});
    }

    // Plan the next snapshot: the earliest of what the settings ask for, or none.
    #replan(notBefore = Date.now() + CATCH_UP_MS) {
        const { intervalHours, journalLimitMb, whenStale } = this.settings;
        const due = [];
        if (this.#startDue) due.push([this.#startDue, 'start']);
        // A workspace without a snapshot is overdue for its first.
        if (intervalHours) due.push([this.#last ? timeOf(this.#last) + intervalHours * 3600_000 : 0, 'scheduled']);
        if (whenStale && this.#stale) due.push([this.#staleAt + SETTLE_MS, 'reorganised']);
        if (journalLimitMb && this.#journalSize > journalLimitMb * MB) due.push([0, 'journal']);
        due.sort((a, b) => a[0] - b[0]);
        if (due.length) this.#plan(Math.max(due[0][0], notBefore), due[0][1]);
        else this.#plan(null);
    }

    /** Stop following changes and write what is queued, while the database can still be read. */
    async stop() {
        if (!this.#started) return;
        this.#stopping = true;
        clearTimeout(this.#snapshotTimer);
        clearTimeout(this.#flushTimer);
        this.#snapshotTimer = this.#flushTimer = null;
        if (this.#treeListener) this.#workspace.off('tree.**', this.#treeListener);
        this.#treeListener = null;
        await this.#running?.catch(() => {});
        await this.flush();
        this.#started = false;
        this.#dueAt = null;
    }

    /** Write a snapshot now (or return the one being written). */
    snapshot({ reason = 'manual' } = {}) {
        if (!this.settings.enabled) throw Object.assign(new Error('The workspace manifest is turned off'), { statusCode: 409 });
        if (!this.#started) throw Object.assign(new Error('Workspace is not active'), { statusCode: 409 });
        if (this.#running) return this.#jobs[0];
        // `phase`: reading the documents (`writing`), then sending the file to the buckets (`uploading`).
        const job = { id: this.#nextStamp(), kind: 'manifest', reason, status: 'running', phase: 'writing', startedAt: new Date().toISOString(), finishedAt: null,
            trees: 0, folders: 0, documents: 0, total: null, size: null, error: null };
        this.#jobs = [job, ...this.#jobs].slice(0, 10);
        this.#plan(null);
        this.#emit('job.started', job);
        const reorganisedBefore = this.#stale;
        this.#stale = false;
        this.#startDue = null;
        this.#running = this.#writeSnapshot(job).then(() => {
            job.status = 'done';
            this.#last = job.id;
            this.#replan();
        }, (error) => {
            this.#stale ||= reorganisedBefore;
            // A stop interrupts it; what the settings ask for is planned again at the next start.
            job.status = error.code === 'MANIFEST_STOPPED' ? 'cancelled' : 'failed';
            job.error = error.message;
            if (job.status === 'failed') this.#runtime.state.logger.error({ err: error, workspaceId: this.#workspace.id }, 'Workspace manifest snapshot failed');
            if (reason === 'start') this.#startDue = Date.now() + RETRY_MS;
            this.#replan(Date.now() + RETRY_MS);
        }).finally(() => {
            job.finishedAt = new Date().toISOString();
            this.#running = null;
            this.#emit('job.finished', job);
        });
        return job;
    }

    #emit(event, job) {
        const { id, name } = this.#workspace;
        this.#workspace.emit(event, { workspaceId: id, workspaceName: name, source: 'manifest', job: { ...job } });
    }

    /** Resolves when the snapshot being written, if any, has ended. */
    async settled() { await this.#running?.catch(() => {}); }

    async status() {
        const { snapshots } = this.settings.enabled ? await this.#generations() : { snapshots: [] };
        return {
            ...this.settings,
            directory: this.directory,
            // Folders were reorganised since the newest snapshot was started.
            stale: this.#stale,
            snapshots: snapshots.reverse().map(({ id, name, size }) => ({ id, file: name, size, createdAt: new Date(timeOf(id)).toISOString() })),
            journal: this.#started ? { file: path.basename(this.#journalPath(this.#journal)), size: this.#journalSize } : null,
            // `nextSnapshotReason`: start, scheduled, journal or reorganised.
            nextSnapshotAt: this.#dueAt && !this.#running ? new Date(this.#dueAt).toISOString() : null,
            nextSnapshotReason: this.#dueAt && !this.#running ? this.#dueReason : null,
            jobs: this.#jobs,
            stores: [...this.#uploads].map(([backend, upload]) => ({ backend, ...upload })),
        };
    }

    /** Write everything queued so far to the journal. Resolves when it is on disk, or was put back for the next attempt. */
    flush() {
        if (!this.#started || (!this.#touched.size && !this.#pending.length)) return this.#writing;
        const ids = [...this.#touched];
        const pending = this.#pending;
        this.#touched = new Set();
        this.#pending = [];
        this.#writing = this.#writing.then(async () => {
            const at = new Date().toISOString();
            const stores = this.#contentStores();
            const lines = [];
            for (const item of pending) {
                if (item.stale) lines.push({ type: 'stale', reason: item.stale, at });
                else lines.push(...this.#folderAdded(item.folder, at));
            }
            for (let i = 0; i < ids.length; i += CHUNK) {
                const chunk = ids.slice(i, i + CHUNK);
                const found = new Map((await this.#read(chunk)).map((doc) => [doc.id, doc]));
                for (const id of chunk) {
                    const doc = found.get(id);
                    lines.push(doc ? { ...await this.#documentLine(doc, stores), at } : { type: 'deleted', id, at });
                }
                await yieldToIO();
            }
            if (lines.length) await this.#append(lines);
        }).catch((error) => {
            // Nothing is dropped: the same documents are read again on the next write.
            for (const id of ids) this.#touched.add(id);
            this.#pending.unshift(...pending);
            this.#runtime.state.logger.warn({ workspaceId: this.#workspace.id, error: error.message }, 'Workspace manifest journal was not written');
        });
        return this.#writing;
    }

    #scheduleFlush() {
        if (this.#flushTimer || !this.#started) return;
        this.#flushTimer = setTimeout(() => { this.#flushTimer = null; this.flush(); }, FLUSH_MS);
        this.#flushTimer.unref?.();
    }

    #outdated(reason) {
        this.#pending.push({ stale: reason });
        this.#stale = true;
        this.#staleAt = Date.now();
        if (this.#started) this.#replan();
    }

    // `at` null plans nothing: a snapshot is then written when it is asked for.
    #plan(at, reason = null) {
        clearTimeout(this.#snapshotTimer);
        this.#snapshotTimer = null;
        this.#dueAt = at;
        this.#dueReason = reason;
        if (this.#stopping || at === null) return;
        const run = () => {
            const wait = this.#dueAt - Date.now();
            if (wait > 0) { this.#snapshotTimer = setTimeout(run, Math.min(wait, MAX_TIMER_MS)); this.#snapshotTimer.unref?.(); return; }
            try { this.snapshot({ reason: this.#dueReason }); } catch { /* turned off or stopped since it was planned */ }
        };
        run();
    }

    async #read(ids) {
        const result = await this.#workspace.db.getDocumentsByIdArray(ids, { parse: false });
        if (result?.error) throw new Error(result.error);
        return (result?.data || []).filter(Boolean);
    }

    // Names of the content stores: the local one and every S3 backend in CAS mode.
    #contentStores() { return new Set([DATA_BLOB_BACKEND, ...(this.#runtime.config.casStores || [])]); }

    async #documentLine(doc, contentStores) {
        const db = this.#workspace.db;
        const placements = [];
        for (const { tree, treeId, type, paths, layers } of await db.listDocumentPlacements(doc.id)) {
            if (!paths.length && !layers?.length) continue;
            // A context membership is a set of layers; the paths are what that set covers.
            const names = layers?.map((id) => db.getTree(treeId)?.getLayerById(id)?.name).filter(Boolean);
            placements.push({ tree, type, paths, ...(names?.length ? { layers: names } : {}) });
        }
        const bytes = availableLocations(doc).filter((location) => /^(stored|file):\/\//.test(location.url || ''));
        const sha256 = bytes.length ? (doc.checksumArray || []).find((value) => /^sha256\/[a-f0-9]{64}$/.test(value))?.slice(7) : null;
        const stores = [...new Set(bytes.map((location) => /^stored:\/\/([^/]+)\//.exec(location.url)?.[1]).filter((name) => contentStores.has(name)))];
        const mime = classifyDocument(doc).mime || doc.metadata?.contentType;
        return {
            type: 'document', id: doc.id, schema: doc.schema, name: docName(doc),
            ...(sha256 ? { sha256, size: doc.metadata?.size ?? null, mime: mime || null, stores } : {}),
            placements, document: doc,
        };
    }

    #folders(tree) {
        const lines = [];
        const walk = (node, at) => {
            const { children = [], locked: _locked, lockedBy: _holders, ...view } = node;
            lines.push({ type: 'folder', tree: tree.name, kind: tree.type, path: at, node: view });
            for (const child of children) walk(child, `${at === '/' ? '' : at}/${child.name}`);
        };
        walk(tree.buildJsonTree(), '/');
        return lines;
    }

    #folderAdded(payload, at) {
        const tree = this.#workspace.db.getTree(payload.treeId ?? payload.treeName);
        return tree ? [{ type: 'folder', tree: tree.name, kind: tree.type, path: payload.path, at }] : [];
    }

    async #append(lines) {
        const text = `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
        await fs.promises.appendFile(this.#journalPath(this.#journal), text, { encoding: 'utf8', mode: 0o600 });
        this.#journalSize += Buffer.byteLength(text);
        const limit = this.settings.journalLimitMb;
        if (limit && this.#journalSize > limit * MB && !this.#running && this.#dueReason !== 'journal') this.#plan(Date.now(), 'journal');
    }

    #journalPath(id) { return path.join(this.directory, `journal-${id}.jsonl`); }
    #snapshotPath(id) { return path.join(this.directory, `snapshot-${id}.jsonl.gz`); }

    async #openJournal(id) {
        const header = `${JSON.stringify({ type: 'journal', format: FORMAT, snapshot: id, workspace: this.#workspace.id, startedAt: new Date().toISOString() })}\n`;
        await fs.promises.writeFile(this.#journalPath(id), header, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        this.#journal = id;
        this.#journalSize = 0;
    }

    async #journaledStale(id) {
        const needle = Buffer.from('"type":"stale"');
        let tail = Buffer.alloc(0);
        for await (const chunk of fs.createReadStream(this.#journalPath(id))) {
            if (Buffer.concat([tail, chunk]).includes(needle)) return true;
            tail = chunk.subarray(-needle.length);
        }
        return false;
    }

    async #headerLength(id) {
        const handle = await fs.promises.open(this.#journalPath(id), 'r');
        try {
            const { buffer, bytesRead } = await handle.read(Buffer.alloc(1024), 0, 1024, 0);
            return buffer.subarray(0, bytesRead).indexOf(0x0a) + 1;
        } finally { await handle.close(); }
    }

    async #generations() {
        const snapshots = [], journals = [];
        for (const name of await fs.promises.readdir(this.directory).catch(() => [])) {
            const id = SNAPSHOT_FILE.exec(name)?.[1] ?? JOURNAL_FILE.exec(name)?.[1];
            if (!id) continue;
            const size = await fs.promises.stat(path.join(this.directory, name)).then((stat) => stat.size, () => 0);
            (SNAPSHOT_FILE.test(name) ? snapshots : journals).push({ id, name, size });
        }
        const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        return { snapshots: snapshots.sort(byId), journals: journals.sort(byId) };
    }

    // Ids order generations, so one is never reused or issued out of order, whatever the clock did.
    #nextStamp() {
        this.#newest = stampOf(Math.max(Date.now(), this.#newest ? timeOf(this.#newest) + 1 : 0));
        return this.#newest;
    }

    async #installKit() {
        for (const { source, name } of KIT) {
            const content = await fs.promises.readFile(path.join(here, source));
            const target = path.join(this.directory, name);
            const current = await fs.promises.readFile(target).catch(() => null);
            if (!current?.equals(content)) await fs.promises.writeFile(target, content, { mode: 0o600 });
        }
    }

    async #writeSnapshot(job) {
        const db = this.#workspace.db;
        const { id } = job;
        // What changed until now goes to the journal of the previous snapshot;
        // from here on changes are journaled against this one, while it is written.
        await this.flush();
        const opened = this.#writing.then(() => this.#openJournal(id));
        this.#writing = opened.catch(() => {});
        await opened;

        const temp = `${this.#snapshotPath(id)}.tmp`;
        const gzip = zlib.createGzip();
        const file = fs.createWriteStream(temp, { mode: 0o600 });
        const written = finished(gzip.pipe(file));
        const write = async (line) => { if (!gzip.write(`${JSON.stringify(line)}\n`)) await once(gzip, 'drain'); };
        try {
            await write({
                type: 'manifest', format: FORMAT, snapshot: id, createdAt: new Date().toISOString(), reason: job.reason,
                workspace: { id: this.#workspace.id, name: this.#workspace.name, label: this.#workspace.label, owner: this.#workspace.owner },
                store: { backend: DATA_BLOB_BACKEND, stores: this.#runtime.config.casStores || [] },
            });
            for (const listed of await this.#workspace.listTrees()) {
                const tree = listed && db.getTree(listed.id);
                if (!tree) continue;
                await write({ type: 'tree', id: tree.id, name: tree.name, kind: tree.type });
                job.trees++;
                for (const folder of this.#folders(tree)) { await write(folder); job.folders++; }
            }
            const ids = await db.list({ context: null, directory: null, idsOnly: true, limit: 0 });
            if (ids.error) throw new Error(ids.error);
            job.total = ids.length;
            const stores = this.#contentStores();
            let announced = Date.now();
            for (let i = 0; i < ids.length; i += CHUNK) {
                if (this.#stopping) throw aborted();
                for (const doc of await this.#read(ids.slice(i, i + CHUNK))) {
                    await write(await this.#documentLine(doc, stores));
                    job.documents++;
                }
                if (Date.now() - announced >= PROGRESS_EVERY_MS) {
                    announced = Date.now();
                    this.#emit('job.progress', job);
                }
                await yieldToIO();
            }
            await write({ type: 'end', trees: job.trees, folders: job.folders, documents: job.documents });
            gzip.end();
            await written;
            const handle = await fs.promises.open(temp, 'r');
            try { await handle.sync(); } finally { await handle.close(); }
            await fs.promises.rename(temp, this.#snapshotPath(id));
        } catch (error) {
            gzip.destroy();
            file.destroy();
            await written.catch(() => {});
            await fs.promises.rm(temp, { force: true });
            throw error;
        }
        job.size = (await fs.promises.stat(this.#snapshotPath(id))).size;
        await this.#prune();
        const stored = this.#runtime.state.storedIndex?.stored;
        const buckets = (this.#runtime.config.casStores || []).map((name) => [name, stored?.getBackend(name)])
            .filter(([, backend]) => typeof backend?.putManifestFile === 'function');
        if (!buckets.length) return;
        job.phase = 'uploading';
        this.#emit('job.progress', job);
        await this.#upload(id, buckets);
    }

    // Keep the newest snapshots and every journal that one of them still needs.
    async #prune() {
        const { snapshots, journals } = await this.#generations();
        const kept = snapshots.slice(-this.settings.keep);
        const oldest = kept[0]?.id;
        if (!oldest) return;
        for (const entry of [...snapshots, ...journals]) {
            if (entry.id < oldest) await fs.promises.rm(path.join(this.directory, entry.name), { force: true });
        }
    }

    // A bucket gets the snapshot and the restore kit, not the journal: what it
    // can name is as of its newest snapshot.
    async #upload(id, buckets) {
        for (const [name, backend] of buckets) {
            try {
                for (const file of KIT) await backend.putManifestFile(file.name, path.join(this.directory, file.name), { contentType: file.contentType });
                await backend.putManifestFile(path.basename(this.#snapshotPath(id)), this.#snapshotPath(id), { contentType: 'application/gzip' });
                if (backend.canDelete) {
                    const remote = [];
                    for await (const entry of backend.listManifestFiles()) if (SNAPSHOT_FILE.test(entry.name)) remote.push(entry.name);
                    for (const stale of remote.sort().slice(0, -this.settings.keep)) await backend.deleteManifestFile(stale);
                }
                this.#uploads.set(name, { snapshot: id, uploadedAt: new Date().toISOString(), error: null });
            } catch (error) {
                this.#uploads.set(name, { ...(this.#uploads.get(name) || { snapshot: null, uploadedAt: null }), error: error.message });
                this.#runtime.state.logger.warn({ workspaceId: this.#workspace.id, backend: name, error: error.message }, 'Workspace manifest was not uploaded');
            }
        }
    }
}
