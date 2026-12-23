'use strict';

import BackfillJobs from './backfill-jobs.js';
import EventEmitter from 'eventemitter2';
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { createLogger } from '../../../../utils/log.js';
import { classifyDocument } from '../../db/classifier.js';
import { filedTreePaths } from '../../db/placements.js';
import { resolveRuleFiles, loadRuleFile, matchRule, ruleListensTo, executeRuleActions, resolveRuleMatch } from './rules.js';
import { runAsHandler } from '../../runtime/actor.js';
import { buildHookAgentPrompt } from './agent-prompt.js';
import { resolveHookFiles, statFile } from './files.js';
import HookRunLog, { buildReplayEnvelope, createRunTrace } from './run-log.js';
import PendingActionStore, { applyAmendments } from './pending-actions.js';
import { matchingAttachments } from './attachments.js';
import HookRunner from './sandbox/HookRunner.js';

const logger = createLogger('hook-service');

// Automation cascade ceiling: an event at this depth or beyond is never
// dispatched to hooks/rules, even ones that opted into cascading — the loop
// terminates by construction. Per-workspace override: config `hooks.maxDepth`;
// process-wide override: CANVAS_HOOKS_MAX_DEPTH.
const DEFAULT_MAX_DEPTH = Math.max(1, Number(process.env.CANVAS_HOOKS_MAX_DEPTH) || 2);

// What a hook script may call on its context, besides `paths.*`.
const HOOK_FUNCTIONS = ['insert', 'update', 'remove', 'deleteDocument', 'destroy', 'get', 'list', 'find', 'link', 'backendShape', 'agent', 'notify', 'propose', 'emit'];
// Workspace methods a hook script may call as `workspace.<name>()`. They read;
// a hook writes through the functions above, which mark what it writes as
// automation.
const WORKSPACE_READS = ['get', 'list', 'search', 'listTrees', 'listDocumentPlacements', 'getBackendShape', 'getBackendTreeRoot'];

// The JSON part of a hook's context.
function hookData(context) {
    const { workspace } = context;
    return {
        event: context.event,
        payload: context.payload,
        payloads: context.payloads,
        eventName: context.eventName,
        workspace: {
            id: workspace.id,
            name: workspace.name,
            homePath: workspace.homePath,
            hooksPath: workspace.hooksPath,
            scriptsPath: workspace.scriptsPath,
            tmpPath: workspace.tmpPath,
            backendsTree: workspace.constructor.BACKENDS_TREE_NAME ?? null,
        },
    };
}

// The functions of a hook's context, by the name the script calls them with.
function hookFunctions(context) {
    const { workspace } = context;
    const functions = {};
    for (const name of HOOK_FUNCTIONS) { functions[name] = context[name]; }
    for (const [name, fn] of Object.entries(context.paths)) { functions[`paths.${name}`] = fn; }
    for (const name of WORKSPACE_READS) { functions[`workspace.${name}`] = (...args) => workspace[name](...args); }
    return functions;
}

// Any origin other than 'user' means the write was produced by automation
// (hook/rule/agent/backfill/replay). Handlers ignore automated events unless
// they opt in (JS: `export const cascade = true`; rule: `"cascade": true`).
const isAutomatedOrigin = (origin) => Boolean(origin) && origin !== 'user';

/**
 * HookService
 *
 * Manages workspace hooks (both system and user-defined).
 * Listens to workspace events and dispatches them to registered hooks.
 */
class HookService extends EventEmitter {
    #workspace;
    #host;
    #recentDispatches = new Map();
    #hookFiles = new Map(); // hookPath -> { mtimeMs, debounce, cascade }
    #runner;
    #ruleFileCache = new Map(); // filePath -> { mtimeMs, rules }
    #debounce = new Map(); // key -> { timer, payloads }
    #runLog = null;
    #pending = null;
    #deciding = new Set();
    #bulkDecision = null;
    #paused = false;
    #inflight = new Set();
    #backfillJobs = null;

