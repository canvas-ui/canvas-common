import { randomUUID } from 'node:crypto';

import Workspace from '../Workspace.js';

export default class WorkspacePins {
    #workspace;
    #runtime;
    constructor(workspace, runtime) { this.#workspace = workspace; this.#runtime = runtime; }

    // ─────────────────────────────────────────────────────────────────────────
    // Pins — per-workspace list of what the user is actively working in: tree
    // paths (folders, canvases) and single documents. Stored in workspace.json
    // `pins`, ordered; the order IS the arrangement (tiles render in array
    // order). Every client (webui, desktop overlay, agents) reads the same
    // list, so this is the one home.
    //
    // A path pin is { tree, path, layerId } and is keyed on tree + path; a
    // document pin is { document } and is keyed on the document id. A document
    // pin whose document is gone stays, flagged `resolvable:false`.
    //
    // The layer id a path pin captures at pin time is a
    // self-heal hint: when the path no longer resolves (folder moved/renamed)
    // the pin is re-pointed at the layer's current path on read; when the
    // layer is gone the pin stays, flagged `resolvable:false` — never dropped
    // behind the user's back.
    // ─────────────────────────────────────────────────────────────────────────

    get pins() {
        const raw = this.#runtime.state.configStore.get('pins', []);
        return Array.isArray(raw)
            ? raw.filter((p) => p && typeof p === 'object' && (typeof p.path === 'string' || Number.isInteger(p.document)))
            : [];
    }

    static normalizePinDocument(document) {
        const id = typeof document === 'string' && /^\d+$/.test(document.trim()) ? Number(document.trim()) : document;
        if (!Number.isInteger(id) || id <= 0) throw new Error(`Pin "document" must be a numeric document id, got ${JSON.stringify(document)}`);
        return id;
    }

    static normalizePinPath(path) {
        const cleaned = `/${String(path ?? '').trim()}`.replace(/\/+/g, '/').replace(/\/$/, '');
        return cleaned || '/';
    }

    #pinKey(tree, path) {
        return `${tree || Workspace.DIRECTORY_TREE_NAME}\0${Workspace.normalizePinPath(path)}`;
    }

