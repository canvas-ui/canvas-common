import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { readPolicyConfig, normalizePolicy, parsePolicyPath, relativeTo, blobBackendName } from './index.js';
import { transferFilename, joinKey } from '../../services/hooks/key-utils.js';
import { expandKeyTemplate } from '../../services/hooks/rules.js';
import { filedPaths } from '../../db/placements.js';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const endpointKey = r => JSON.stringify([r.backend, r.key]);
const DOC_PREFIX = 'workspace-document:';
const DIR_PREFIX = 'workspace-directory:';
const docOwner = id => `${DOC_PREFIX}${id}`;
const ownerDoc = owner => (owner.startsWith(DOC_PREFIX) ? Number(owner.slice(DOC_PREFIX.length)) : null);
const glob = (pattern, value) => new RegExp(`^${String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i').test(value || '');
const fault = (code, message) => Object.assign(new Error(message), { code, statusCode: 409 });
const isFile = doc => String(doc?.schema || '').startsWith('data/schema/file');
const finished = op => op.state === 'complete' || op.state === 'cancelled';

const REMOVE_INTENT = 'storage-policies:remove-intent:v1';
const DIRECTORY_INTENT = 'storage-policies:directory-intent:v1';
const PHYSICAL_CURSOR = 'storage-policies:physical-cursor:v1';
// Copies set aside under a conflict name whose document is not linked yet.
const CONFLICTS = 'storage-policies:conflicts:v1';
const CONFLICT_LINK_MS = 24 * 3600_000;

const DEBOUNCE_MS = 100;
const TICK_MS = 30_000;
// A full pass that nothing asked for runs no more often than this, and no
// full pass in the background runs sooner than FULL_PASS_FACTOR times the
// duration of the one before it.
const FULL_PASS_FLOOR_MS = 5 * 60_000;
const FULL_PASS_FACTOR = 20;
const CHUNK = 256;
// Owners kept with their condition, how many of them `status()` lists with a
// message, and how many a timer pass looks at again.
const ISSUE_LIMIT = 20_000;
const ISSUE_ITEMS = 100;
const ISSUE_RECHECK = 256;
const AUDIT_MEMORY = 50_000;

// Conditions that concern one owner. Its plan is withheld and the reason is
// kept for `status()`; every other owner is still planned, because a plan
// depends only on the validated policy file and on that owner's own records.
// Anything else stops the pass.
const OWNER_CONDITIONS = new Set([
    'PREVIOUS_OPERATION_PENDING', 'REPLICA_DRIFT', 'DIRECTORY_DRIFT', 'CONTENT_ID_MISSING', 'CONFLICTING_POLICIES',
    'INVALID_TEMPLATE', 'NO_SOURCE', 'NO_STAGING_BACKEND',
    // Stored refusing one plan.
    'INVALID_KEY', 'INVALID_PLAN', 'BACKEND_UNAVAILABLE', 'UNSUPPORTED_BACKEND', 'UNSUPPORTED_OVERWRITE', 'UNSUPPORTED_RETIRE',
    'CONFLICTING_TARGETS', 'SOURCE_CHANGED', 'INVALID_SUPERSESSION',
]);

/** Resolves virtual policy intent into exact byte plans. The durable document
 * database is desired state; Stored owns execution and receipts.
 *
 * A pass plans candidates, never the whole workspace. An incremental pass plans
 * the documents that committed writes, physical changes and finished
 * operations named. A full pass plans every document a policy can affect:
 * those filed under an enabled policy, those with a replica owner or an
 * ingress pin, and those lying in a mirror target's backend folder. Startup, a
 * changed policy file, a structural tree change and the periodic safety net
 * ask for a full pass; `reconcile()` runs one at once.
 *
 * The policy file, the physical change feed and the existence of every
 * candidate are read before anything is planned, and a failure there stops the
 * pass with nothing submitted. Documents are then planned and submitted in
 * chunks, each plan from a complete read of that document.
 */
export default class StoragePolicyService {
    #workspace; #stored; #state; #logger; #timer; #scheduled; #fullTimer; #running; #stopped = false; #listener; #operationListener; #conflictListener;
    #audited = new Map();
    #background = null;
    #again = false;
    #tick = false;
    #logicalContext = new AsyncLocalStorage();
    #logicalQueue = Promise.resolve();
    #blocked = null;
    #lastRun = null;
    // What the next incremental pass plans.
    #dirtyDocs = new Set();
    #dirtyFolders = new Map();
    #dirtyContextPaths = new Set();
    #foldersDue = false;
    #fullRequested = false;
    // Owners whose document row is gone. Every pass stops while one remains.
    #missing = new Set();
    // owner -> { code, at, message?, path? }; `path` names a folder owner's tree folder.
    #issues = new Map();
    #detailed = 0;
    #omitted = 0;
    // Policy roots per tree as last read, for sorting tree events.
    #roots = null;
    #treeIds = null;
    #full = null;
    #last = null;
    #passes = { full: 0, incremental: 0 };
    constructor({ workspace, stored, state, logger }) {
        this.#workspace = workspace; this.#stored = stored; this.#state = state; this.#logger = logger;
        for (const name of ['reconcile', 'directoryMove', 'removeFromBackend']) {
            const action = this[name].bind(this);
            this[name] = (...args) => this.#exclusive(() => action(...args));
        }
    }
    // One logical operation at a time; an operation may call another.
    #exclusive(action) {
        if (this.#stopped && !this.#logicalContext.getStore()?.active) return Promise.reject(fault('STOPPED', 'Storage policy service is stopping'));
        if (this.#logicalContext.getStore()?.active) return action();
        const next = this.#logicalQueue.catch(() => {}).then(() => {
            const scope = { active: true };
            return this.#logicalContext.run(scope, async () => { try { return await action(); } finally { scope.active = false; } });
        });
        this.#logicalQueue = next; return next;
    }
    start() {
        const self = this;
        this.#listener = function (payload) { self.#workspaceEvent(this.event || '', payload || {}); };
        this.#workspace.on('**', this.#listener);
        this.#operationListener = op => this.#operationChanged(op);
        this.#stored.replicas.on('changed', this.#operationListener);
        this.#conflictListener = conflict => this.#conflictSetAside(conflict);
        this.#stored.replicas.on('conflict', this.#conflictListener);
        this.#timer = setInterval(() => this.schedule({ tick: true }), TICK_MS); this.#timer.unref?.();
        this.schedule();
    }
    /** Run a background pass soon: the documents named since the last one, or
     * everything a policy covers when a full pass is due. */
    schedule({ tick = false } = {}) {
        if (this.#stopped) return;
        this.#again = true;
        if (tick) this.#tick = true;
        if (this.#scheduled || this.#background) return;
        this.#scheduled = setTimeout(() => {
            this.#scheduled = null;
            this.#again = false;
            const timer = this.#tick; this.#tick = false;
            // One queued/running background pass, plus one flag. A long pass
            // must not enqueue another every 100 ms ahead of interactive
            // folder operations and shutdown.
            this.#background = this.#logicalContext.exit(() => this.#exclusive(() => this.#run({ tick: timer })))
                .catch(error => this.#logger.warn({ error: error.message, code: error.code }, 'Storage policy pass blocked'))
                .finally(() => {
                    this.#background = null;
                    this.#awaitFullPass();
                    if (this.#again) this.schedule();
                });
        }, DEBOUNCE_MS);
        this.#scheduled.unref?.();
    }
    /** Synapsd's journal: every committed document write, events or not. */
    documentsWritten(entry) {
        if (this.#stopped) return;
        let added = false;
        (entry?.ids || []).forEach((id, index) => {
            const doc = entry.documents?.[index];
            if (doc && !isFile(doc)) return;
            this.#dirtyDocs.add(Number(id)); added = true;
        });
        if (added) this.schedule();
    }
    #workspaceEvent(event, payload) {
        if (event === 'backend.changed') return this.schedule();
        if (event === 'trash.changed') {
            if (payload.documentId != null) this.#dirtyDocs.add(Number(payload.documentId));
            return this.schedule();
        }
        if (event === 'dataBackends.changed') return this.#requestFullPass();
        if (!event.startsWith('tree.') || event.startsWith('tree.document.')) return;
        const type = this.#treeType(payload.treeId);
        if (!type) return;
        // No valid policy file has been read yet: nothing to sort the event by.
        if (!this.#roots) return this.#requestFullPass();
        const roots = this.#roots[type];
        if (!roots.length) return;
        const under = p => roots.some(root => relativeTo(root, p) != null);
        const related = p => roots.some(root => relativeTo(root, p) != null || relativeTo(p, root) != null);
        if (event === 'tree.path.inserted') {
            // A new directory holds no documents. A new context node files
            // every document that already carries its layers.
            const created = type === 'context' ? payload.createdPaths : [payload.path];
            if (!Array.isArray(created)) return this.#requestFullPass();
            const affected = created.filter(p => p && under(p));
            if (!affected.length) return;
            for (const p of affected) this.#dirtyFolders.set(`${type}:${p}`, { type, path: p });
            if (type === 'context') this.#dirtyContextPaths.add(affected[0]);
            return this.schedule();
        }
        // A context path is a set of shared layers: a change anywhere in the
        // tree can re-file documents under a policy. A directory change is
        // judged by its paths.
        const structural = type === 'context'
            ? /^tree\.(path\.(moved|copied|removed)|layer\.(merged|subtracted|converted)|recalculated)$/.test(event)
                || (event === 'tree.layer.updated' && (!Array.isArray(payload.updates) || payload.updates.includes('name')))
            : /^tree\.path\.(moved|copied|removed)$/.test(event) && [payload.pathFrom, payload.pathTo, payload.path].some(p => p && related(p));
        if (structural) this.#requestFullPass();
    }
    #conflictSetAside({ owner, backend, key, contentId }) {
        if (this.#stopped || ownerDoc(owner) == null) return;
        const pending = [...(this.#state.get(CONFLICTS) || []), { document: ownerDoc(owner), backend, key, contentId, at: Date.now() }];
        void this.#state.put(CONFLICTS, pending).then(() => this.schedule(), () => {});
    }
    // The file a conflict set aside becomes a document when the index reaches
    // it. That document then points at the one it diverged from.
    async #linkConflicts() {
        const pending = this.#state.get(CONFLICTS) || [];
        if (!pending.length) return;
        const waiting = [];
        for (const conflict of pending) {
            const copy = await this.#workspace.getByChecksumString(String(conflict.contentId).replace('sha256:', 'sha256/')).catch(() => null);
            if (!copy?.id) { if (Date.now() - conflict.at < CONFLICT_LINK_MS) waiting.push(conflict); continue; }
            if (copy.id === conflict.document) continue;
            if (!(await this.#workspace.get(conflict.document).catch(() => null))) continue;
            await this.#workspace.assertRelation(copy.id, 'references', conflict.document);
            await this.#workspace.put({ id: copy.id, metadata: { ...copy.metadata, conflictOf: conflict.document } }, { context: null });
        }
        await this.#state.put(CONFLICTS, waiting.length ? waiting : null);
        if (waiting.length) this.schedule();
    }
    #operationChanged(op) {
        if (this.#stopped || !finished(op) || typeof op.owner !== 'string') return;
        // A document is planned again when its operation ends: one that waited
        // for it gets its plan, a completed one its first verification.
        const id = ownerDoc(op.owner);
        if (id != null) this.#dirtyDocs.add(id);
        else if (op.owner.startsWith(DIR_PREFIX) && this.#issues.has(op.owner)) this.#foldersDue = true;
        else return;
        this.schedule();
    }
    #requestFullPass() { this.#fullRequested = true; this.schedule(); }
    #treeType(treeId) {
        if (!treeId) return null;
        this.#treeIds ??= { context: this.#workspace.getContextTree().id, directory: this.#workspace.getDirectoryTree().id };
        return treeId === this.#treeIds.context ? 'context' : treeId === this.#treeIds.directory ? 'directory' : null;
    }
    #tree(type) { return type === 'context' ? this.#workspace.getContextTree() : this.#workspace.getDirectoryTree(); }
    // Whether a background pass has to be a full one.
    #fullDue(revision, tick) {
        const last = this.#full;
        if (!last || revision !== last.revision) return true; // startup, or a policy file not planned yet
        const since = Date.now() - last.endedAt, spacing = FULL_PASS_FACTOR * last.ms;
        if (!last.ok) return since >= Math.max(spacing, TICK_MS);
        if (this.#fullRequested) return since >= spacing;
        return tick && since >= Math.max(FULL_PASS_FLOOR_MS, spacing);
    }
    // A full pass that was asked for, or that failed, runs when its spacing allows.
    #awaitFullPass() {
        const last = this.#full;
        if (this.#stopped || this.#fullTimer || !last || (last.ok && !this.#fullRequested)) return;
        const due = last.endedAt + Math.max(FULL_PASS_FACTOR * last.ms, last.ok ? 0 : TICK_MS);
        this.#fullTimer = setTimeout(() => { this.#fullTimer = null; this.schedule(); }, Math.max(0, due - Date.now()) + 1);
        this.#fullTimer.unref?.();
    }
    async stop() {
        this.#stopped = true; clearTimeout(this.#scheduled); clearTimeout(this.#fullTimer); clearInterval(this.#timer);
        this.#workspace.off('**', this.#listener);
        if (this.#operationListener) this.#stored.replicas.off('changed', this.#operationListener);
        if (this.#conflictListener) this.#stored.replicas.off('conflict', this.#conflictListener);
        await this.#running?.catch(() => {});
        await this.#logicalQueue.catch(() => {});
    }
    status() {
        // `operations` is a page of the unfinished work; `counts` covers all of it.
        const operations = this.#stored.replicas.list({ limit: 200, active: true });
        const counts = this.#stored.replicas.counts();
        const byCode = {}, items = [];
        for (const [owner, issue] of this.#issues) {
            byCode[issue.code] = (byCode[issue.code] || 0) + 1;
            if (issue.message == null) continue;
            items.push({ owner, documentId: ownerDoc(owner), ...(issue.path ? { path: issue.path } : {}), code: issue.code, message: issue.message, at: issue.at });
        }
        const count = this.#issues.size + this.#omitted;
        const waiting = byCode.PREVIOUS_OPERATION_PENDING || 0;
        // A document waiting for its own earlier operation is work in progress.
        const stuck = Object.entries(byCode).filter(([code]) => code !== 'PREVIOUS_OPERATION_PENDING');
        const error = this.#blocked || (stuck.length || this.#omitted ? { code: 'ITEMS_NOT_PLANNED',
            message: `${count - waiting} items could not be planned (${stuck.map(([code, n]) => `${code}: ${n}`).join(', ')}); see issues` } : null);
        const pendingDocuments = this.#dirtyDocs.size;
        const state = error || counts.blocked ? 'blocked'
            : counts.pending + counts.running || waiting || pendingDocuments || this.#fullRequested ? 'pending' : 'idle';
        return { state, lastRun: this.#lastRun, error, operations, counts,
            // What could not be planned, by owner. `items` is a bounded sample
            // with the reason; `count` and `byCode` cover all of them.
            issues: { count, byCode, items, truncated: count > items.length },
            pass: { running: Boolean(this.#running), pendingDocuments, fullRequested: this.#fullRequested,
                counts: { ...this.#passes }, last: this.#last,
                full: this.#full ? { at: this.#full.endedAt, ms: this.#full.ms, ok: this.#full.ok, ...(this.#full.ok ? { documents: this.#full.documents } : {}) } : null } };
    }
    #recordIssue(owner, error, path = null) {
        const prior = this.#issues.get(owner);
        if (!prior && this.#issues.size >= ISSUE_LIMIT) { this.#omitted++; return; }
        // Re-inserted at the end, so a timer pass looks at the oldest first.
        this.#issues.delete(owner);
        const detailed = prior?.message != null || this.#detailed < ISSUE_ITEMS;
        if (detailed && prior?.message == null) this.#detailed++;
        this.#issues.set(owner, { code: error.code, at: Date.now(), ...(detailed ? { message: String(error.message).slice(0, 400) } : {}), ...(path ? { path } : {}) });
    }
    #clearIssue(owner) {
        const prior = this.#issues.get(owner);
        if (!prior) return;
        if (prior.message != null) this.#detailed--;
        this.#issues.delete(owner);
    }
    #assertRunning() { if (this.#stopped) throw fault('STOPPED', 'Storage policy service is stopping'); }
    /** Bring everything policies cover to the desired state now: a full pass. */
    async reconcile({ dryRun = false } = {}) { return this.#run({ full: true, dryRun }); }
    async #run(options) {
        this.#assertRunning();
        while (this.#running) await this.#running.catch(() => {});
        this.#assertRunning();
        this.#running = this.#pass(options);
        try {
            const result = await this.#running;
            this.#blocked = null; this.#lastRun = Date.now();
            return result;
        } catch (error) {
            this.#blocked = { code: error.code || 'POLICY_ERROR', message: error.message }; this.#lastRun = Date.now();
            throw error;
        } finally { this.#running = null; }
    }
    // `documents` narrows the pass to those ids; `strict` then makes a condition
    // of any one of them stop the pass, for a caller that needs all of them planned.
    async #pass({ full = false, documents = null, folders = false, strict = false, dryRun = false, tick = false }) {
        const ws = this.#workspace, replicas = this.#stored.replicas, started = Date.now();
        const config = readPolicyConfig(ws);
        // Invalid or unreadable configuration blocks the pass. It is NEVER an
        // empty desired-state set (which would retire every managed replica).
        const policies = config.policies.map(p => normalizePolicy(p, ws));
        this.#rememberRoots(policies);
        const everything = full || (!documents && this.#fullDue(config.revision, tick));
        // A pass over everything named so far takes it; a failed one puts it back.
        const takes = !documents && !dryRun;
        const taken = { docs: new Set(), folders: new Map(), paths: new Set(), foldersDue: false, full: false };
        try {
            if (!dryRun) {
                const removal = this.#state.get(REMOVE_INTENT);
                if (removal) await this.#applyRemovalIntent(removal);
                await this.#recoverDirectoryMove();
                await this.#consumeChanges(policies);
                await this.#linkConflicts();
            }
            if (takes) {
                taken.docs = this.#dirtyDocs; this.#dirtyDocs = new Set();
                taken.folders = this.#dirtyFolders; this.#dirtyFolders = new Map();
                taken.paths = this.#dirtyContextPaths; this.#dirtyContextPaths = new Set();
                taken.foldersDue = this.#foldersDue; this.#foldersDue = false;
                if (everything) { taken.full = this.#fullRequested; this.#fullRequested = false; this.#omitted = 0; }
            }
            let ids;
            if (everything) ids = await this.#candidates(policies, takes ? taken.docs : this.#dirtyDocs);
            else {
                ids = new Set(documents || taken.docs);
                for (const p of taken.paths) for (const id of await this.#filedUnder(this.#tree('context'), p, true)) ids.add(Number(id));
                // The timer also looks again at some of what could not be planned.
                if (tick) {
                    let n = 0;
                    for (const owner of this.#issues.keys()) {
                        if (++n > ISSUE_RECHECK) break;
                        if (owner.startsWith(DIR_PREFIX)) taken.foldersDue = true; else ids.add(ownerDoc(owner));
                    }
                }
            }
            for (const id of this.#missing) ids.add(id);
            // With no enabled policy and no ingress pin only an owner or an
            // operation gives a document anything to plan.
            if (!policies.some(p => p.enabled) && !replicas.hasIngress) {
                for (const id of ids) if (!this.#missing.has(id) && !replicas.owner(docOwner(id)) && !this.#latest(docOwner(id))) ids.delete(id);
            }
            const present = await this.#present(ids);
            const walk = everything || folders || taken.foldersDue;
            const withheld = error => { if (strict || !OWNER_CONDITIONS.has(error.code)) throw error; };
            const folderPlans = walk ? await this.#folderPlans(policies, !dryRun, withheld)
                : await this.#createdFolderPlans(taken.folders, policies, withheld);
            const unchanged = () => { if (readPolicyConfig(ws).revision !== config.revision) throw fault('POLICY_CHANGED', 'Policy configuration changed during planning'); };
            const submit = async plans => {
                let queued = 0, failed = 0;
                if (!plans.length) return { queued, failed };
                unchanged();
                for (const plan of plans) {
                    this.#assertRunning();
                    try {
                        if (plan.finishIngress) await replicas.finishUnmirroredIngress(plan.finishIngress);
                        else if (plan.supersedes) await replicas.supersede(plan.supersedes, plan);
                        else replicas.submit(plan);
                        queued++; this.#clearIssue(plan.owner);
                    } catch (error) {
                        withheld(error);
                        failed++; this.#recordIssue(plan.owner, error, folderPlans.paths.get(plan.owner));
                    }
                }
                return { queued, failed };
            };
            // What every document of this pass is planned against.
            const view = { policies, blob: blobBackendName(ws), enabled: policies.filter(p => p.enabled).map(policy => {
                const parsed = parsePolicyPath(policy.path);
                return { policy, parsed, tree: this.#tree(parsed.tree) };
            }) };
            let processed = 0, matched = 0, queued = 0, failed = 0, seen = 0;
            const count = result => { queued += result.queued; failed += result.failed; };
            // Folders exist before the files placed into them.
            if (!dryRun) count(await submit(folderPlans.creates));
            for (let offset = 0; offset < present.length; offset += CHUNK) {
                this.#assertRunning();
                await yieldToIO();
                const page = await ws.getDocumentsByIdArray(present.slice(offset, offset + CHUNK));
                if (page?.error || !Array.isArray(page?.data)) throw new Error(`Incomplete document listing: ${page?.error || 'no rows'}`);
                const pins = this.#ingressPins();
                const plans = [];
                for (const doc of page.data) {
                    if (++seen % 32 === 0) await yieldToIO();
                    this.#assertRunning();
                    const owner = docOwner(doc.id);
                    if (!isFile(doc)) { this.#clearIssue(owner); continue; }
                    if (ws.isRemovalHeld?.(doc.id)) continue;
                    processed++;
                    try {
                        const endpoints = await ws.documentByteEndpoints(doc);
                        const previous = replicas.owner(owner);
                        if (!dryRun) await this.#projectUnmanagedFile(doc, view, endpoints, previous);
                        const plan = await this.#documentPlan(doc, view, endpoints, previous, pins);
                        if (plan) plans.push(plan); else if (!dryRun) this.#clearIssue(owner);
                    } catch (error) {
                        withheld(error);
                        failed++;
                        if (!dryRun) this.#recordIssue(owner, error);
                    }
                }
                matched += plans.length;
                if (!dryRun) count(await submit(plans));
            }
            // A folder is retired after the files that left it, deepest first.
            if (!dryRun) count(await submit(folderPlans.retirements));
            unchanged();
            failed += folderPlans.failed;
            if (!dryRun) {
                const removal = this.#state.get(REMOVE_INTENT);
                if (removal?.applied && removal.documents.every(d => this.#latest(docOwner(d.id))?.state === 'complete')
                    && !replicas.owners(DOC_PREFIX).some(o => o.replicas.some(r => r.mirror !== false && r.backend === removal.backend
                        && (r.key === removal.key || (removal.directory && r.key.startsWith(`${removal.key}/`)))))) {
                    await this.#state.put(REMOVE_INTENT, null);
                }
                const ms = Date.now() - started;
                if (everything) this.#full = { revision: config.revision, endedAt: Date.now(), ms, ok: true, documents: processed };
                if (everything) this.#passes.full++; else this.#passes.incremental++;
                this.#last = { kind: everything ? 'full' : 'incremental', at: Date.now(), ms, documents: processed, queued, failed };
            }
            return { processed, matched, folders: folderPlans.count, queued, failed, nextOffset: null, dryRun };
        } catch (error) {
            // Nothing that was named is forgotten by a pass that stopped.
            for (const id of taken.docs) this.#dirtyDocs.add(id);
            for (const [key, folder] of taken.folders) this.#dirtyFolders.set(key, folder);
            for (const p of taken.paths) this.#dirtyContextPaths.add(p);
            this.#foldersDue ||= taken.foldersDue;
            this.#fullRequested ||= taken.full;
            if (everything && !dryRun) this.#full = { revision: config.revision, endedAt: Date.now(), ms: Date.now() - started, ok: false };
            throw error;
        }
    }
    #rememberRoots(policies) {
        const roots = { context: [], directory: [] };
        for (const policy of policies) if (policy.enabled) { const parsed = parsePolicyPath(policy.path); roots[parsed.tree].push(parsed.path); }
        this.#roots = roots;
    }
    // Ids filed at `path` (and below it when recursive). A context path lists
    // deeper filings too; the plan decides which of them the policy covers.
    async #filedUnder(tree, treePath, recursive) {
        if (!tree.pathExists(treePath)) return [];
        if (tree.type === 'context' || !recursive) return tree.memberIds(treePath);
        const ids = await tree.findRecursive(treePath);
        if (!ids) throw new Error(`Incomplete listing of ${treePath}`);
        return ids.toArray();
    }
    /** Every document a policy can affect, as ids. */
    async #candidates(policies, dirty) {
        const ws = this.#workspace, replicas = this.#stored.replicas, blob = blobBackendName(ws);
        const ids = new Set(dirty);
        const add = list => { for (const id of list) ids.add(Number(id)); };
        for (const policy of policies.filter(p => p.enabled)) {
            this.#assertRunning();
            await yieldToIO();
            const parsed = parsePolicyPath(policy.path);
            add(await this.#filedUnder(this.#tree(parsed.tree), parsed.path, policy.recursive));
            if (policy.kind !== 'mirror') continue;
            // Files that lie in a mirror's backend folder are projected into
            // the tree: the backends tree files them by folder.
            for (const target of policy.targets) {
                const root = target.backend === blob ? null : ws.getBackendTreeRoot(target.backend);
                if (!root) continue;
                add(await this.#filedUnder(ws.getBackendsTree(), `${root}${target.folder ? `/${target.folder}` : ''}`, target.recursive && policy.recursive));
            }
        }
        // Documents that left every policy still own replicas to retire or return.
        for (const owner of replicas.ownerIds(DOC_PREFIX)) ids.add(ownerDoc(owner));
        if (replicas.hasIngress) for (const pin of replicas.ingress()) {
            if (pin.owner) { const id = ownerDoc(pin.owner); if (id != null) ids.add(id); continue; }
            const doc = /^sha256:[a-f0-9]{64}$/.test(pin.contentId || '') ? await ws.getByChecksumString(pin.contentId.replace(':', '/')) : null;
            if (doc?.id != null) ids.add(Number(doc.id));
        }
        for (const owner of this.#issues.keys()) { const id = ownerDoc(owner); if (id != null) ids.add(id); }
        return ids;
    }
    // The ids that exist. An owner whose document row is gone stops the pass:
    // deleted database rows are not permission to destroy remaining bytes. The
    // orphan/trash workflow owns those records; expose them for review.
    async #present(ids) {
        const ws = this.#workspace, replicas = this.#stored.replicas, present = [];
        const wanted = [...ids].filter(id => Number.isSafeInteger(id) && id > 0);
        for (let offset = 0; offset < wanted.length; offset += CHUNK) {
            this.#assertRunning();
            if (offset) await yieldToIO();
            const chunk = wanted.slice(offset, offset + CHUNK);
            const existing = new Set(await ws.existingDocumentIds(chunk));
            for (const id of chunk) {
                if (existing.has(id)) { present.push(id); this.#missing.delete(id); continue; }
                if (replicas.owner(docOwner(id))?.replicas.length) this.#missing.add(id);
                else { this.#missing.delete(id); this.#clearIssue(docOwner(id)); }
            }
        }
        if (this.#missing.size) {
            const owners = [...this.#missing].slice(0, 20).map(docOwner);
            throw fault('DOCUMENT_MISSING', `Storage owners have missing documents: ${owners.join(', ')}${this.#missing.size > owners.length ? ` and ${this.#missing.size - owners.length} more` : ''}`);
        }
        return present;
    }
    // Ingress pins by content, read once per chunk of documents.
    #ingressPins() {
        const replicas = this.#stored.replicas;
        if (!replicas.hasIngress) return null;
        const pins = new Map();
        for (const pin of replicas.ingress()) {
            if (!pins.has(pin.contentId)) pins.set(pin.contentId, []);
            pins.get(pin.contentId).push(pin);
        }
        return pins;
    }
    #latest(owner) {
        return this.#stored.replicas.latest(owner);
    }
    async #audit(owner, operationId) {
        const previous = this.#audited.get(owner);
        if (previous?.operationId === operationId && Date.now() - previous.at < 15 * 60_000) return [];
        const differences = await this.#stored.replicas.audit(owner);
        this.#audited.delete(owner);
        if (!differences.length) {
            this.#audited.set(owner, { operationId, at: Date.now() });
            if (this.#audited.size > AUDIT_MEMORY) this.#audited.delete(this.#audited.keys().next().value);
        }
        return differences;
    }
    // The newest ingress pin that holds this content for the owner, or for a
    // file no owner had claimed when it was written.
    #ingressFor(pins, owner, contentId, endpoints) {
        let newest = null;
        for (const pin of pins?.get(contentId) || []) {
            if (pin.owner !== owner && !(pin.owner == null && endpoints.some(e => e.backend === pin.backend && e.key === pin.key))) continue;
            if (!newest || pin.seq > newest.seq) newest = pin;
        }
        return newest;
    }
    async #documentPlan(doc, { policies, enabled, blob }, endpoints, previous, pins) {
        const ws = this.#workspace, owner = docOwner(doc.id), latest = this.#latest(owner);
        if (!enabled.length && !previous && !latest && !pins) return null;
        const placements = await ws.listDocumentPlacements(doc.id); // must propagate lookup errors
        let source = endpoints.find(e => e.backend === blob) || endpoints[0];
        const sha = (doc.checksumArray || []).map(s => String(s).match(/^sha256[/:]([a-f0-9]{64})$/i)?.[1]).find(Boolean);
        if (!sha) { if (previous) throw fault('CONTENT_ID_MISSING', `No content identity for document ${doc.id}`); return null; }
        const contentKey = `${sha.slice(0, 2)}/${sha.slice(2, 4)}/${sha}`;
        const ingress = this.#ingressFor(pins, owner, `sha256:${sha}`, endpoints);
        // The content store names a blob by its hash; the file's name is the one
        // it has on a backend that keeps names, the managed copy first.
        const named = endpoints.filter(e => e.backend !== blob).sort((a, b) =>
            Number(Boolean(previous?.replicas.some(r => endpointKey(r) === endpointKey(b)))) - Number(Boolean(previous?.replicas.some(r => endpointKey(r) === endpointKey(a))))
            || endpointKey(a).localeCompare(endpointKey(b)))[0];
        const filename = transferFilename(doc, { sourceKey: (source?.backend === blob ? named?.key : source?.key) || source?.key, sourceUrl: source?.url });
        const replicas = [], kept = [];
        for (const { policy, parsed, tree } of enabled) {
            const filter = policy.filter || {};
            if (filter.schema && !String(doc.schema).startsWith(`data/schema/${filter.schema.replace(/^data\/schema\//, '')}`)) continue;
            if (filter.filename && !glob(filter.filename, filename)) continue;
            const mime = doc.metadata?.contentType || doc.locations?.find(l => l.metadata?.contentType)?.metadata.contentType || '';
            if (filter.mime && !glob(filter.mime, mime)) continue;
            for (const placement of placements.filter(p => p.treeId === tree.id)) for (const virtualPath of filedPaths(placement)) {
                const rel = relativeTo(parsed.path, virtualPath);
                if (rel == null || (!policy.recursive && rel !== '')) continue;
                for (const target of policy.targets) {
                    // The content store keeps its copy under the content key.
                    if (target.backend === blob) { kept.push({ policy: policy.id, treeId: tree.id, virtualPath }); continue; }
                    const scope = { doc: { ...doc, created: doc.created || doc.createdAt || '1970-01-01', metadata: { ...doc.metadata, filename } }, sourceKey: filename };
                    const key = joinKey(expandKeyTemplate(target.folder, scope), target.recursive ? rel : '', target.key ? expandKeyTemplate(target.key, scope) : filename);
                    if (key.includes('{{')) throw fault('INVALID_TEMPLATE', `Unresolved template: ${key}`);
                    replicas.push({ backend: target.backend, key, mirror: policy.kind === 'mirror', onConflict: target.onConflict,
                        // Filing an already indexed source into an explicit
                        // mirror grants ownership of that known location.
                        // Equal-but-unrelated destination files are not adopted.
                        adopt: policy.kind === 'mirror' && endpoints.some(e => e.backend === target.backend && e.key === key),
                        bindings: [{ policy: policy.id, treeId: tree.id, virtualPath, root: target.folder, virtualRoot: parsed.path, recursive: target.recursive }] });
                }
            }
        }
        // Disabling/deleting a policy stops managing its copies. It does not
        // grant permission to delete previously stored user data.
        const preserve = (previous?.replicas || []).filter(old => old.bindings?.some(b => !policies.some(p => p.id === b.policy && p.enabled)))
            .map(({ backend, key }) => ({ backend, key }));
        const combined = new Map();
        for (const r of replicas) {
            const prior = combined.get(endpointKey(r));
            if (prior && (prior.mirror !== r.mirror || prior.onConflict !== r.onConflict)) throw fault('CONFLICTING_POLICIES', `Policies disagree at ${r.backend}:${r.key}`);
            if (prior) prior.bindings.push(...r.bindings); else combined.set(endpointKey(r), r);
        }
        const desired = [...combined.values()];
        if (kept.length) {
            // Nothing releases a copy that no operation ever accounted for:
            // a document kept only in the content store needs no plan.
            if (!desired.length && !previous && !latest && !ingress && endpoints.some(e => e.backend === blob && e.key === contentKey)) return null;
            // First, so the content store holds the bytes before a copy
            // elsewhere is moved or retired.
            desired.unshift({ backend: blob, key: contentKey, mirror: false, bindings: kept });
        }
        if (!desired.length && !previous?.replicas.length && !latest) return ingress ? { owner, finishIngress: ingress } : null;
        // Preserve a durable byte location when the last mirrored placement is
        // removed. Orphan retention is a separate, explicit lifecycle.
        if (!desired.length) {
            if (!blob) throw fault('NO_STAGING_BACKEND', 'Cannot safely leave a mirror without a staging backend');
            desired.push({ backend: blob, key: contentKey, mirror: false });
        }
        // Whether a location is adopted follows from what the document holds
        // when the plan is made, so it is not part of the desired state.
        const desiredHash = hash([`sha256:${sha}`, desired.map(({ adopt: _adopt, ...replica }) => replica), preserve]);
        // A location the document has since been found at is adopted once.
        const adoption = desired.some(r => r.adopt
            && previous?.replicas.some(old => old.backend === r.backend && (old.requestedKey || old.key) === r.key && !old.managed)
            && !latest?.plan.replicas.some(old => endpointKey(old) === endpointKey(r) && old.adopt));
        if (latest?.plan.desiredHash === desiredHash && !adoption && (!ingress || (latest.plan.ingressSeq || 0) >= ingress.seq)) {
            if (latest.state === 'complete') {
                const differences = await this.#audit(owner, latest.id);
                // A copy whose bytes differ waits for the index to put the new
                // version on its document. A copy that is gone from a backend
                // that answered is written again by the plan below.
                if (differences.some(d => d.reason !== 'missing')) throw fault('REPLICA_DRIFT', `Replica verification failed: ${JSON.stringify(differences)}`);
                if (!differences.length) return null;
                const gone = new Set(differences.map(endpointKey));
                const held = endpoints.filter(e => !gone.has(endpointKey(e)));
                source = held.find(e => e.backend === blob) || held[0];
                if (!source) throw fault('NO_SOURCE', `The only copy of document ${doc.id} is gone from ${differences.map(d => `${d.backend}:${d.key}`).join(', ')}`);
            } else return null;
        }
        // Never interleave a new desired version with an unresolved older one.
        const supersedes = latest && !finished(latest) && latest.plan.contentId !== `sha256:${sha}` ? latest.id : null;
        if (latest && !finished(latest) && !supersedes) throw fault('PREVIOUS_OPERATION_PENDING', `${owner} has an unfinished operation ${latest.id}`);
        if (!source && !ingress) throw fault('NO_SOURCE', `Document ${doc.id} has no readable byte location`);
        // The content store's copy is released once the other targets hold the
        // bytes, unless a policy keeps it there or still has to be preserved.
        const release = desired.some(r => r.backend === blob) ? [] : endpoints
            .filter(e => e.backend === blob && !preserve.some(kept => endpointKey(kept) === endpointKey(e)))
            .map(e => ({ backend: e.backend, key: e.key, contentId: `sha256:${sha}` }));
        if (supersedes) for (const old of latest.plan.release || []) {
            if (!desired.some(r => endpointKey(r) === endpointKey(old)) && !release.some(r => endpointKey(r) === endpointKey(old))) {
                release.push({ ...old, contentId: old.contentId || latest.plan.contentId });
            }
        }
        return { id: `policy:${randomUUID()}`, owner, contentId: `sha256:${sha}`, desiredHash, ...(supersedes ? { supersedes } : {}),
            ...(ingress ? { sourceCacheKey: ingress.cacheKey, ingressSeq: ingress.seq, ingressSource: { backend: ingress.backend, key: ingress.key } } : {}),
            ...(source ? { source: { backend: source.backend, key: source.key } } : {}), replicas: desired, preserve,
            release };
    }
    async #projectUnmanagedFile(doc, { enabled }, endpoints, owner) {
        const mirrors = enabled.filter(({ policy }) => policy.kind === 'mirror');
        if (!mirrors.length) return;
        let placements = null;
        for (const endpoint of endpoints) {
            if (owner?.replicas.some(r => endpointKey(r) === endpointKey(endpoint))) continue;
            const filename = path.posix.basename(endpoint.key);
            for (const { policy, parsed, tree } of mirrors) {
                const f = policy.filter || {};
                if (f.schema && f.schema !== 'file' && !String(doc.schema).startsWith(`data/schema/${f.schema.replace(/^data\/schema\//, '')}`)) continue;
                if (f.filename && !glob(f.filename, filename)) continue;
                const mime = doc.metadata?.contentType || doc.locations?.find(l => l.metadata?.contentType)?.metadata.contentType || '';
                if (f.mime && !glob(f.mime, mime)) continue;
                for (const target of policy.targets.filter(t => t.backend === endpoint.backend && t.folder != null)) {
                    const relative = relativeTo(target.folder, endpoint.key);
                    if (relative == null || !relative) continue;
                    const parent = path.posix.dirname(relative);
                    if (parent !== '.' && (!target.recursive || !policy.recursive)) continue;
                    const destination = parsed.path + (parent === '.' ? '' : `/${parent}`);
                    placements ??= await this.#workspace.listDocumentPlacements(doc.id);
                    if (placements.some(p => p.treeId === tree.id && p.paths.includes(destination))) continue;
                    await this.#workspace.link(doc.id, tree.type === 'context'
                        ? { context: { tree: tree.id, path: destination }, emitEvent: false }
                        : { context: null, directory: { tree: tree.id, path: destination }, emitEvent: false });
                    placements = null;
                }
            }
        }
    }
    // The directory replicas the enabled mirror policies ask for at one tree folder.
    #folderReplicas(policies, type, treeId, virtualPath) {
        const replicas = [];
        for (const policy of policies) {
            if (!policy.enabled || policy.kind !== 'mirror') continue;
            const parsed = parsePolicyPath(policy.path);
            const rel = parsed.tree === type ? relativeTo(parsed.path, virtualPath) : null;
            if (rel == null || (rel && !policy.recursive)) continue;
            for (const target of policy.targets.filter(t => t.recreateDirectories)) {
                const key = joinKey(target.folder, target.recursive ? rel : '');
                if (key) replicas.push({ backend: target.backend, key, kind: 'directory', bindings: [{ policy: policy.id, treeId, virtualPath }] });
            }
        }
        return replicas;
    }
    // The plan that brings one folder owner to `replicas`, or null when it is there.
    async #folderPlan(owner, replicas) {
        const desiredHash = hash(replicas), latest = this.#latest(owner);
        if (latest?.plan.desiredHash === desiredHash) {
            if (latest.state === 'complete' && (await this.#audit(owner, latest.id)).length) throw fault('DIRECTORY_DRIFT', 'A mirrored directory changed outside the operation journal');
            return null;
        }
        if (latest && !finished(latest)) throw fault('PREVIOUS_OPERATION_PENDING', `${owner} has an unfinished operation ${latest.id}`);
        return { id: `policy:${randomUUID()}`, owner, replicas, desiredHash };
    }
    // Plans for folder owners: those that gain replicas, then those that only
    // lose them, deepest first. `record` keeps what could not be planned.
    async #plannedFolders(wanted, record, withheld) {
        const creates = [], retirements = [], paths = new Map();
        let failed = 0, visited = 0;
        for (const [owner, { replicas, path: where }] of wanted) {
            if (++visited % 32 === 0) await yieldToIO();
            this.#assertRunning();
            paths.set(owner, where);
            try {
                const plan = await this.#folderPlan(owner, replicas);
                if (plan) (replicas.length ? creates : retirements).push(plan);
                else if (record) this.#clearIssue(owner);
            } catch (error) {
                withheld(error);
                failed++;
                if (record) this.#recordIssue(owner, error, where);
            }
        }
        const depth = plan => Math.max(0, ...(this.#stored.replicas.owner(plan.owner)?.replicas || []).map(r => r.key.split('/').length));
        retirements.sort((a, b) => depth(b) - depth(a));
        return { creates, retirements, paths, count: creates.length + retirements.length, failed };
    }
    /** Every folder under a mirror policy and every folder owner that is no longer wanted. */
    async #folderPlans(policies, record, withheld) {
        const wanted = new Map();
        const display = (type, virtualPath) => `${type === 'context' ? 'ctx' : 'dir'}:${virtualPath}`;
        let visited = 0;
        for (const policy of policies.filter(p => p.enabled && p.kind === 'mirror' && p.targets.some(t => t.recreateDirectories))) {
            const parsed = parsePolicyPath(policy.path);
            const tree = this.#tree(parsed.tree);
            if (!tree.pathExists(parsed.path)) continue;
            const walk = async virtualPath => {
                if (++visited % 32 === 0) await yieldToIO();
                this.#assertRunning();
                const owner = `${DIR_PREFIX}${hash([tree.id, virtualPath])}`;
                if (!wanted.has(owner)) {
                    const replicas = this.#folderReplicas(policies, parsed.tree, tree.id, virtualPath);
                    if (replicas.length) wanted.set(owner, { replicas, path: display(parsed.tree, virtualPath) });
                }
                if (policy.recursive) for (const name of await tree.listDirectories(virtualPath)) await walk(`${virtualPath}/${name}`);
            };
            await walk(parsed.path);
        }
        for (const old of this.#stored.replicas.owners(DIR_PREFIX)) if (!wanted.has(old.owner)) {
            const binding = old.replicas.flatMap(r => r.bindings || [])[0];
            wanted.set(old.owner, { replicas: old.replicas.filter(r => r.bindings?.some(b => !policies.some(p => p.id === b.policy && p.enabled))).map(r => ({ ...r, mirror: false })),
                path: binding ? display(this.#treeType(binding.treeId), binding.virtualPath) : null });
        }
        // Every folder owner is judged again below.
        if (record) for (const owner of [...this.#issues.keys()]) if (owner.startsWith(DIR_PREFIX)) this.#clearIssue(owner);
        return this.#plannedFolders(wanted, record, withheld);
    }
    // Plans for the tree folders that were created since the last pass.
    async #createdFolderPlans(folders, policies, withheld) {
        const wanted = new Map();
        for (const folder of folders.values()) {
            const tree = this.#tree(folder.type);
            if (!tree.pathExists(folder.path)) continue;
            const replicas = this.#folderReplicas(policies, folder.type, tree.id, folder.path);
            if (replicas.length) wanted.set(`${DIR_PREFIX}${hash([tree.id, folder.path])}`, { replicas, path: `${folder.type === 'context' ? 'ctx' : 'dir'}:${folder.path}` });
        }
        return this.#plannedFolders(wanted, true, withheld);
    }
    async removeFromBackend({ backend, key, directory = false }) {
        if (this.#running) await this.#running;
        await this.#stored.replicas.drain();
        this.#stored.replicas.assertIdleEndpoint(backend, key, { directory });
        const config = readPolicyConfig(this.#workspace);
        const active = new Set(config.policies.filter(p => p.enabled !== false).map(p => p.id));
        const owners = directory ? this.#stored.replicas.owners(DOC_PREFIX) : this.#stored.replicas.ownersAt(backend, key, DOC_PREFIX);
        const matches = owners.flatMap(owner => owner.replicas
            .filter(r => r.mirror && r.backend === backend && (directory ? r.key.startsWith(`${key}/`) : r.key === key))
            .flatMap(replica => (replica.bindings || []).filter(b => active.has(b.policy)).map(binding => ({ owner, replica, binding }))));
        const directories = directory ? this.#stored.replicas.owners(DIR_PREFIX).flatMap(owner => owner.replicas
            .filter(r => r.backend === backend && (r.key === key || r.key.startsWith(`${key}/`)))
            .flatMap(r => (r.bindings || []).filter(b => active.has(b.policy)))) : [];
        if (!matches.length && !directories.length) return null;
        let intent = this.#state.get(REMOVE_INTENT);
        if (intent && (intent.backend !== backend || intent.key !== key)) throw fault('REMOVE_PENDING', 'A previous mirrored removal is unfinished');
        if (!intent) {
            const documents = new Map();
            for (const { owner, replica, binding } of matches) {
                const id = ownerDoc(owner.owner);
                if (!documents.has(id)) documents.set(id, { id, placements: await this.#workspace.listDocumentPlacements(id), remove: [] });
                documents.get(id).remove.push(binding);
                if (!replica.managed) await this.#stored.replicas.adopt(owner.owner, replica);
            }
            intent = { backend, key, directory, documents: [...documents.values()], directories };
            await this.#state.put(REMOVE_INTENT, intent);
        }
        await this.#applyRemovalIntent(intent);
        // The documents this removal unfiled and the folders: the rest of the
        // workspace is not part of it, and all of these have to be planned.
        await this.#run({ documents: intent.documents.map(d => d.id), folders: true, strict: true });
        await this.#stored.replicas.drain();
        for (const document of intent.documents) {
            const latest = this.#latest(docOwner(document.id));
            if (latest?.state !== 'complete') throw fault('REMOVE_PENDING', `Removal is waiting for ${latest?.id || 'storage planning'}`);
        }
        await this.#state.put(REMOVE_INTENT, null);
        this.schedule();
        return { ok: true, state: 'complete', id: matches[0]?.owner.contentId, seq: this.#stored.head() };
    }
    async #applyRemovalIntent(intent) {
        if (intent.applied) return;
        for (const document of intent.documents) {
            for (const binding of document.remove) {
                const tree = this.#workspace.getTree(binding.treeId);
                const selector = tree.type === 'context' ? { context: { tree: tree.id, path: binding.virtualPath } }
                    : { context: null, directory: { tree: tree.id, path: binding.virtualPath } };
                await this.#workspace.unlink(document.id, selector, { recursive: tree.type === 'context', emitEvent: false });
            }
            for (const placement of document.placements) {
                if (placement.type !== 'context') continue;
                const paths = filedPaths(placement).filter(p => p !== '/' && !document.remove.some(b => b.treeId === placement.treeId && b.virtualPath === p));
                for (const p of paths) await this.#workspace.link(document.id, { context: { tree: placement.treeId, path: p }, emitEvent: false });
            }
        }
        for (const binding of [...intent.directories].sort((a, b) => b.virtualPath.length - a.virtualPath.length)) {
            const tree = this.#workspace.getTree(binding.treeId);
            if (tree.pathExists(binding.virtualPath)) {
                const result = await tree.removePath(binding.virtualPath, true);
                if (result?.error) throw new Error(result.error);
            }
        }
        intent.applied = true;
        await this.#state.put(REMOVE_INTENT, intent);
    }
    async directoryMove(phase, input) {
        if (phase === 'create') return this.#createDirectory(input);
        const key = DIRECTORY_INTENT;
        if (phase === 'complete') {
            if (!input.result?.ok) { await this.#state.put(key, null); return; }
            await this.#recoverDirectoryMove();
            this.schedule(); return;
        }
        if (this.#running) await this.#running;
        await this.#stored.replicas.drain();
        this.#stored.replicas.assertIdleEndpoint(input.backend, input.from, { directory: true });
        const pending = this.#state.get(key);
        if (pending && pending.operationId !== input.operationId) throw fault('DIRECTORY_OPERATION_PENDING', 'Another mirrored directory operation is unfinished');
        if (pending) return pending;
        const policies = readPolicyConfig(this.#workspace).policies.map(p => normalizePolicy(p, this.#workspace));
        const moves = [];
        for (const policy of policies.filter(p => p.enabled && p.kind === 'mirror')) for (const target of policy.targets) {
            if (target.backend !== input.backend || target.folder == null) continue;
            const fromRel = relativeTo(target.folder, input.from), toRel = relativeTo(target.folder, input.to);
            if (fromRel == null && toRel == null) continue;
            if (!fromRel || !toRel || !target.recursive) throw fault('UNSUPPORTED_DIRECTORY_MOVE', 'Move crosses a mirror root or a flat mapping; change the virtual placement first');
            const parsed = parsePolicyPath(policy.path);
            const tree = parsed.tree === 'context' ? this.#workspace.getContextTree() : this.#workspace.getDirectoryTree();
            const from = `${parsed.path}/${fromRel}`, to = `${parsed.path}/${toRel}`;
            if (!tree.pathExists(from)) continue;
            if (tree.pathExists(to)) throw fault('VIRTUAL_TARGET_EXISTS', `Virtual destination exists: ${to}`);
            if (!moves.some(m => m.treeId === tree.id && m.from === from && m.to === to)) moves.push({ treeId: tree.id, from, to });
        }
        if (!moves.length) return null;
        const intent = { ...input, moves };
        // Persist the exact user intent before any physical rename. Restart
        // repeats the same Stored receipt and the same logical projection.
        await this.#state.put(key, intent);
        return intent;
    }
    async #createDirectory(input) {
        if (this.#running) await this.#running;
        const key = DIRECTORY_INTENT;
        const pending = this.#state.get(key);
        if (pending) {
            if (pending.kind !== 'create' || pending.backend !== input.backend || pending.key !== input.key) throw fault('DIRECTORY_OPERATION_PENDING', 'Another mirrored directory operation is unfinished');
            await this.#recoverDirectoryMove(); this.schedule(); return { ok: true, key: input.key };
        }
        const policies = readPolicyConfig(this.#workspace).policies.map(p => normalizePolicy(p, this.#workspace));
        const paths = new Map();
        for (const policy of policies.filter(p => p.enabled && p.kind === 'mirror')) for (const target of policy.targets) {
            if (target.backend !== input.backend || target.folder == null) continue;
            const rel = relativeTo(target.folder, input.key);
            if (rel == null || (rel && !policy.recursive)) continue;
            if (rel && !target.recursive) throw fault('AMBIGUOUS_BACKEND_CHANGE', 'A flat mirror cannot infer a virtual folder from a backend subdirectory');
            const parsed = parsePolicyPath(policy.path);
            const tree = parsed.tree === 'context' ? this.#workspace.getContextTree() : this.#workspace.getDirectoryTree();
            const virtualPath = parsed.path + (rel ? `/${rel}` : '');
            paths.set(`${tree.id}:${virtualPath}`, { treeId: tree.id, path: virtualPath });
        }
        if (!paths.size) return null;
        await this.#state.put(key, { ...input, kind: 'create', paths: [...paths.values()] });
        await this.#recoverDirectoryMove(); this.schedule();
        return { ok: true, key: input.key };
    }
    async #recoverDirectoryMove() {
        const key = DIRECTORY_INTENT;
        const intent = this.#state.get(key);
        if (!intent) return;
        if (intent.kind === 'create') {
            await this.#stored.ensureDirectory(intent.backend, intent.key);
            for (const item of intent.paths) await this.#workspace.getTree(item.treeId).insertPath(item.path);
            await this.#state.put(key, null);
            return;
        }
        const result = await this.#stored.renameDirectory(intent.backend, intent.from, intent.to,
            { operationId: intent.operationId, origin: `workspace-directory:${intent.operationId}` });
        if (!result.ok) throw fault('DIRECTORY_MOVE_BLOCKED', `Mirrored folder move failed: ${result.reason}`);
        await this.#stored.replicas.recordRelocation(intent.backend, intent.from, intent.to, { directory: true });
        for (const move of intent.moves) {
            const tree = this.#workspace.getTree(move.treeId);
            if (!tree.pathExists(move.from)) {
                if (!tree.pathExists(move.to)) throw fault('VIRTUAL_PATH_MISSING', 'Both virtual paths disappeared during a directory move');
                continue;
            }
            if (tree.type === 'directory') {
                const result = await tree.movePath(move.from, move.to, true);
                if (result?.error) throw new Error(result.error);
                continue;
            }
            // Context nodes share layer names. Renaming a layer would rename
            // unrelated branches too. Rebuild only the selected path, then
            // refile its documents, retaining shared labels elsewhere.
            const paths = [];
            const walk = async p => { paths.push(p); for (const name of await tree.listDirectories(p)) await walk(`${p}/${name}`); };
            await walk(move.from);
            for (const p of paths) await tree.insertPath(`${move.to}${p.slice(move.from.length)}`);
            // Every document filed at the old path or below it carries its layers.
            for (const id of await tree.memberIds(move.from)) {
                const placement = (await this.#workspace.listDocumentPlacements(id)).find(p => p.treeId === tree.id);
                const old = (placement?.paths || []).filter(p => relativeTo(move.from, p) != null);
                if (!old.length) continue;
                // Removing only the renamed segment avoids unlinking shared
                // context ancestors and labels in other placements.
                for (const p of old) await this.#workspace.link(id, { context: { tree: tree.id, path: `${move.to}${p.slice(move.from.length)}` }, emitEvent: false });
                await this.#workspace.unlink(id, { context: { tree: tree.id, path: move.from } }, { emitEvent: false });
            }
            const removed = await tree.removePath(move.from, true);
            if (removed?.error) throw new Error(removed.error);
        }
        await this.#state.put(key, null);
    }
    async #consumeChanges(policies) {
        const key = PHYSICAL_CURSOR;
        let cursor = this.#state.get(key)?.seq;
        if (cursor == null) {
            // No managed byte plans existed before this service started.
            cursor = this.#stored.head(); await this.#state.put(key, { seq: cursor });
        }
        for (;;) {
            const page = this.#stored.changes({ since: cursor, limit: 1000 });
            if (page.cursorTooOld) throw fault('OBSERVATION_GAP', 'Physical change history has a gap; automatic removal is paused');
            const consumed = new Set();
            for (let index = 0; index < page.changes.length; index++) {
                if (index % 32 === 0) await yieldToIO();
                if (this.#stopped) throw fault('STOPPED', 'Storage policy service is stopping');
                const change = page.changes[index];
                let effective = change;
                if (!consumed.has(change.seq) && change.op === 'rename') {
                    // A->B->C can occur before projection. Verify the final
                    // location instead of requiring the transient B to exist.
                    for (const later of page.changes.slice(index + 1)) {
                        if (later.backend !== change.backend) continue;
                        if (later.op === 'rename' && later.from === effective.key && later.id === change.id && later.origin === change.origin) {
                            effective = { ...effective, key: later.key }; consumed.add(later.seq);
                        } else if (later.key === effective.key) break;
                    }
                }
                if (!consumed.has(change.seq) && !/^(replica:|workspace-directory:)/.test(change.origin || '')) await this.#physicalChange(effective, policies);
                await this.#state.put(key, { seq: change.seq }); cursor = change.seq;
            }
            if (cursor >= page.head || !page.changes.length) break;
        }
    }
    async #physicalChange(observed, policies) {
        // Explicit API/FUSE renames and confidently paired filesystem renames
        // carry a source identity in Stored's durable change feed.
        if (!['rename', 'delete', 'put'].includes(observed.op)) return;
        // Maintenance took a damaged blob out of the content store: every
        // document that kept it there is planned again and gets the copy back
        // from another location.
        if (observed.op === 'delete' && observed.origin === 'maintenance:damaged') {
            for (const owner of this.#stored.replicas.ownersAt(observed.backend, observed.key, DOC_PREFIX)) {
                this.#dirtyDocs.add(ownerDoc(owner.owner));
                this.#audited.delete(owner.owner);
            }
            return;
        }
        const change = observed.op === 'delete' ? await this.#movedUnseen(observed) || observed : observed;
        for (const owner of this.#stored.replicas.ownersAt(change.backend, change.from || change.key, DOC_PREFIX)) for (const replica of owner.replicas) {
            if (!replica.mirror || replica.backend !== change.backend || replica.key !== (change.from || change.key)) continue;
            if (change.op === 'put' && change.id === replica.contentId) continue;
            const docId = ownerDoc(owner.owner);
            if (this.#workspace.isRemovalHeld?.(docId)) continue;
            // The owner of a replica that changed is planned by this pass,
            // against what the backend holds now.
            this.#dirtyDocs.add(docId);
            this.#audited.delete(owner.owner);
            if (change.op === 'put') {
                const doc = await this.#workspace.get(docId);
                const current = await this.#stored.stat(`${change.backend}:${change.key}`);
                if (!current) continue; // a later rename/delete observation owns the missing key
                // A document that has moved on from the version this copy was
                // written with is in conflict with it; its operation sets the
                // copy aside. Otherwise the index has yet to put the edit on it.
                if (!doc?.checksumArray?.includes(current.id.replace('sha256:', 'sha256/'))) {
                    if (doc && !doc.checksumArray?.includes(String(replica.contentId).replace('sha256:', 'sha256/'))) continue;
                    throw fault('CONTENT_PROJECTION_PENDING', `Content change at ${change.backend}:${change.key} has not been projected onto document ${docId}`);
                }
                // Indexing preserves the document ID and advances its byte
                // identity. Planning below stages that version, then updates
                // replicas conditionally against the last verified version.
                continue;
            }
            for (const binding of replica.bindings || []) {
                const policy = policies.find(p => p.id === binding.policy && p.enabled);
                if (!policy) continue;
                // A flat mapping cannot uniquely reconstruct a virtual move.
                if (!binding.recursive) throw fault('AMBIGUOUS_BACKEND_CHANGE', 'A flat target changed; resolve the virtual placement explicitly');
                const tree = this.#workspace.getTree(binding.treeId);
                const selector = p => tree.type === 'context' ? { context: { tree: tree.id, path: p } } : { context: null, directory: { tree: tree.id, path: p } };
                if (change.op === 'rename') {
                    const relative = relativeTo(binding.root, change.key);
                    if (relative == null) throw fault('BACKEND_LEFT_MIRROR', 'Backend move left its mirror root; explicit virtual destination is required');
                    const dirname = path.posix.dirname(relative);
                    const destination = `${binding.virtualRoot}${dirname === '.' ? '' : `/${dirname}`}`;
                    // Idempotent link-before-unlink: replay cannot orphan the doc.
                    await this.#workspace.link(docId, { ...selector(destination), emitEvent: false });
                    if (destination !== binding.virtualPath) await this.#workspace.unlink(docId, selector(binding.virtualPath), { emitEvent: false });
                    const doc = await this.#workspace.get(docId);
                    await this.#workspace.put({ id: docId, metadata: { ...doc.metadata, filename: path.posix.basename(change.key) } }, { context: null });
                }
                // A copy that is gone deletes nothing elsewhere. The backend's
                // removal policy decides whether the document stays filed, and
                // while it does, its plan writes the copy again.
            }
        }
        if (change.op === 'rename') await this.#stored.replicas.recordRelocation(change.backend, change.from, change.key);
    }
    // A managed copy that a scan found gone while its document holds the same
    // bytes at one other address of that backend was moved while nobody
    // watched (a disk changed elsewhere, a stopped workspace).
    async #movedUnseen(change) {
        for (const owner of this.#stored.replicas.ownersAt(change.backend, change.key, DOC_PREFIX)) {
            const replica = owner.replicas.find(r => r.mirror && r.backend === change.backend && r.key === change.key);
            if (!replica) continue;
            const doc = await this.#workspace.get(ownerDoc(owner.owner)).catch(() => null);
            if (!doc?.checksumArray?.includes(String(replica.contentId).replace('sha256:', 'sha256/'))) continue;
            const elsewhere = (await this.#workspace.documentByteEndpoints(doc)).filter(e => e.backend === change.backend && e.key !== change.key
                && !owner.replicas.some(r => endpointKey(r) === endpointKey(e))
                && (replica.bindings || []).every(b => !b.recursive || relativeTo(b.root, e.key) != null));
            if (elsewhere.length === 1 && (await this.#stored.stat(`${change.backend}:${elsewhere[0].key}`))?.id === replica.contentId) {
                return { ...change, op: 'rename', from: change.key, key: elsewhere[0].key };
            }
        }
        return null;
    }
}