    /**
     * @param {Object} options
     * @param {Workspace} options.workspace - the workspace whose events drive hooks
     * @param {Object} [options.host] - hub capabilities: `{ agents, messaging }`,
     *   read at call time (the hub binds them after workspaces are created)
     */
    constructor({ workspace, host = {} } = {}) {
        super();
        if (!workspace) throw new Error('workspace is required');
        this.#workspace = workspace;
        this.#host = host;
        this.#runner = new HookRunner({ workspace, logger });

        const hookService = this;
        workspace.on('**', async function (payload = {}) {
            const eventName = this.event;
            if (!eventName || payload?.source === 'hook' || hookService.#paused) { return; }
            const run = hookService.dispatchEvent(eventName, payload)
                .catch(err => logger.debug(`Error dispatching workspace hook event ${eventName}: ${err.message}`))
                .finally(() => hookService.#inflight.delete(run));
            hookService.#inflight.add(run);
            await run;
        });
        this.#sweepStaleWorkDirs(workspace);
    }

    /**
     * Stop dispatching and wait (bounded) for running handlers, so none of them
     * touches the database after the workspace closes it.
     */
    async pause({ timeoutMs = 5_000 } = {}) {
        this.#paused = true;
        this.backfillJobs.stop();
        // A burst still waiting for its debounce window is dropped.
        for (const entry of this.#debounce.values()) { clearTimeout(entry.timer); }
        this.#debounce.clear();
        let timer;
        await Promise.race([this.idle(), new Promise(r => { timer = setTimeout(r, timeoutMs); })]);
        clearTimeout(timer);
        // Hook scripts live no longer than the workspace's runtime: a run that
        // outlasted the wait ends here, with every program it started.
        this.#runner.stop();
    }

    resume() { this.#paused = false; }

    /** Resolves once every handler that is running has ended. */
    async idle() {
        while (this.#inflight.size) { await Promise.allSettled([...this.#inflight]); }
    }

    // Detached scripts clean nothing up themselves — lazily drop var/tmp
    // work dirs older than 24h whenever a workspace is (re)tracked.
    #sweepStaleWorkDirs(workspace) {
        const tmpRoot = workspace.tmpPath;
        if (!tmpRoot) { return; }
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        (async () => {
            let handlers;
            try { handlers = await fs.promises.readdir(tmpRoot, { withFileTypes: true }); }
            catch { return; }
            for (const handler of handlers) {
                if (!handler.isDirectory()) { continue; }
                const handlerDir = path.join(tmpRoot, handler.name);
                let runs;
                try { runs = await fs.promises.readdir(handlerDir, { withFileTypes: true }); }
                catch { continue; }
                for (const run of runs) {
                    const runDir = path.join(handlerDir, run.name);
                    try {
                        const stat = await fs.promises.stat(runDir);
                        if (stat.mtimeMs < cutoff) {
                            await fs.promises.rm(runDir, { recursive: true, force: true });
                        }
                    } catch { /* raced or unreadable — skip */ }
                }
            }
        })().catch(() => {});
    }

    /**
     * Dispatch an event to all applicable hooks
     * @param {string} eventName
     * @param {Object} payload
     */
    async dispatchEvent(eventName, payload) {
        const workspace = this.#workspace;
        const workspaceId = workspace.id;
        if (payload?.source === 'hook') { return; }
        // putMany's singular emission (batch:true, ids only)
        // carries no document — hooks/rules get their per-document dispatch via
        // the .batch fan-out below. Skip it here to avoid a doc-less run PLUS a
        // fanned-out run of the same hooks.
        if ((eventName === 'document.inserted' || eventName === 'document.updated') && payload?.batch === true) { return; }
        if (this.#isDuplicateDispatch(eventName, payload, workspaceId)) { return; }


        // A backend rediscovery must not replay automation over a removal decision.
        if (Array.isArray(payload?.ids)) {
            payload = { ...payload, ids: payload.ids.filter(id => !workspace.isRemovalHeld?.(id)),
                ...(Array.isArray(payload.documents) ? { documents: payload.documents.filter(doc => !workspace.isRemovalHeld?.(doc.id)) } : {}) };
            if (!payload.ids.length) return;
        }
        const removalId = payload?.document?.id ?? payload?.id ?? payload?.documentId;
        if (removalId != null && workspace.isRemovalHeld?.(removalId)) return;

        // Directory selectors in event payloads carry the resolved tree ID
        // (selector normalization); the classifier's tree-qualified matching
        // ('backends:/github/x') needs the NAME — resolve once and stamp it.
        HookService.#stampDirectoryTreeName(workspace, payload);

        // Cascade ceiling: automation-caused events beyond maxDepth never reach
        // any handler — this is the hard loop terminator (the opt-in `cascade`
        // flag below only governs depth 1..maxDepth-1).
        const depth = Number.isInteger(payload?.depth) ? payload.depth : 0;
        const maxDepth = Number(workspace.config?.hooks?.maxDepth) || DEFAULT_MAX_DEPTH;
        if (depth >= maxDepth) {
            logger.warn(`Hook cascade depth ${depth} >= maxDepth ${maxDepth} — dropping ${eventName} (origin=${payload?.origin}, causedBy=${payload?.causedBy}) in workspace ${workspaceId}`);
            this.runLog?.append({
                trigger: 'event', event: eventName, eventId: payload?.eventId ?? null,
                origin: payload?.origin ?? 'user', depth, batch: payload?.batch === true,
                handlerType: 'dispatch', handler: '*',
                docIds: HookService.#payloadDocIds(payload),
                durationMs: 0, status: 'skipped', skipReason: `depth ${depth} >= maxDepth ${maxDepth}`,
            });
            return;
        }
        const automated = isAutomatedOrigin(payload?.origin);

        const handlers = this.#handlersFor(workspace, eventName);
        const promises = [];
        promises.push(this.#runWorkspaceHook(workspace, eventName, payload, automated, handlers));
        promises.push(this.#runWorkspaceRules(workspace, eventName, payload, automated, handlers));

        // Batch fan-out: batch events additionally re-dispatch as per-document
        // singular events (full document loaded, batch:true stamped), so plain
        // document.inserted hooks and declarative rules work unchanged for
        // batch-ingested documents (imap sync, browser-extension batch sync).
        const singularEvent = HookService.#BATCH_FANOUT[eventName];
        if (singularEvent && Array.isArray(payload?.ids) && payload.ids.length > 0) {
            promises.push(this.#fanOutBatch(workspace, singularEvent, payload, automated));
        }

        await Promise.allSettled(promises);
    }

    // Best-effort: leaves the payload untouched when the tree is unknown (the
    // qualifier then simply doesn't match) or already carries a treeName.
    static #stampDirectoryTreeName(workspace, payload) {
        const dir = payload?.directory;
        if (!dir || typeof dir !== 'object' || dir.treeName) { return; }
        const ref = dir.tree ?? dir.treeId;
        if (!ref) { return; }
        try {
            const tree = workspace.db?.getTree?.(ref);
            if (tree?.name) { dir.treeName = tree.name; }
        } catch { /* payload stays as-is */ }
    }

    static #BATCH_FANOUT = {
        'document.inserted.batch': 'document.inserted',
        'document.updated.batch': 'document.updated',
        'document.moved.batch': 'document.moved',
        // Bulk link/unlink. Without these a rule bound to document.linked
        // (the seeded photos-to-home rule, for one) fired when you filed ONE
        // document and silently never when you multi-selected — the batch
        // path had no first-class membership event to fan out at all.
        'document.linked.batch': 'document.linked',
        'document.unlinked.batch': 'document.unlinked',
    };

    static #payloadDocIds(payload = {}) {
        if (Array.isArray(payload.ids)) { return payload.ids; }
        const id = payload.id ?? payload.documentId ?? payload.document?.id;
        return id != null ? [id] : [];
    }

    // Run one specific handler (a rule by id or a JS hook file) against a
    // synthesized/replayed envelope, bypassing dispatchEvent (no dedup, no
    // cascade gating on the way IN — the caller controls the envelope; writes
    // the handler makes are still provenance-stamped and cascade-guarded on
    // the way OUT). Backing for the backfill and replay endpoints.
    //
    // @param {Object} target - { ruleId } | { hookFile } (path rel. hooks root)
    // @returns {{ status: 'ok'|'error'|'skipped', actions? }}
    async runTargeted(target, eventName, payload, { trigger = 'backfill' } = {}) {
        const workspace = this.#workspace;
        const runLog = this.runLog;

        if (target?.ruleId) {
            const rule = this.findRule(target.ruleId);
            if (!rule) { throw new Error(`Rule "${target.ruleId}" not found`); }

            const classification = classifyDocument(payload?.document, payload);
            if (!matchRule(rule, eventName, classification)) {
                runLog?.append({
                    ...this.#baseRecord(eventName, payload, trigger),
                    handlerType: 'rule', handler: rule.id || '?',
                    durationMs: 0, status: 'skipped', skipReason: 'matcher did not match',
                });
                return { status: 'skipped' };
            }

            // Approval gate applies on targeted runs too: backfilling an
            // approval rule fills the review queue instead of side-effecting.
            const { held, immediate } = HookService.#splitApproval(rule);
            if (held.length) {
                await this.#proposeFromRule(workspace, rule, eventName, payload, held, trigger);
            }
            if (!immediate.length) { return { status: 'held' }; }

            const context = this.#buildHookContext(workspace, eventName, payload, 'rule');
            const t0 = Date.now();
            const trace = createRunTrace(logger);
                const actions = await executeRuleActions({ ...rule, then: immediate }, context, trace.logger);
            const status = actions.some((a) => a.status === 'error') ? 'error' : 'ok';
            runLog?.append({
                ...this.#baseRecord(eventName, payload, trigger),
                handlerType: 'rule', handler: rule.id || '?',
                durationMs: Date.now() - t0, status, actions, trace: trace.lines,
                replayEnvelope: buildReplayEnvelope(eventName, payload),
            });
            return { status, actions };
        }

        if (target?.hookFile) {
            const hooksRoot = path.resolve(workspace.hooksPath || path.join(workspace.rootPath, 'hooks'));
            const hookPath = path.resolve(hooksRoot, String(target.hookFile));
            if (hookPath !== hooksRoot && !hookPath.startsWith(`${hooksRoot}${path.sep}`)) {
                throw new Error('Hook path escapes the hooks root');
            }
            const loaded = await this.#describeHook(hookPath);
            if (!loaded) { throw new Error(`Hook "${target.hookFile}" not found`); }

            const context = this.#buildHookContext(workspace, eventName, payload, 'hook', this.#hookName(workspace, hookPath));
            await this.#invokeHook(loaded, context, hookPath, { workspace, eventName, payload, trigger });
            // #invokeHook records ok/error itself; read nothing back — errors
            // are swallowed by design, the run log is the outcome surface.
            return { status: 'ok' };
        }

        throw new Error('runTargeted: target must be { ruleId } or { hookFile }');
    }

    // Locate one rule by id across rules.json + rules/*.json (enabled files).
    findRule(ruleId) {
        const workspace = this.#workspace;
        const hooksRoot = workspace.hooksPath || path.join(workspace.rootPath, 'hooks');
        for (const filePath of resolveRuleFiles(hooksRoot)) {
            for (const rule of loadRuleFile(filePath, this.#ruleFileCache, logger, workspace)) {
                if (rule.id === ruleId) { return rule; }
            }
        }
        return null;
    }

    // Run log and pending-action store live as JSONL in the workspace's
    // resolved var/hooks dir (`.workspace/var/hooks` in the `home` layout).
    // Public so the REST layer reads through the same instances (sharing the
    // run log's size cache used for rotation).
    get backfillJobs() {
        return this.#backfillJobs ??= new BackfillJobs(this.#workspace, (run) => {
            this.#inflight.add(run);
            void run.finally(() => this.#inflight.delete(run));
        });
    }

    get runLog() {
        if (!this.#workspace.varHooksPath) { return null; }
        return this.#runLog ??= new HookRunLog(this.#workspace.varHooksPath);
    }

    get pending() {
        if (!this.#workspace.varHooksPath) { return null; }
        return this.#pending ??= new PendingActionStore(this.#workspace.varHooksPath);
    }

    // '15m' / '24h' / 3600000 → ms (0 = no expiry).
    static #parseTtl(value) {
        if (value == null) { return 0; }
        if (Number.isFinite(Number(value))) { return Math.max(0, Number(value)); }
        const m = /^(\d+)(ms|s|m|h|d)$/.exec(String(value).trim());
        if (!m) { return 0; }
        return Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]];
    }

    // Split a matched rule's actions into approval-held and immediate.
    // `"approval": true` on the rule holds the whole `then` block as one
    // proposal; on an individual action it holds only that action.
    static #splitApproval(rule) {
        const then = Array.isArray(rule.then) ? rule.then : [];
        if (rule.approval === true) { return { held: then, immediate: [] }; }
        const held = then.filter((a) => a?.approval === true);
        return held.length
            ? { held, immediate: then.filter((a) => a?.approval !== true) }
            : { held: [], immediate: then };
    }

    /**
     * Queue actions for human review instead of executing them. Used by the
     * rule engine (`approval: true`) and exposed to JS hooks as ctx.propose().
     * The triggering payload's provenance is stored so approval executes with
     * the exact automation chain direct execution would have carried.
     * A proposal already waiting for the same handler, document and actions
     * is returned as it is, with no second record and no event.
     * @returns {Object|null} the pending record (null when the store is down)
     */
    async proposePending(spec = {}) {
        const workspace = this.#workspace;
        const store = this.pending;
        if (!store) { return null; }
        const payload = spec.payload || {};
        const ttlMs = HookService.#parseTtl(spec.ttl);
        const { record, existing } = await store.proposeOnce({
            handlerType: spec.handlerType || 'hook',
            handler: spec.handler || '?',
            event: spec.event || null,
            envelope: buildReplayEnvelope(spec.event, payload),
            when: spec.when || {},
            pathMatch: spec.pathMatch ?? null,
            provenance: {
                origin: payload?.origin ?? 'user',
                causedBy: payload?.causedBy ?? null,
                depth: Number.isInteger(payload?.depth) ? payload.depth : 0,
            },
            title: spec.title || spec.handler || 'Pending action',
            summary: spec.summary || null,
            actions: (Array.isArray(spec.actions) ? spec.actions : [spec.actions]).filter(Boolean),
            editable: Array.isArray(spec.editable) ? spec.editable : [],
            ...(ttlMs > 0 ? { expiresAt: new Date(Date.now() + ttlMs).toISOString() } : {}),
        });
        if (!record || existing) { return record; }

        this.runLog?.append({
            ...this.#baseRecord(spec.event, payload, spec.trigger || 'event'),
            handlerType: record.handlerType, handler: record.handler,
            durationMs: 0, status: 'held', actionId: record.actionId,
        });
        // Automated provenance so only cascade-opted hooks can react (e.g. a
        // notify-on-proposal hook); the websocket channel forwards regardless.
        workspace.emit('action.proposed', {
            workspaceId: workspace.id,
            actionId: record.actionId,
            title: record.title,
            handler: record.handler,
            handlerType: record.handlerType,
            origin: 'hook',
            causedBy: payload?.eventId ?? null,
            depth: (Number.isInteger(payload?.depth) ? payload.depth : 0) + 1,
        });
        return record;
    }

    // False when approving the action could only report that it had nothing to
    // do. Only a loaded document can tell, a stub passes.
    static #wouldAct(action, document) {
        if (action?.action !== 'extractAttachments' || !document?.data || !classifyDocument(document).isEmail()) { return true; }
        try { return matchingAttachments(document, action).length > 0; }
        catch { return true; }
    }

    async #proposeFromRule(workspace, rule, eventName, payload, held, trigger = 'event') {
        const doc = payload?.document || null;
        const heldActions = held.filter((action) => HookService.#wouldAct(action, doc));
        if (!heldActions.length) {
            this.runLog?.append({
                ...this.#baseRecord(eventName, payload, trigger),
                handlerType: 'rule', handler: rule.id || '?',
                durationMs: 0, status: 'skipped', skipReason: 'No matching attachments',
            });
            return null;
        }
        return this.proposePending({
            handlerType: 'rule',
            handler: rule.id || '?',
            event: eventName,
            payload,
            trigger,
            actions: heldActions,
            when: rule.when || {},
            pathMatch: resolveRuleMatch(rule, this.#buildHookContext(workspace, eventName, payload, 'rule', rule.id)),
            title: rule.description || rule.id || 'Rule action',
            summary: `${heldActions.map((a) => a?.action).filter(Boolean).join(', ')}${doc?.id ? ` · doc ${doc.id} (${doc.schema || '?'})` : ''}`,
            editable: rule.editable,
            ttl: rule.ttl,
        });
    }

    /**
     * Resolve one pending action.
     * approve — optionally apply amendments (restricted to the record's
     *   `editable` allowlist), rehydrate the document, execute the stored
     *   actions through the ordinary rule-action pipeline with the original
     *   provenance, run-log as trigger:'approval'. A failed execution leaves
     *   the record re-approvable (status 'failed').
     * decline — supersede as declined, nothing executes.
     * @returns {Object} the superseding record
     */
    async decidePending(actionId, { decision, amend = null, decidedBy = null } = {}) {
        const store = this.pending;
        if (!store) { throw new Error('Pending-action store unavailable'); }
        if (this.#bulkDecision?.state === 'running' || this.#deciding.has(actionId)) { throw new Error('Decision already in progress'); }
        this.#deciding.add(actionId);
        try {
            const record = await store.get(actionId);
            if (!record) { throw new Error(`Pending action ${actionId} not found`); }
            return await this.#decide(record, { decision, amend, decidedBy });
        } finally {
            this.#deciding.delete(actionId);
        }
    }

    async #decide(record, { decision, amend = null, decidedBy = null }) {
        const workspace = this.#workspace;
        const store = this.pending;
        const actionId = record.actionId;

        if (decision === 'decline') {
            if (record.status !== 'pending') { throw new Error(`Action ${actionId} is ${record.status}, not pending`); }
            const next = store.supersede(record, { status: 'declined', decidedAt: new Date().toISOString(), decidedBy });
            if (!next) { throw new Error(`The decision for ${actionId} could not be recorded`); }
            workspace.emit('action.declined', { workspaceId: workspace.id, actionId, origin: 'user', depth: 0 });
            return next;
        }
        if (decision !== 'approve') { throw new Error(`Unknown decision "${decision}"`); }
        if (record.status !== 'pending' && record.status !== 'failed') {
            throw new Error(`Action ${actionId} is ${record.status} — only pending or failed actions can be approved`);
        }

        if (record.handlerType === 'question') {
            const next = store.supersede(record, { status: 'approved', decidedAt: new Date().toISOString(), decidedBy });
            if (!next) { throw new Error(`The decision for ${actionId} could not be recorded`); }
            workspace.emit('action.approved', { workspaceId: workspace.id, actionId, origin: 'user', depth: 0 });
            return next;
        }
        const amended = amend ? applyAmendments(record, amend) : record;

        if (amended.actions.some(action => action.recursive === true) && !amended.pathMatch) {
            return store.supersede(amended, {
                status: 'failed', decidedAt: new Date().toISOString(), decidedBy,
                result: [{ action: '*', status: 'error', error: 'Missing original filing-path match. Decline this proposal and trigger the rule again.' }],
            });
        }

        const basePayload = { ...(amended.envelope?.payload || {}) };
        const docId = basePayload.document?.id ?? basePayload.id ?? null;
        if (docId != null) {
            let document = null;
            try { document = await workspace.get(docId); }
            catch (err) { logger.debug(`approve ${actionId}: get(${docId}) failed: ${err.message}`); }
            if (!document) {
                return store.supersede(amended, {
                    status: 'failed', decidedAt: new Date().toISOString(), decidedBy,
                    result: [{ action: '*', status: 'error', error: `document ${docId} no longer exists` }],
                });
            }
            basePayload.document = document;
        }

        const syntheticRule = { id: amended.handler, description: amended.title, when: amended.when, then: amended.actions };
        const context = this.#buildHookContext(
            workspace, amended.event, basePayload,
            amended.handlerType === 'rule' ? 'rule' : 'hook', amended.handler,
        );
        context.ruleMatch = amended.pathMatch;
        const t0 = Date.now();
        const trace = createRunTrace(logger);
        const actions = await executeRuleActions(syntheticRule, context, trace.logger);
        const status = actions.some((a) => a.status === 'error') ? 'failed' : 'approved';

        this.runLog?.append({
            ...this.#baseRecord(amended.event, basePayload, 'approval'),
            handlerType: amended.handlerType, handler: amended.handler, actionId,
            durationMs: Date.now() - t0,
            status: status === 'approved' ? 'ok' : 'error', actions, trace: trace.lines,
            replayEnvelope: buildReplayEnvelope(amended.event, basePayload),
        });

        const next = store.supersede(amended, {
            status, decidedAt: new Date().toISOString(), decidedBy, result: actions,
        });
        if (!next) { throw new Error(`Action ${actionId} ran, but its decision could not be recorded`); }
        workspace.emit(status === 'approved' ? 'action.approved' : 'action.failed', {
            workspaceId: workspace.id, actionId, origin: 'user', depth: 0,
        });
        return next;
    }

    /**
     * Run rule actions on one document now, because a user asked (the
     * document menu's "Download to workspace"). Logged in the Activity run
     * log like any rule run, with trigger 'manual'. Writes carry the user's
     * origin, so the workspace's rules act on what the actions create.
     * @param {number} docId
     * @param {Object[]} actions - rule `then` entries
     * @param {Object} [options]
     * @param {string} [options.handler='manual'] - run-log handler name
     * @param {string} [options.title] - run-log description
     * @param {Object} [options.fetchers] - fetcher drivers to replace, by kind: (url, ctx) => entry file path
     * @returns {Promise<Object[]>} one result per action: { action, status, error?, documentId? }
     */
    async runDocumentActions(docId, actions, { handler = 'manual', title = null, fetchers = null } = {}) {
        const workspace = this.#workspace;
        const document = await workspace.get(docId);
        if (!document) { throw Object.assign(new Error(`Document ${docId} not found`), { statusCode: 404 }); }
        const event = 'document.manual';
        const payload = { document, eventId: randomUUID(), origin: 'user', depth: 0 };
        const context = this.#buildHookContext(workspace, event, payload, 'user', handler);
        context.ruleMatch = null;
        if (fetchers) context.fetchers = fetchers;
        const t0 = Date.now();
        const trace = createRunTrace(logger);
        const results = await executeRuleActions({ id: handler, description: title, then: actions }, context, trace.logger);
        this.runLog?.append({
            ...this.#baseRecord(event, payload, 'manual'),
            handlerType: 'rule', handler,
            durationMs: Date.now() - t0,
            status: results.some((a) => a.status === 'error') ? 'error' : 'ok',
            actions: results, trace: trace.lines,
        });
        return results;
    }

    /** The bulk decision that is running or ran last, or null. */
    get bulkDecision() { return this.#bulkDecision; }

    /**
     * Decide every pending action at once, in the background. `approve` runs
     * them one after another like single approvals. `decline` discards them;
     * with `nothingToDo` it discards only the ones whose approval could not
     * act: the document is gone, or no action has anything to work on.
     * @returns {Object} the progress record, also on `bulkDecision`
     */
    startBulkDecision({ decision, handler = null, nothingToDo = false, decidedBy = null } = {}) {
        if (decision !== 'approve' && decision !== 'decline') { throw new Error(`Unknown decision "${decision}"`); }
        if (nothingToDo && decision !== 'decline') { throw new Error('Only a decline can be limited to actions with nothing to do'); }
        if (!this.pending) { throw new Error('Pending-action store unavailable'); }
        if (this.#deciding.size || this.#bulkDecision?.state === 'running') {
            throw Object.assign(new Error('A decision is already running'), { statusCode: 409 });
        }
        const progress = {
            decision, handler, nothingToDo, state: 'running', startedAt: new Date().toISOString(),
            total: 0, decided: 0, failed: 0, kept: 0,
        };
        this.#bulkDecision = progress;
        this.#runBulkDecision(progress, decidedBy).catch((err) => {
            logger.error(`Bulk ${decision} of pending actions failed: ${err.message}`);
            progress.error = err.message;
        }).finally(() => {
            progress.state = progress.error ? 'failed' : 'done';
            progress.finishedAt = new Date().toISOString();
            // Single approvals announce themselves; declines are announced once.
            if (decision === 'decline') {
                this.#workspace.emit('action.declined', { workspaceId: this.#workspace.id, origin: 'user', depth: 0 });
            }
        });
        return progress;
    }

    async #runBulkDecision(progress, decidedBy) {
        const store = this.pending;
        const records = await store.matching({ status: 'pending', ...(progress.handler ? { handler: progress.handler } : {}) });
        progress.total = records.length;
        for (const record of records) {
            if (progress.nothingToDo && await this.#couldAct(record)) { progress.kept++; continue; }
            if (progress.decision === 'decline') {
                if (store.supersede(record, { status: 'declined', decidedAt: new Date().toISOString(), decidedBy })) { progress.decided++; }
                else { progress.failed++; }
                // Yield so a long queue does not hold up requests.
                if ((progress.decided + progress.failed) % 200 === 0) { await new Promise((resolve) => setImmediate(resolve)); }
                continue;
            }
            try {
                const next = await this.#decide(record, { decision: 'approve', decidedBy });
                if (next.status === 'approved') { progress.decided++; } else { progress.failed++; }
            } catch (err) {
                logger.warn(`Bulk approve of ${record.actionId} failed: ${err.message}`);
                progress.failed++;
            }
        }
    }

    // Whether approving the record could do anything.
    async #couldAct(record) {
        const payload = record.envelope?.payload || {};
        const documentId = payload.document?.id ?? payload.id ?? null;
        if (documentId == null) { return true; }
        const document = await this.#workspace.get(documentId).catch(() => null);
        return Boolean(document) && record.actions.some((action) => HookService.#wouldAct(action, document));
    }

    // Shared record skeleton for one handler execution.
    #baseRecord(eventName, payload, trigger = 'event') {
        return {
            trigger,
            event: eventName,
            eventId: payload?.eventId ?? null,
            origin: payload?.origin ?? 'user',
            depth: Number.isInteger(payload?.depth) ? payload.depth : 0,
            batch: payload?.batch === true,
            docIds: HookService.#payloadDocIds(payload),
        };
    }

