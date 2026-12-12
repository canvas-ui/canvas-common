import { randomUUID } from 'node:crypto';

const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode });

const DATA = 'workspace:data';
// A blob this young may belong to an upload whose document is not written yet.
const UNREFERENCED_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Maintenance of the working cache and the content store, as job receipts so
 * that a long run stays out of HTTP timeouts.
 *
 * `collect` removes what interrupted writes left behind. `verify` reads every
 * blob. `cleanup` (content store only) deletes the blobs no document names.
 *
 * `documents` answers what the store cannot know:
 *   referencedKeys(backend)  keys some document has a location at
 *   holding(backend, key)    the document with a location at this key, or null
 *   lost(document, url)      that location no longer has its bytes
 */
export default class WorkspaceCacheMaintenance {
    #getStored;
    #run;
    #documents;
    #jobs = [];

    constructor(getStored, run = action => action(), documents = null) {
        this.#getStored = getStored;
        this.#run = run;
        this.#documents = documents;
    }

    #stores(stored) {
        return [
            { id: 'workspace:cache', label: 'Workspace cache', store: stored?.cache },
            { id: 'workspace:data', label: 'Workspace data', store: stored?.getBackend('workspace:data') },
        ];
    }

    status() {
        const stored = this.#getStored();
        return {
            stores: this.#stores(stored).map(({ id, label, store }) => ({ id, label,
                canCollect: typeof store?.collectGarbage === 'function',
                canVerify: typeof store?.verify === 'function',
                canCleanup: id === DATA && Boolean(this.#documents) && typeof stored?.discardBlob === 'function',
            })),
            jobs: this.#jobs.map(job => ({ ...job })),
        };
    }

    start({ store: storeId, action, confirm = false }) {
        if (!['collect', 'verify', 'cleanup'].includes(action)) throw fail("Unknown maintenance action: use 'collect', 'verify' or 'cleanup'", 400);
        if (action === 'verify' && confirm !== true) throw fail('Confirm verification: it reads every blob and takes damaged ones out of the store', 400);
        if (action === 'cleanup' && storeId !== DATA) throw fail(`cleanup applies to ${DATA} only`, 400);
        const stored = this.#getStored();
        if (!stored) throw fail('Workspace storage is not running', 503);
        const target = this.#stores(stored).find(item => item.id === storeId);
        if (!target) throw fail('Unknown cache store', 400);
        const method = action === 'collect' ? 'collectGarbage' : action === 'cleanup' ? 'list' : action;
        const ownsBlobs = storeId === DATA && Boolean(this.#documents) && typeof stored.discardBlob === 'function';
        if (typeof target.store?.[method] !== 'function' || (action === 'cleanup' && !ownsBlobs)) throw fail('Update canvas-stored to enable this maintenance operation', 503);
        if (this.#jobs.some(job => ['queued', 'running'].includes(job.status))) throw fail('Cache maintenance is already running', 409);
        const job = { id: randomUUID(), store: storeId, action, status: 'queued',
            createdAt: new Date().toISOString(), startedAt: null, finishedAt: null, result: null, error: null };
        this.#jobs = [job, ...this.#jobs].slice(0, 16);
        // Start in a fresh microtask so both synchronous and asynchronous errors
        // become a failed receipt and the POST always returns promptly.
        const begin = () => { job.status = 'running'; job.startedAt = new Date().toISOString(); };
        // Blobs never change in place, so the content store is read while the
        // workspace keeps writing, and each blob that leaves it takes the
        // storage lock on its own. Everything else holds the lock throughout.
        const work = action === 'cleanup' ? () => { begin(); return this.#cleanup(stored, target.store); }
            : action === 'verify' && ownsBlobs ? () => { begin(); return this.#verifyBlobs(stored, target.store); }
            : () => stored.withStorageMutation(() => { begin(); return target.store[method](); }, `cache.${action}`);
        void Promise.resolve().then(() => this.#run(work)).then(result => {
            job.result = result;
            job.status = 'completed';
        }, error => {
            job.error = error.message || String(error);
            job.status = 'failed';
        }).finally(() => { job.finishedAt = new Date().toISOString(); });
        return { ...job };
    }

    /**
     * Read every blob. A damaged one leaves the store: into the store's trash
     * when a document has it as a location (which then counts as lost there,
     * so the document is served and repaired from its other copies, or goes
     * to the workspace Trash when it has none), deleted when none does.
     */
    async #verifyBlobs(stored, store) {
        const found = await store.verify();
        const result = { verifiedCount: found.verifiedCount, verifiedSize: found.verifiedSize, damagedCount: found.damaged.length,
            trashedCount: 0, removedCount: 0, failedCount: 0, documents: [] };
        for (const key of found.damaged) {
            const document = await this.#documents.holding(DATA, key);
            const dropped = await stored.discardBlob(DATA, key, { reason: 'damaged', keep: Boolean(document) });
            if (!dropped.ok && dropped.reason !== 'not-found') { result.failedCount++; continue; }
            if (dropped.ok) result[dropped.trashId ? 'trashedCount' : 'removedCount']++;
            if (document) {
                await this.#documents.lost(document, `stored://${DATA}/${key}`);
                if (result.documents.length < 100) result.documents.push(document.id);
            }
        }
        return result;
    }

    /**
     * Delete every blob no document has as a location: the index is the
     * authority on what the store holds. The backend bitmap gives the
     * referenced keys in one pass; a blob outside it is looked up by its
     * checksum before it goes, and one written within the last day is left
     * for the next run.
     */
    async #cleanup(stored, store) {
        const referenced = await this.#documents.referencedKeys(DATA);
        const result = { scannedCount: 0, referencedCount: 0, recentCount: 0, failedCount: 0, reclaimedCount: 0, reclaimedSize: 0 };
        const before = Date.now() - UNREFERENCED_GRACE_MS;
        for await (const blob of store.list()) {
            result.scannedCount++;
            if (referenced.has(blob.key)) { result.referencedCount++; continue; }
            if (blob.modified > before) { result.recentCount++; continue; }
            if (await this.#documents.holding(DATA, blob.key)) { result.referencedCount++; continue; }
            const dropped = await stored.discardBlob(DATA, blob.key, { reason: 'unreferenced' });
            if (!dropped.ok) { result.failedCount++; continue; }
            result.reclaimedCount++;
            result.reclaimedSize += dropped.size;
        }
        return result;
    }
}