    #documentPin(pin) {
        return Number.isInteger(pin.document);
    }

    #savePins(pins, action, detail = {}) {
        this.#runtime.state.configStore.set('pins', pins);
        this.#workspace.emit('pins.changed', { id: this.#workspace.id, action, pins, ...detail });
        return pins;
    }

    /**
     * Pin a tree path ({ tree, path }) or a document ({ document }). Idempotent:
     * re-pinning the same path or document returns the existing pin unchanged.
     * @returns {Promise<{ pin: object, created: boolean }>}
     */
    async addPin({ tree, path, document, label = null } = {}) {
        if ((path == null) === (document == null)) throw new Error('A pin needs exactly one of "path" (a tree path) or "document" (a document id)');
        if (document != null) return this.#addDocumentPin(document, label);
        return this.#addPathPin(tree ?? Workspace.DIRECTORY_TREE_NAME, path, label);
    }

    async #addDocumentPin(document, label) {
        const documentId = WorkspacePins.normalizePinDocument(document);
        const pins = this.#workspace.pins;
        const existing = pins.find((p) => p.document === documentId);
        if (existing) return { pin: existing, created: false };
        if (this.#workspace.isActive && !(await this.#getDocument(documentId))) throw new Error(`Document not found: ${documentId}`);
        const pin = {
            id: randomUUID(),
            document: documentId,
            label: typeof label === 'string' && label.trim() ? label.trim() : null,
            createdAt: new Date().toISOString(),
        };
        this.#savePins([...pins, pin], 'add', { pin });
        return { pin, created: true };
    }

    async #getDocument(id) {
        try { return await this.#workspace.db.get(id); } catch { return null; }
    }

    #addPathPin(tree, path, label) {
        const normalizedPath = Workspace.normalizePinPath(path);
        if (normalizedPath === '/') throw new Error('The tree root cannot be pinned');
        const treeName = typeof tree === 'string' && tree.trim() ? tree.trim() : Workspace.DIRECTORY_TREE_NAME;
        const pins = this.#workspace.pins;
        const key = this.#pinKey(treeName, normalizedPath);
        const existing = pins.find((p) => !this.#documentPin(p) && this.#pinKey(p.tree, p.path) === key);
        if (existing) return { pin: existing, created: false };

        // A pin on a path that does not exist would dangle from the start —
        // refuse it (getTree throws on an unknown tree, that bubbles up too).
        let layerId = null;
        if (this.#workspace.isActive) {
            const layer = this.#workspace.getTree(treeName)?.getLayerForPath(normalizedPath);
            if (!layer) throw new Error(`Path not found in tree "${treeName}": ${normalizedPath}`);
            layerId = layer.id || null;
        }
        const pin = {
            id: randomUUID(),
            tree: treeName,
            path: normalizedPath,
            layerId,
            label: typeof label === 'string' && label.trim() ? label.trim() : null,
            createdAt: new Date().toISOString(),
        };
        this.#savePins([...pins, pin], 'add', { pin });
        return { pin, created: true };
    }

    /**
     * Unpin by pin id, or by address: { path, tree } or { document }.
     * @returns {boolean} true when a pin was removed
     */
    removePin(target) {
        const pins = this.#workspace.pins;
        let matches;
        if (typeof target === 'string') matches = (p) => p.id === target;
        else if (target?.document != null) {
            const documentId = WorkspacePins.normalizePinDocument(target.document);
            matches = (p) => p.document === documentId;
        } else if (typeof target?.path === 'string') {
            const key = this.#pinKey(target.tree, target.path);
            matches = (p) => !this.#documentPin(p) && this.#pinKey(p.tree, p.path) === key;
        } else throw new Error('Unpin needs a pin id, { path, tree } or { document }');
        const remaining = pins.filter((p) => !matches(p));
        if (remaining.length === pins.length) return false;
        const removed = pins.filter((p) => !remaining.includes(p));
        this.#savePins(remaining, 'remove', { removed });
        return true;
    }

    /**
     * Reorder pins. `order` is a list of pin ids; ids not mentioned keep
     * their relative order after the listed ones, unknown ids are ignored.
     */
    reorderPins(order = []) {
        const pins = this.#workspace.pins;
        const byId = new Map(pins.map((p) => [p.id, p]));
        const ordered = [];
        for (const id of Array.isArray(order) ? order : []) {
            const pin = byId.get(id);
            if (pin && !ordered.includes(pin)) ordered.push(pin);
        }
        for (const pin of pins) if (!ordered.includes(pin)) ordered.push(pin);
        const changed = ordered.some((p, i) => p !== pins[i]);
        return changed ? this.#savePins(ordered, 'reorder') : pins;
    }

    /** Pins as stored, with a display name and `resolvable: null`. */
    listUnresolved() {
        return this.#workspace.pins.map((pin) => ({
            ...pin,
            name: this.#documentPin(pin) ? `#${pin.document}` : pin.path.split('/').pop(),
            resolvable: null,
        }));
    }

    async #resolveDocumentPin(pin) {
        const doc = await this.#getDocument(pin.document);
        if (!doc) return { ...pin, name: `#${pin.document}`, resolvable: false };
        const data = doc.data && typeof doc.data === 'object' ? doc.data : {};
        const metadata = doc.metadata && typeof doc.metadata === 'object' ? doc.metadata : {};
        const filename = metadata.filename || data.filename || null;
        const name = String(data.title || metadata.title || data.name || data.subject || filename || data.url || `#${pin.document}`).trim();
        return {
            ...pin,
            name,
            label: pin.label || name,
            schema: doc.schema || null,
            url: typeof data.url === 'string' ? data.url : null,
            resolvable: true,
        };
    }

    /**
     * Pins resolved against the live workspace. A path pin carries the layer's
     * current presentation (label, description, color, icon, metadata); a
     * document pin its title, schema and url. Every entry has `resolvable`; on a
     * stopped workspace nothing can be resolved and it is null. Self-heals
     * moved/renamed path pins via their layer id.
     */
    async listPins() {
        const pins = this.#workspace.pins;
        if (!this.#workspace.isActive) return this.listUnresolved();

        const documents = new Map(await Promise.all(pins.filter((pin) => this.#documentPin(pin))
            .map(async (pin) => [pin.id, await this.#resolveDocumentPin(pin)])));
        let healed = false;
        const resolved = pins.map((pin) => {
            if (documents.has(pin.id)) return documents.get(pin.id);
            const name = pin.path.split('/').pop();
            let tree;
            try { tree = this.#workspace.getTree(pin.tree || Workspace.DIRECTORY_TREE_NAME); } catch { tree = null; }
            if (!tree) return { ...pin, name, resolvable: false };

            let layer = tree.getLayerForPath(pin.path);
            let path = pin.path;
            // Path gone but the layer is still around → follow it.
            if (!layer && pin.layerId && typeof tree.getPathByLayerId === 'function') {
                const current = tree.getPathByLayerId(pin.layerId);
                if (current && current !== '/') {
                    layer = tree.getLayerForPath(current);
                    if (layer) { path = Workspace.normalizePinPath(current); pin.path = path; healed = true; }
                }
            }
            if (!layer) return { ...pin, name, resolvable: false };
            const json = typeof layer.toJSON === 'function' ? layer.toJSON() : layer;
            const metadata = json.metadata && typeof json.metadata === 'object' ? json.metadata : {};
            const ui = metadata.ui && typeof metadata.ui === 'object' ? metadata.ui : {};
            if (json.id && pin.layerId !== json.id) { pin.layerId = json.id; healed = true; }
            return {
                ...pin,
                path,
                name: json.name || name,
                label: pin.label || json.label || json.name || name,
                description: json.description || null,
                type: json.type || null,
                color: typeof ui.color === 'string' ? ui.color : (json.color || null),
                icon: typeof ui.icon === 'string' ? ui.icon : null,
                metadata,
                locked: !!json.locked,
                resolvable: true,
            };
        });
        // Persist heals silently (no event: nothing the user did changed).
        if (healed) this.#runtime.state.configStore.set('pins', pins);
        return resolved;
    }
}