    // Load each batched document and run the workspace's singular hooks/rules
    // for it, sequentially — a 50-message imap batch must not spawn 50
    // concurrent hook chains (agents, scripts).
    async #fanOutBatch(workspace, eventName, batchPayload, automated = false) {
        // Inherit-by-default, subtract what is batch-shaped. An allow-list here
        // silently dropped every field the emitter added that this function had
        // not been taught about (that is how `reason` went missing for batch
        // writes) — and it cannot work at all for foreign schemas or
        // connector-specific event fields, which by definition nobody can
        // enumerate up front. Same shape as buildReplayEnvelope.
        const { ids, count, documents: _documents, ...inherited } = batchPayload;

        // The hook files and rules are read once for the batch, and no
        // document is loaded when nothing listens for the event.
        const handlers = this.#handlersFor(workspace, eventName);
        if (!handlers.listening) { return; }

        for (const id of ids) {
            if (workspace.isRemovalHeld?.(id)) continue;
            let document = null;
            try { document = await workspace.get(id); }
            catch (err) { logger.debug(`Batch fan-out: failed to load doc ${id}: ${err.message}`); }
            if (!document) { continue; }

            const payload = {
                ...inherited,
                // Per-document identity replaces the batch's collective fields.
                id,
                document,
                context: batchPayload.context ?? null,
                directory: batchPayload.directory ?? null,
                batch: true,
                batchCount: count ?? ids.length,
            };
            await Promise.allSettled([
                this.#runWorkspaceHook(workspace, eventName, payload, automated, handlers),
                this.#runWorkspaceRules(workspace, eventName, payload, automated, handlers),
            ]);
        }
    }

    // What the hooks folder holds for an event right now: the JS handlers,
    // the rule files with their rules, and whether any of them would run.
    #handlersFor(workspace, eventName) {
        const hooksRoot = workspace.hooksPath || path.join(workspace.rootPath, 'hooks');
        const hookFiles = resolveHookFiles(hooksRoot, eventName);
        const rulesByFile = resolveRuleFiles(hooksRoot).map((filePath) => [filePath, loadRuleFile(filePath, this.#ruleFileCache, logger, workspace)]);
        const listening = hookFiles.length > 0 || rulesByFile.some(([, rules]) => rules.some((rule) => ruleListensTo(rule, eventName)));
        return { hookFiles, rulesByFile, listening };
    }

    async #runWorkspaceHook(workspace, eventName, payload, automated, { hookFiles }) {
        if (hookFiles.length === 0) { return; }

        await Promise.allSettled(
            hookFiles.map((hookPath) => this.#dispatchHookFile(hookPath, workspace, eventName, payload, automated))
        );
    }

    // Declarative rules: rules.json + rules/*.json evaluated against the
    // event's classified document. Runs alongside JS hooks with no precedence;
    // every matching rule fires (no first-match-wins).
    /**
     * Give the rule matcher what the event payload happens not to carry.
     *
     * Two gaps, both of which otherwise make a rule match on one event and
     * silently never match on another for reasons the author cannot see:
     *   - membership-only events (`document.updated` from a re-link or a
     *     location change) carry no `document`, so `schema` / `mime` conditions
     *     can never be true;
     *   - events that carry no context/directory selector leave `path` with
     *     nothing to test, though the document IS filed somewhere.
     *
     * Both are looked up lazily — only when a loaded rule actually asks for
     * them — and any failure leaves the payload as-is: matching must not depend
     * on a best-effort read succeeding.
     */
    async #enrichPayloadForRules(workspace, payload, rules) {
        if (!payload) { return payload; }
        const documentId = payload.document?.id ?? payload.id ?? payload.documentId;
        if (documentId == null) { return payload; }

        const whens = rules.map((r) => r?.when).filter((w) => w && typeof w === 'object');
        const DOC_KEYS = ['schema', 'mime', 'attachment', 'from', 'to', 'subject', 'url'];
        // `reason:'membership'` is the emitter saying outright that no document
        // is coming; the absence check covers events that don't say.
        const needsDocument = !payload.document && whens.some((w) => (w.path !== undefined || w.pathExact !== undefined || w.eventPathExact !== undefined) || DOC_KEYS.some((k) => w[k] !== undefined));
        const hasPaths = (spec) => (Array.isArray(spec?.paths) ? spec.paths.length > 0 : Boolean(spec?.path));
        const needsPaths = whens.some((w) => (w.path !== undefined || w.pathExact !== undefined))
            && !hasPaths(payload.context) && !hasPaths(payload.directory) && !payload.treePaths
            && !payload.changed;

        if (!needsDocument && !needsPaths) { return payload; }

        let next = payload;
        if (needsDocument) {
            const document = await workspace.get(documentId).catch(() => null);
            if (document) { next = { ...next, document }; }
        }
        if (needsPaths) {
            try {
                // `treePaths` is the classifier's channel for where the
                // document is filed now; "apply to existing" feeds it the
                // same way.
                const treePaths = filedTreePaths(await workspace.listDocumentPlacements(documentId));
                if (Object.keys(treePaths).length) { next = { ...next, treePaths }; }
            } catch (err) {
                logger.debug(`Membership lookup for rule path matching failed: ${err.message}`);
            }
        }
        return next;
    }

    async #runWorkspaceRules(workspace, eventName, payload, automated, { rulesByFile }) {
        if (!rulesByFile.some(([, rules]) => rules.some((rule) => ruleListensTo(rule, eventName)))) { return; }
        // A `path` condition asks where the document IS FILED, which is a
        // property of the document — but only events that carry a context /
        // directory selector (insert, link) put paths on the payload. Without
        // this, the same rule matches on insert and silently never matches on,
        // say, a location change. Looked up lazily: one DB read, and only when
        // a loaded rule actually asks about paths.
        const enriched = await this.#enrichPayloadForRules(
            workspace,
            payload,
            rulesByFile.flatMap(([, rules]) => rules),
        );
        const classification = classifyDocument(enriched?.document, enriched);
        let context = null;

        const runLog = this.runLog;
        for (const [, rules] of rulesByFile) {
            for (const rule of rules) {
                if (!matchRule(rule, eventName, classification)) { continue; }
                // Cascade gate AFTER matching so the run log only records
                // skips for rules that would actually have fired.
                if (automated && rule.cascade !== true) {
                    logger.debug(`Rule ${rule.id || '?'} skipped: automated event (origin=${payload?.origin}) and rule has no cascade:true`);
                    runLog?.append({
                        ...this.#baseRecord(eventName, payload),
                        handlerType: 'rule', handler: rule.id || '?',
                        durationMs: 0, status: 'skipped',
                        skipReason: `automated origin '${payload?.origin}' and no cascade:true`,
                    });
                    continue;
                }
                logger.debug(`Rule ${rule.id || '?'} matched ${eventName} in workspace ${workspace.id}`);
                // Approval gate: held actions become a pending proposal
                // (reviewed in the UI) instead of executing; the rest run now.
                const { held, immediate } = HookService.#splitApproval(rule);
                if (held.length) {
                    // The matcher's document decides whether there is anything
                    // to review; the stored event stays the one that arrived.
                    const reviewed = enriched?.document ? { ...payload, document: enriched.document } : payload;
                    await this.#proposeFromRule(workspace, rule, eventName, reviewed, held);
                }
                if (!immediate.length) { continue; }
                // Built from the ENRICHED payload: an action reading
                // `payload.document` must see the same document the matcher
                // did, or a rule that matched on a membership-only event finds
                // no document and silently does nothing.
                context = context || this.#buildHookContext(workspace, eventName, enriched, 'rule');
                const t0 = Date.now();
                const trace = createRunTrace(logger);
                const actions = await executeRuleActions({ ...rule, then: immediate }, context, trace.logger);
                runLog?.append({
                    ...this.#baseRecord(eventName, payload),
                    handlerType: 'rule', handler: rule.id || '?',
                    durationMs: Date.now() - t0,
                    status: actions.some((a) => a.status === 'error') ? 'error' : 'ok',
                    actions,
                    trace: trace.lines,
                    replayEnvelope: buildReplayEnvelope(eventName, payload),
                });
            }
        }
    }

    // What a hook file exports besides its function: the `debounce` window and
    // the `cascade` opt-in. The file is loaded in the hook runner, never in
    // this process; the answer is kept until the file's mtime changes.
    async #describeHook(hookPath) {
        const stat = statFile(hookPath);
        if (!stat) { return null; }

        let cached = this.#hookFiles.get(hookPath);
        if (!cached || cached.mtimeMs !== stat.mtimeMs) {
            cached = { mtimeMs: stat.mtimeMs, ...await this.#runner.describe(hookPath, stat.mtimeMs) };
            this.#hookFiles.set(hookPath, cached);
        }
        return cached;
    }

    // Handler name as recorded/reported: path relative to the hooks root.
    #hookName(workspace, hookPath) {
        const hooksRoot = workspace.hooksPath || path.join(workspace.rootPath, 'hooks');
        return path.relative(hooksRoot, hookPath) || hookPath;
    }

    async #dispatchHookFile(hookPath, workspace, eventName, payload, automated = false) {
        let loaded;
        try {
            loaded = await this.#describeHook(hookPath);
        } catch (err) {
            logger.warn(`Error loading workspace hook ${hookPath}: ${err.message}`);
            this.runLog?.append({
                ...this.#baseRecord(eventName, payload),
                handlerType: 'hook', handler: this.#hookName(workspace, hookPath),
                durationMs: 0, status: 'error', error: `load failed: ${err.message}`,
            });
            return;
        }
        if (!loaded) { return; }

        if (automated && !loaded.cascade) {
            logger.debug(`Hook ${hookPath} skipped: automated event (origin=${payload?.origin}) and no \`export const cascade = true\``);
            this.runLog?.append({
                ...this.#baseRecord(eventName, payload),
                handlerType: 'hook', handler: this.#hookName(workspace, hookPath),
                durationMs: 0, status: 'skipped',
                skipReason: `automated origin '${payload?.origin}' and no cascade export`,
            });
            return;
        }

        if (loaded.debounce > 0) {
            this.#scheduleDebounced(hookPath, workspace, eventName, payload, loaded);
            return;
        }

        const context = this.#buildHookContext(workspace, eventName, payload, 'hook', this.#hookName(workspace, hookPath));
        await this.#invokeHook(loaded, context, hookPath, { workspace, eventName, payload });
    }

    // Coalesce a burst of events (e.g. N singleton inserts the app didn't batch)
    // into a single run carrying every payload in `context.payloads`, so an
    // agent()-driven categorizer fires once per burst, not once per document.
    #scheduleDebounced(hookPath, workspace, eventName, payload, loaded) {
        const key = `${workspace.id}::${eventName}::${hookPath}`;
        let entry = this.#debounce.get(key);
        if (!entry) { entry = { payloads: [] }; this.#debounce.set(key, entry); }
        entry.payloads.push(payload);

        if (entry.timer) { clearTimeout(entry.timer); }
        entry.timer = setTimeout(() => {
            this.#debounce.delete(key);
            const payloads = entry.payloads;
            const lastPayload = payloads[payloads.length - 1];
            const context = this.#buildHookContext(workspace, eventName, lastPayload, 'hook', this.#hookName(workspace, hookPath));
            context.payloads = payloads;
            context.event.payloads = payloads;
            const run = this.#invokeHook(loaded, context, hookPath, {
                workspace, eventName, payload: lastPayload, debouncedCount: payloads.length,
            }).finally(() => this.#inflight.delete(run));
            this.#inflight.add(run);
        }, loaded.debounce);
        if (entry.timer.unref) { entry.timer.unref(); }
    }

    // Run one hook file in the hook runner. The script gets the JSON part of
    // `context` and may call back the functions listed in HOOK_FUNCTIONS,
    // `paths.*` and the workspace reads in WORKSPACE_READS.
    async #invokeHook(loaded, context, hookPath, meta = null) {
        const t0 = Date.now();
        let error = null;
        // What the hook logs is recorded in the run's trace as well.
        const trace = createRunTrace(logger);
        try {
            const name = meta?.workspace ? this.#hookName(meta.workspace, hookPath) : hookPath;
            await runAsHandler(name, () => this.#runner.run(hookPath, loaded.mtimeMs, {
                data: hookData(context),
                functions: hookFunctions(context),
                logger: trace.logger,
            }));
        } catch (err) {
            error = err;
            logger.warn(`Error running workspace hook ${hookPath}: ${err.message}`);
        }
        if (meta?.workspace) {
            this.runLog?.append({
                ...this.#baseRecord(meta.eventName, meta.payload, meta.trigger || 'event'),
                handlerType: 'hook', handler: this.#hookName(meta.workspace, hookPath),
                ...(meta.debouncedCount ? { debouncedCount: meta.debouncedCount } : {}),
                durationMs: Date.now() - t0,
                status: error ? 'error' : 'ok',
                ...(error ? { error: error.message } : {}),
                trace: trace.lines,
                replayEnvelope: buildReplayEnvelope(meta.eventName, meta.payload),
            });
        }
    }

    #buildHookContext(workspace, eventName, payload, origin = 'hook', handlerName = null) {
        const event = {
            name: eventName,
            workspaceId: workspace.id,
            payload,
            timestamp: new Date().toISOString(),
        };

        // Every write made from this context is an automation step caused by
        // the triggering event: stamp origin + causedBy + depth+1 so the
        // resulting events are recognizable (and cascade-guarded) downstream.
        // An explicit `provenance` in the caller's options wins.
        const childProvenance = {
            origin,
            causedBy: payload?.eventId ?? null,
            depth: (Number.isInteger(payload?.depth) ? payload.depth : 0) + 1,
        };
        const withProvenance = (options = {}) => ({ provenance: childProvenance, ...options });

        // Tree paths by tree name; without a name, the primary directory tree.
        const treeNamed = (name) => {
            const tree = workspace.getTree(name);
            if (!tree) { throw new Error(`No tree named "${name}"`); }
            return tree;
        };
        const emit = async (name, nextPayload = {}) => {
            workspace.emit(name, {
                ...(nextPayload && typeof nextPayload === 'object' ? nextPayload : { value: nextPayload }),
                workspaceId: workspace.id,
                source: 'hook',
                ...childProvenance,
            });
        };
        const put = async (document, options = {}) => workspace.put(document, withProvenance(options));

        return {
            event,
            payload,
            payloads: [payload], // debounced runs replace this with the coalesced burst
            eventName,
            workspace,
            emit,
            insert: put,
            update: async (id, document, options = {}) => workspace.put({ ...document, id }, withProvenance(options)),
            // unlink takes (id, selector, options) — provenance rides in the
            // options arg (spread into db.unlink), not the selector.
            remove: async (id, options = {}) => workspace.unlink(id, options, { provenance: childProvenance }),
            deleteDocument: async (id) => workspace.delete(id, { provenance: childProvenance }),
            // Destroy = delete bytes on every deletable location (stored://
            // blob, workspace file, imap EXPUNGE; read-only locations degrade
            // to a reference drop), then purge the doc from the index.
            destroy: async (idOrDoc) => {
                const doc = typeof idOrDoc === 'object' && idOrDoc !== null ? idOrDoc : await workspace.get(idOrDoc);
                if (!doc?.id) { return null; }
                const res = await workspace.destroyDocument(doc);
                if (!res?.docDeleted) { await workspace.delete(doc.id, { provenance: childProvenance }).catch(() => {}); }
                return res;
            },
            get: async (id, options = { parse: true }) => workspace.get(id, options),
            // Folder skeleton of a storage backend ({ ok, dirs, files }) — the
            // building block for mirroring a mount's structure into the tree.
            backendShape: async (backendName) => workspace.getBackendShape(backendName),
            list: async (spec = {}) => workspace.list(spec),
            find: async (spec = {}) => workspace.search(spec),
            // Hook-fired agent prompts get a standard envelope (event, doc
            // summary, reply expectations) so small agents know what hit them.
            // Opt out with agent(slug, prompt, { raw: true }).
            agent: (slugOrId, prompt, options = {}) => {
                const { raw, ...rest } = options;
                const finalPrompt = raw ? prompt : buildHookAgentPrompt({
                    workspaceName: workspace.name || workspace.id,
                    eventName,
                    payload,
                    prompt,
                });
                return this.#buildAgentHelper(workspace)(slugOrId, finalPrompt, rest);
            },
            notify: this.#buildNotifyHelper(workspace),
            // Queue action(s) for human review instead of executing them —
            // the agent-drafted-reply flow. `actions` is one rule-action
            // object or an array of them; options: { title, summary,
            // editable: ['actions.0.draft.body'], ttl }.
            propose: async (actions, options = {}) => this.proposePending({
                handlerType: origin === 'rule' ? 'rule' : 'hook',
                handler: options.handler || handlerName || eventName,
                event: eventName,
                payload,
                actions,
                title: options.title,
                summary: options.summary,
                editable: options.editable,
                ttl: options.ttl,
            }),
            // classify() → the event's document; classify(otherPayload) for a
            // debounced burst element; classify(rawDoc) for a fetched document.
            classify: (target = payload) => {
                if (target?.document) { return classifyDocument(target.document, target); }
                if (target?.schema) { return classifyDocument(target, null); }
                return classifyDocument(null, target);
            },
            // link(id, '/a') or link(id, ['/a', '/b']) files under context
            // paths; link(id, { directory: '/Photos' }) under a folder.
            link: async (documentId, targets = []) => {
                for (const target of (Array.isArray(targets) ? targets : [targets]).filter(Boolean)) {
                    const selector = typeof target === 'string' ? { context: target } : target;
                    await workspace.link(documentId, { ...selector, emitEvent: true, provenance: childProvenance });
                }
            },
            paths: {
                list: async (tree) => [...treeNamed(tree).paths],
                exists: async (treePath, tree) => Boolean(treeNamed(tree).pathExists(treePath)),
                insert: async (treePath, tree) => treeNamed(tree).insertPath(treePath),
                remove: async (treePath, { tree, recursive = false } = {}) => treeNamed(tree).removePath(treePath, recursive),
            },
        };
    }

    // Pure-function agent call: start the agent if needed, prompt it, return text.
    // Returns null (and logs) instead of throwing so a hook keeps running.
    // `throwOnError: true` (declarative rules) surfaces the failure instead —
    // a rule whose agent is missing or stopped must show up as an error in
    // the run log, not as "ok" with nothing happening.
    #buildAgentHelper(workspace) {
        return async (slugOrId, prompt, options = {}) => {
            const { throwOnError = false, ...rest } = options || {};
            if (!this.#host.agents) {
                logger.debug('Hook agent() called but no agents service is wired');
                if (throwOnError) { throw new Error('no agents service is configured on this server'); }
                return null;
            }
            try {
                return await this.#host.agents.prompt(workspace.owner, slugOrId, prompt, rest);
            } catch (err) {
                logger.debug(`Hook agent(${slugOrId}) failed: ${err.message}`);
                if (throwOnError) { throw new Error(`agent "${slugOrId}": ${err.message}`, { cause: err }); }
                return null;
            }
        };
    }

    /** Message the workspace owner (same channels as a hook's `notify`). Never throws. */
    notifyOwner(message, options = {}) {
        return this.#buildNotifyHelper(this.#workspace)(message, options);
    }

    // Deliver a message to the workspace owner over a bound channel
    // (Slack/WhatsApp/console). Returns null instead of throwing so a hook
    // keeps running when no channel is configured.
    #buildNotifyHelper(workspace) {
        return async (message, options = {}) => {
            const { throwOnError = false, ...rest } = options || {};
            if (!this.#host.messaging) {
                logger.debug('Hook notify() called but no messaging service is wired');
                if (throwOnError) { throw new Error('no messaging service is configured on this server'); }
                return null;
            }
            try {
                return await this.#host.messaging.notify(workspace.owner, message, rest);
            } catch (err) {
                logger.debug(`Hook notify() failed: ${err.message}`);
                if (throwOnError) { throw new Error(`notify: ${err.message}`, { cause: err }); }
                return null;
            }
        };
    }

    #isDuplicateDispatch(eventName, payload = {}, workspaceId) {
        const key = this.#buildDispatchKey(eventName, payload, workspaceId);
        if (!key) { return false; }
        const now = Date.now();
        for (const [entryKey, timestamp] of this.#recentDispatches) {
            if (now - timestamp > 1000) {
                this.#recentDispatches.delete(entryKey);
            }
        }
        if (this.#recentDispatches.has(key)) {
            logger.debug(`Skipping duplicate hook event ${eventName} for workspace ${workspaceId}`);
            return true;
        }
        this.#recentDispatches.set(key, now);
        return false;
    }

    #buildDispatchKey(eventName, payload = {}, workspaceId) {
        // eventId is unique per emit — the precise dedup key. Payloads without
        // one (non-envelope emitters) fall back to an id-based key.
        if (payload.eventId) { return `${workspaceId}:${eventName}:${payload.eventId}`; }
        const ids = payload.ids || payload.documentIds || payload.id || payload.documentId || payload.document?.id || '';
        const normalizedIds = Array.isArray(ids) ? ids.join(',') : String(ids || '');
        if (!normalizedIds) { return null; }
        return `${workspaceId}:${eventName}:${normalizedIds}:${payload.source || ''}`;
    }
}

export default HookService;
