// A projection owns only the memberships and paths it contributes. Context
// layers are shared across branches, so removing one source placement must
// preserve the union of layers still required by the other placements.
const key = id => `workspace/directory-projection/${id}`;
const inside = (path, root) => root && (root === '/' || path === root || path.startsWith(root + '/'));
const ancestors = path => {
    const parts = path.split('/').filter(Boolean);
    return parts.map((_, i) => '/' + parts.slice(0, i + 1).join('/'));
};

export default class DirectoryProjections {
    #runtime;
    #targets = new Set();
    #timer;
    #tail = Promise.resolve();
    #dirty = new Set();
    #full = false;

    constructor(runtime) { this.#runtime = runtime; }

    async start() {
        const db = this.#runtime.state.db;
        for (const meta of await db.listTrees('context')) {
            if (meta.settings?.directoryProjection) this.#targets.add(meta.id);
        }
        if (this.#targets.size) await this.#refresh(null);
    }

    async stop() {
        clearTimeout(this.#timer);
        this.#timer = null;
        this.#targets.clear();
        this.#dirty.clear();
        this.#full = false;
        await this.#tail;
    }

    async populate(id, sourceNodeId, follow) {
        const db = this.#runtime.state.db;
        const source = db.getTree('directory');
        if (follow) this.#targets.add(id);
        try {
            await this.#queue(() => reconcile(db, source, db.getTree(id), sourceNodeId, null, follow));
        } catch (error) {
            await this.forget(id);
            throw error;
        }
    }

    async forget(id) {
        if (!this.#targets.delete(id)) return;
        await this.#tail;
        await this.#runtime.state.db.internalStore.remove(key(id));
    }

    written(entry) {
        if (!this.#targets.size || (!entry.directory && !['move', 'delete'].includes(entry.op))) return;
        const ref = entry.directory?.tree;
        if (ref && this.#runtime.state.db.getTree(ref)?.name !== 'directory') return;
        for (const id of entry.ids) this.#dirty.add(id);
        this.#schedule();
    }

    treeChanged(event, payload) {
        if (!this.#targets.size || payload.treeName !== 'directory') return;
        if (!event.startsWith('tree.path.') && !event.startsWith('tree.layer.')) return;
        this.#full = true;
        this.#schedule();
    }

    #queue(action) {
        const job = this.#tail.then(action);
        this.#tail = job.catch(() => {});
        return job;
    }

    #schedule() {
        if (this.#timer) return;
        this.#timer = setTimeout(() => {
            this.#timer = null;
            const ids = this.#full ? null : this.#dirty;
            this.#full = false;
            this.#dirty = new Set();
            void this.#refresh(ids);
        }, 100);
    }

    #refresh(ids) {
        return this.#queue(async () => {
            const db = this.#runtime.state.db;
            const source = db.getTree('directory');
            for (const id of this.#targets) {
                try {
                    const target = db.getTree(id);
                    await reconcile(db, source, target, target.settings.directoryProjection.nodeId, ids, true);
                } catch (err) {
                    this.#runtime.state.logger.warn({ err, treeId: id }, 'Could not refresh directory projection');
                    this.#full = true;
                }
            }
        });
    }
}

async function reconcile(db, source, target, nodeId, dirty, follow) {
    const root = source.getPathByNodeId(nodeId);
    const previous = db.internalStore.get(key(target.id));
    const owned = new Map(previous?.members);
    const paths = new Set(previous?.paths);
    const desired = new Map();
    const folders = new Map();
    const add = (path, ids) => {
        if (!inside(path, root) || source.getLayerForPath(path)?.type === 'canvas') return;
        folders.set(path, ids);
    };
    if (dirty && previous) {
        for (const id of dirty) {
            for (const path of await db.listDocumentTreePaths(id, source.id)) {
                if (!folders.has(path)) add(path, []);
                folders.get(path)?.push(id);
            }
        }
    } else {
        dirty = null;
        for (const path of source.paths) {
            if (inside(path, root)) add(path, await source.memberIds(path));
        }
    }

    const needed = new Set();
    for (const [path, ids] of folders) {
        for (const parent of ancestors(path)) {
            needed.add(parent);
            if (!target.pathExists(parent)) paths.add(parent);
        }
        if (!target.pathExists(path)) {
            const result = await target.insertPath(path);
            if (result?.error) throw new Error(result.error);
        }
        const layers = target.resolveLayerIds(path);
        for (const id of ids) {
            if (!desired.has(id)) desired.set(id, new Set());
            for (const layer of layers) desired.get(id).add(layer);
        }
    }

    const additions = new Set();
    const rootId = target.rootLayer.id;
    const rootMembers = await target.collection.getBitmap(rootId, false);
    for (const id of dirty ?? new Set([...owned.keys(), ...desired.keys()])) {
        const wanted = desired.get(id);
        const prior = new Set(owned.get(id));
        if (!wanted && !prior.size) continue;
        const held = new Set(await db.listDocumentContextLayers(id, target.id));
        const obsolete = [...prior].filter(layer => layer !== rootId && held.has(layer) && !wanted?.has(layer));
        const releaseRoot = !wanted && prior.has(rootId) && held.size === obsolete.length;
        if ((obsolete.length || releaseRoot) && await db.has(id)) {
            await db.unlinkContextLayers(id, target.id, obsolete, { releaseRoot });
        }
        if (!wanted) { owned.delete(id); continue; }
        const contributed = [...wanted].filter(layer => prior.has(layer) || !held.has(layer));
        if (prior.has(rootId) || !rootMembers?.has(id)) contributed.push(rootId);
        owned.set(id, contributed);
        if (!rootMembers?.has(id) || [...wanted].some(layer => !held.has(layer))) additions.add(id);
    }
    for (const [path, ids] of folders) {
        const missing = ids.filter(id => additions.has(id));
        for (let offset = 0; offset < missing.length; offset += 500) {
            const result = await db.link(missing.slice(offset, offset + 500), { context: { tree: target.id, path } });
            if (result.failed.length) throw new Error(result.failed[0].error);
        }
    }
    if (!dirty) {
        for (const path of [...paths].sort((a, b) => b.length - a.length)) {
            if (needed.has(path)) continue;
            const layer = target.getLayerForPath(path);
            if (layer && (layer.type === 'canvas' || layer.locked || (await target.listDirectories(path)).length)) continue;
            // A user may have filed something directly under this branch.
            if (layer && (await target.memberIds(path)).length) continue;
            if (layer && (await target.removePath(path)).error) continue;
            paths.delete(path);
        }
    }
    if (follow) await db.internalStore.put(key(target.id), { paths: [...paths], members: [...owned] });
}
