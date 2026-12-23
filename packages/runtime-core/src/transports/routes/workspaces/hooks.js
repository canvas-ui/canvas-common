import { isRuleFile, transformRuleFile, mapRulePaths, rulePathMapper, landingSelectors } from '../../../runtimes/workspace/services/hooks/rule-paths.js';
'use strict';

import { reviewDraft } from '../../../runtimes/workspace/services/hooks/review.js';
import { runBackfillBatch, BackfillRequestError, BACKFILL_MAX_LIMIT, BACKFILL_JOB_LIMIT } from '../../../runtimes/workspace/services/hooks/backfill.js';

import path from 'path';
import crypto from 'crypto';
import { promises as fs } from 'fs';
import ResponseObject from '../../ResponseObject.js';
import * as arg from '../../mcp/args.js';
import { requireWorkspaceRead, requireWorkspaceWrite, requireWorkspaceAdmin } from '../../middleware/workspace-acl.js';
import { requireAutomation, rejectAgentDecisions, automationDenial, agentAutomationLevel } from '../../middleware/automation-acl.js';
import { AGENT_ACCESS_LEVELS, reviewAgentRuleFile, rulesBlockingAgentDelete } from '../../../runtimes/workspace/security/automation-access.js';
import { HOOK_EVENTS, HOOK_ACTIONS, CLASSIFIER_SURFACE, HOOK_CONTEXT_API, generateHookSkeleton } from '../../../runtimes/workspace/services/hooks/meta.js';
import { resolveRuleFiles, loadRuleFile, explainRule } from '../../../runtimes/workspace/services/hooks/rules.js';
import { resolveHookFiles } from '../../../runtimes/workspace/services/hooks/files.js';
import { classifyDocument } from '../../../runtimes/workspace/db/classifier.js';
import { filedTreePaths } from '../../../runtimes/workspace/db/placements.js';
import { describeDocument } from '../../../runtimes/workspace/services/transactions/index.js';

function sendBackfillError(request, reply, error) {
  const response = new ResponseObject();
  if (error instanceof BackfillRequestError) {
    if (error.statusCode === 404) response.notFound(error.message);
    else response.badRequest(error.message);
  } else {
    request.log.error(error);
    response.serverError(`Backfill failed: ${error.message}`);
  }
  return reply.code(response.statusCode).send(response.getResponse());
}

function normalizePathSegments(inputPath = '') {
  return String(inputPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean);
}

function validateHookPath(inputPath) {
  const segments = normalizePathSegments(inputPath);
  if (!segments.length) {
    return { error: 'Hook path is required' };
  }

  if (segments.includes('..')) {
    return { error: 'Invalid hook path' };
  }

  const normalized = segments.join('/');

  // Declarative rules: `rules.json` plus one level of `rules/{name}.json`.
  // An `example-`/`disabled-`/`_` prefix (inactive file) is allowed for toggling.
  if (normalized.endsWith('.json')) {
    const isRulesFile = /^(?:example-|disabled-|_)?rules\.json$/.test(normalized)
      || (normalized.startsWith('rules/') && segments.length === 2);
    if (!isRulesFile) {
      return { error: 'JSON files must be rules.json or rules/{name}.json' };
    }
    return { path: normalized };
  }

  if (!normalized.endsWith('.js')) {
    return { error: 'Only .js hook files and rules .json files are allowed' };
  }

  // Allowed shapes: `{event}.js` (single handler), `{event}/{name}.js`
  // (one of several handlers for an event), or shared modules under `lib/`.
  const isLibFile = normalized.startsWith('lib/');
  if (!isLibFile && segments.length > 2) {
    return { error: 'Hooks must be {event}.js, {event}/{name}.js, or files under lib/' };
  }

  return { path: normalized };
}

async function fileExists(filePath) {
  try {
    await fs.stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function statEntry(basePath, relativePath) {
  const stat = await fs.stat(path.join(basePath, relativePath));
  return { path: relativePath, size: stat.size, modifiedAt: stat.mtime.toISOString() };
}

// Lists root `{event}.js` files plus one level of subdirectory handlers
// (`{event}/*.js` and `lib/*.js`). Handlers for an event are grouped under its
// directory; clients render them grouped by event name. Declarative rule files
// (`rules.json`, `rules/*.json`) are included alongside.
async function listHookFiles(basePath) {
  const dirents = await fs.readdir(basePath, { withFileTypes: true });
  const entries = [];
  const isListable = (name, dirName = null) => name.endsWith('.js')
    || (dirName === null && /^(?:example-|disabled-|_)?rules\.json$/.test(name))
    || (dirName === 'rules' && name.endsWith('.json'));

  for (const dirent of dirents) {
    if (dirent.isFile() && isListable(dirent.name)) {
      entries.push(await statEntry(basePath, dirent.name));
      continue;
    }
    if (!dirent.isDirectory()) { continue; }

    const subDirents = await fs.readdir(path.join(basePath, dirent.name), { withFileTypes: true });
    for (const sub of subDirents) {
      if (sub.isFile() && isListable(sub.name, dirent.name)) {
        entries.push(await statEntry(basePath, `${dirent.name}/${sub.name}`));
      }
    }
  }

  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

async function commitHooks(fastify, request, message) {
  try {
    await request.workspace.dotfiles.commitHooks(message);
  } catch (error) {
    request.log.debug(`Hook git commit skipped: ${error.message}`);
  }
}

export default async function workspaceHooksRoutes(fastify) {
  fastify.get('/', {
    onRequest: [fastify.authenticate, requireWorkspaceRead(), requireAutomation('read')],
    config: { mcp: {
      name: 'hook_list',
      description: 'List the automation files of a workspace: rule files (rules.json and rules/*.json, declarative rules) and hook scripts. Read one with hook_get; see what ran with hook_run_list.',
      args: { ...arg.workspace },
    } },
  }, async (request, reply) => {
    try {
      await fs.mkdir(request.workspace.hooksPath, { recursive: true });
      // Lazily sync seed examples shipped after the repo was initialized.
      await request.workspace.dotfiles.backfillSeed()
        .catch((error) => request.log.debug(`Seed backfill skipped: ${error.message}`));
      const files = await listHookFiles(request.workspace.hooksPath);
      const response = new ResponseObject().found(files, 'Workspace hooks retrieved successfully', 200, files.length);
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) {
      request.log.error(error);
      const response = new ResponseObject().serverError('Failed to list workspace hooks');
      return reply.code(response.statusCode).send(response.getResponse());
    }
  });

  // Hook authoring metadata for clients (event catalog, actions, classifier
  // surface) — the create-hook wizard is a thin client of this + /generate.
  fastify.get('/meta', {
    onRequest: [fastify.authenticate, requireWorkspaceRead(), requireAutomation('read')],
  }, async (request, reply) => {
    // Schemas actually present in THIS workspace (schema feature bitmaps),
    // with live document counts — so pickers offer what the DB really holds
    // instead of a hand-maintained list.
    const schemas = await request.workspace.listBitmaps('data/schema/')
      .then((bitmaps) => bitmaps
        .filter((b) => b.size > 0)
        .map((b) => ({ id: b.key, name: b.key.replace(/^data\/schema\//, ''), count: b.size }))
        .sort((a, b) => b.count - a.count))
      .catch(() => []);
    const response = new ResponseObject().found({
      events: HOOK_EVENTS,
      actions: HOOK_ACTIONS.map(({ id, label, description }) => ({ id, label, description })),
      classifier: CLASSIFIER_SURFACE,
      contextApi: HOOK_CONTEXT_API,
      schemas,
    }, 'Workspace hook metadata retrieved successfully');
    return reply.code(response.statusCode).send(response.getResponse());
  });

  // Generate an editable hook skeleton from event + actions and write it into
  // git/hooks (Create > select event > select actions > edit skeleton).
  fastify.post('/generate', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite(), requireAutomation('write')],
    schema: {
      body: {
        type: 'object',
        required: ['event'],
        properties: {
          event: { type: 'string' },
          name: { type: 'string' },
          actions: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const { event, name, actions } = request.body || {};
      let skeleton;
      try {
        skeleton = generateHookSkeleton({ event, name, actions });
      } catch (error) {
        const response = new ResponseObject().badRequest(error.message);
        return reply.code(response.statusCode).send(response.getResponse());
      }

      const filePath = path.join(request.workspace.hooksPath, skeleton.path);
      if (await fileExists(filePath)) {
        const response = new ResponseObject().conflict(`Hook ${skeleton.path} already exists`);
        return reply.code(response.statusCode).send(response.getResponse());
      }

      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, skeleton.content, 'utf-8');
      await commitHooks(fastify, request, `Create hook ${skeleton.path}`);

      const response = new ResponseObject().created(
        { path: skeleton.path, content: skeleton.content },
        'Workspace hook created successfully',
      );
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) {
      request.log.error(error);
      const response = new ResponseObject().serverError('Failed to generate workspace hook');
      return reply.code(response.statusCode).send(response.getResponse());
    }
  });

  // Run log: per-execution records (hook files + rules) from
  // {WORKSPACE_ROOT}/var/hooks/runs.jsonl, newest first.
  fastify.get('/runs', {
    onRequest: [fastify.authenticate, requireWorkspaceRead(), requireAutomation('read')],
    config: { mcp: {
      name: 'hook_run_list',
      description: 'List automation runs (rules and hook scripts), newest first: handler, event, documents (id, schema and title), status, error and per-action results. Filter by rule (handler), by the document it ran on (documentId) or to failures. hook_run_get returns one run with its execution trace; hook_explain says why a rule did or did not match a document.',
      args: { ...arg.workspace },
    } },
    schema: {
      querystring: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 500, description: 'At most this many runs (default 50).' },
          handler: { type: 'string', description: 'Rule id or hook file path; a part of one matches too.' },
          event: { type: 'string', description: 'Event name, e.g. document.inserted.' },
          eventId: { type: 'string', description: 'Runs started by this event: the causedBy of a transaction log entry.' },
          documentId: { type: 'integer', minimum: 1, description: 'Runs that handled this document.' },
          failed: { type: 'boolean', description: 'Only runs that failed.' },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const runLog = request.workspace.hooks.runLog;
      if (!runLog) {
        const response = new ResponseObject().serverError('Hook service unavailable');
        return reply.code(response.statusCode).send(response.getResponse());
      }
      const { limit, handler, event, eventId, documentId, failed } = request.query || {};
      const records = await runLog.query({ limit, handler, event, eventId, documentId, failed });
      // A run record keeps document ids. The list names the documents as they
      // are now; one that is gone keeps its id alone.
      const described = new Map();
      await Promise.all([...new Set(records.flatMap((run) => run.docIds || []))].map(async (id) => {
        try { described.set(id, describeDocument(await request.workspace.get(id))); } catch { /* deleted since */ }
      }));
      const runs = records
        // The list is a table; the trace is per-run detail (GET /runs/:runId).
        .map(({ trace, ...rest }) => ({
          ...rest,
          documents: (rest.docIds || []).map((id) => ({ id, schema: described.get(id)?.schema, title: described.get(id)?.title })),
          ...(Array.isArray(trace) ? { traceLines: trace.length } : {}),
        }));
      const response = new ResponseObject().found(runs, 'Workspace hook runs retrieved successfully', 200, runs.length);
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) {
      request.log.error(error);
      const response = new ResponseObject().serverError('Failed to list workspace hook runs');
      return reply.code(response.statusCode).send(response.getResponse());
    }
  });

  // One run in full: the record plus its execution trace (what the agent was
  // asked and answered, where a store/download landed, why an action skipped).
  fastify.get('/runs/:runId', {
    onRequest: [fastify.authenticate, requireWorkspaceRead(), requireAutomation('read')],
    config: { mcp: {
      name: 'hook_run_get',
      description: 'Get one automation run with its execution trace: what each action did, where a store or download landed, why an action was skipped, and the error of a failed run.',
      args: { ...arg.workspace, ':runId': { description: 'runId from hook_run_list.' } },
    } },
    schema: { params: { type: 'object', required: ['runId'], properties: { runId: { type: 'string' } } } },
  }, async (request, reply) => {
    try {
      const runLog = request.workspace.hooks.runLog;
      if (!runLog) {
        const response = new ResponseObject().serverError('Hook service unavailable');
        return reply.code(response.statusCode).send(response.getResponse());
      }
      const run = await runLog.get(request.params.runId);
      if (!run) {
        const response = new ResponseObject().notFound(`Run ${request.params.runId} not found`);
        return reply.code(response.statusCode).send(response.getResponse());
      }
      const response = new ResponseObject().found(run, 'Workspace hook run retrieved successfully');
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) {
      request.log.error(error);
      const response = new ResponseObject().serverError('Failed to read workspace hook run');
      return reply.code(response.statusCode).send(response.getResponse());
    }
  });

  // Pending actions: approval-gated automation waiting for review. List,
  // detail, and decisions (approve — optionally amended — or decline).
  fastify.get('/pending', {
    onRequest: [fastify.authenticate, requireWorkspaceRead(), requireAutomation('read')],
    schema: {
      querystring: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['pending', 'approved', 'declined', 'failed', 'expired'] },
          handler: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 500 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const store = request.workspace.hooks.pending;
      if (!store) {
        const response = new ResponseObject().serverError('Hook service unavailable');
        return reply.code(response.statusCode).send(response.getResponse());
      }
      const { status, handler, limit } = request.query || {};
      const { actions: storedActions, total } = await store.page({ status, handler, limit });
      const transform = rulePathMapper(request.workspace, 'decode');
      const actions = storedActions.map(record => ({ ...record, actions: mapRulePaths({ then: record.actions }, transform).then }));
      const response = new ResponseObject().found(actions, 'Pending actions retrieved successfully', 200, actions.length, total);
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) {
      request.log.error(error);
      const response = new ResponseObject().serverError('Failed to list pending actions');
      return reply.code(response.statusCode).send(response.getResponse());
    }
  });

  fastify.post('/pending/questions', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite(), requireAutomation('propose')],
    config: { mcp: {
      name: 'approval_request',
      description: 'Ask a user for a yes/no decision. Display the returned actionId in an A2UI Approval component and check approval_get for the answer. The decision records consent to the displayed question only and executes nothing.',
      args: arg.workspace,
    } },
    schema: { body: {
      type: 'object', additionalProperties: false, required: ['title'],
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' },
        summary: { type: 'string', maxLength: 2000 },
        ttlMinutes: { type: 'integer', minimum: 1, maximum: 10080, default: 1440 },
      },
    } },
  }, async (request, reply) => {
    const { title, summary, ttlMinutes } = request.body;
    const record = await request.workspace.hooks.proposePending({
      handlerType: 'question', handler: 'approval_request', title, summary,
      ttl: ttlMinutes * 60000, actions: [],
    });
    const response = record ? new ResponseObject().success(record, 'Decision requested')
      : new ResponseObject().serverError('Could not save the question');
    return reply.code(response.statusCode).send(response.getResponse());
  });

  fastify.get('/pending/:actionId', {
    config: { mcp: {
      name: 'approval_get',
      description: 'Read one pending action or question and its current status. Only a user can approve or decline.',
      args: { ...arg.workspace, ':actionId': { description: 'actionId from approval_request or a pending action.' } },
    } },
    onRequest: [fastify.authenticate, requireWorkspaceRead(), requireAutomation('read')],
  }, async (request, reply) => {
    try {
      const store = request.workspace.hooks.pending;
      const stored = await store?.get(request.params.actionId);
      const record = stored ? { ...stored, actions: mapRulePaths({ then: stored.actions }, rulePathMapper(request.workspace, 'decode')).then } : null;
      if (!record) {
        const response = new ResponseObject().notFound(`Pending action ${request.params.actionId} not found`);
        return reply.code(response.statusCode).send(response.getResponse());
      }
      const response = new ResponseObject().found(record, 'Pending action retrieved successfully');
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) {
      request.log.error(error);
      const response = new ResponseObject().serverError('Failed to get pending action');
      return reply.code(response.statusCode).send(response.getResponse());
    }
  });

  // Bulk decisions. `approve` entries are actionId strings or
  // { actionId, amend: { '<editable json-path>': value } }; `decline` entries
  // are actionId strings. Per-entry outcomes — one bad id never blocks the
  // rest of a bulk approve.
  fastify.post('/pending/decisions', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite(), rejectAgentDecisions],
    schema: {
      body: {
        type: 'object',
        properties: {
          approve: {
            type: 'array',
            items: {
              anyOf: [
                { type: 'string' },
                {
                  type: 'object',
                  required: ['actionId'],
                  properties: { actionId: { type: 'string' }, amend: { type: 'object' } },
                },
              ],
            },
          },
          decline: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const hookService = request.workspace.hooks;

      const { approve = [], decline = [] } = request.body || {};
      const decidedBy = request.user?.id ?? null;
      const results = [];

      for (const entry of approve) {
        const actionId = typeof entry === 'string' ? entry : entry.actionId;
        const amend = typeof entry === 'object' && entry.amend ? entry.amend : null;
        try {
          const record = await hookService.decidePending(actionId, { decision: 'approve', amend, decidedBy });
          results.push({ actionId, status: record?.status ?? 'approved', result: record?.result ?? null });
        } catch (error) {
          results.push({ actionId, status: 'error', error: error.message });
        }
      }
      for (const actionId of decline) {
        try {
          const record = await hookService.decidePending(actionId, { decision: 'decline', decidedBy });
          results.push({ actionId, status: record?.status ?? 'declined' });
        } catch (error) {
          results.push({ actionId, status: 'error', error: error.message });
        }
      }

      const failed = results.filter((r) => r.status === 'error' || r.status === 'failed').length;
      const response = new ResponseObject().success(
        { decided: results.length, failed, results },
        failed ? 'Decisions applied with errors' : 'Decisions applied',
      );
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) {
      request.log.error(error);
      const response = new ResponseObject().serverError(`Failed to apply decisions: ${error.message}`);
      return reply.code(response.statusCode).send(response.getResponse());
    }
  });

  // One decision for every pending action. It runs in the background: the
  // answer is its progress record, which GET returns until the next one starts.
  fastify.post('/pending/decisions/all', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite(), rejectAgentDecisions],
    schema: {
      body: {
        type: 'object',
        required: ['decision'],
        properties: {
          decision: { type: 'string', enum: ['approve', 'decline'] },
          handler: { type: 'string' },
          nothingToDo: { type: 'boolean' },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const progress = request.workspace.hooks.startBulkDecision({ ...request.body, decidedBy: request.user?.id ?? null });
      const response = new ResponseObject().success(progress, 'Bulk decision started', 202);
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) {
      const response = error.statusCode === 409
        ? new ResponseObject().conflict(error.message)
        : new ResponseObject().badRequest(error.message);
      return reply.code(response.statusCode).send(response.getResponse());
    }
  });

  fastify.get('/pending/decisions/all', {
    onRequest: [fastify.authenticate, requireWorkspaceRead(), requireAutomation('read')],
  }, async (request, reply) => {
    const response = new ResponseObject().found(request.workspace.hooks.bulkDecision, 'Bulk decision progress');
    return reply.code(response.statusCode).send(response.getResponse());
  });

  // Explain: which rules and JS hooks would fire for a document + event, with
  // a matcher-by-matcher breakdown ("why didn't my rule run"). Path matchers
  // evaluate against `paths` from the body when given (simulating a landing);
  // otherwise against the document's live tree placements.
  fastify.post('/explain', {
    onRequest: [fastify.authenticate, requireWorkspaceRead(), requireAutomation('read')],
    config: { mcp: {
      name: 'hook_explain',
      description: 'Show which rules and hooks would fire for a document and why each one matches or not, without running anything. Use it when a rule did not act on a document. For a batch use hook_backfill_preview.',
      args: { ...arg.workspace },
    } },
    schema: {
      body: {
        type: 'object',
        required: ['documentId'],
        properties: {
          documentId: { type: 'integer', description: 'Numeric document id.' },
          event: { type: 'string', default: 'document.inserted', description: 'Event to evaluate against (default document.inserted).' },
          paths: { type: 'array', items: { type: 'string' }, description: 'Simulate the document landing at these tree paths instead of its current placements: dir:/Inbox, ctx:/inbox, backends:/imap/account/INBOX. A path without a tree prefix is a directory-tree folder, as in a rule.' },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const { documentId, event = 'document.inserted', paths = [] } = request.body || {};
      let document = null;
      try {
        document = await request.workspace.get(documentId);
      } catch (error) {
        request.log.debug(`explain: get(${documentId}) failed: ${error.message}`);
      }
      if (!document) {
        const response = new ResponseObject().notFound(`Document ${documentId} not found (workspace inactive or unknown id)`);
        return reply.code(response.statusCode).send(response.getResponse());
      }

      // Explicit body paths simulate a landing; otherwise evaluate against
      // where the document is filed now, as "apply to existing" does.
      const payload = paths.length
        ? { id: documentId, document, ...landingSelectors(paths) }
        : { id: documentId, document, context: null, treePaths: filedTreePaths(await request.workspace.listDocumentPlacements(documentId).catch(() => [])) };
      const classification = classifyDocument(document, payload);

      const rules = [];
      for (const filePath of resolveRuleFiles(request.workspace.hooksPath)) {
        for (const rule of loadRuleFile(filePath, null, request.log, request.workspace)) {
          const explained = explainRule(rule, event, classification);
          rules.push({ id: rule.id || '?', description: rule.description, cascade: rule.cascade === true, ...explained });
        }
      }

      const hooksRoot = request.workspace.hooksPath;
      const hooks = resolveHookFiles(hooksRoot, event)
        .map((p) => ({ path: path.relative(hooksRoot, p), note: 'JS hook — would be invoked; its own code decides what to do' }));

      const response = new ResponseObject().found({
        documentId,
        event,
        schema: document.schema,
        paths,
        rules,
        hooks,
      }, 'Explain evaluated successfully');
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) {
      request.log.error(error);
      const response = new ResponseObject().serverError('Failed to explain hooks for document');
      return reply.code(response.statusCode).send(response.getResponse());
    }
  });

  // Backfill: run ONE rule or JS hook against existing documents, as if each
  // had just been inserted. dryRun evaluates matchers only (per-doc breakdown).
  // Run one JS hook by hand with a synthesized, document-less envelope —
  // the trigger for structural hooks (backend folder sync, housekeeping)
  // that bind to `started` and otherwise only fire when the workspace
  // (re)starts. Document-shaped hooks want /backfill instead (real
  // documents, one run each); this endpoint is deliberately single-shot.
  // Writes the hook makes carry origin:'manual' and are cascade-guarded.
  fastify.post('/run', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite(), requireAutomation('write')],
    schema: {
      body: {
        type: 'object',
        required: ['hookFile'],
        properties: {
          hookFile: { type: 'string', minLength: 1 },
          // Event name the hook sees (ctx.eventName). Defaults to the event
          // the file is bound to by its location ({event}.js / {event}/x.js).
          event: { type: 'string' },
          payload: { type: 'object' },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const { hookFile, event, payload = {} } = request.body || {};
      const hookService = request.workspace.hooks;
      const boundEvent = hookFile.includes('/') ? hookFile.split('/')[0] : hookFile.replace(/\.js$/, '');
      const eventName = event || boundEvent || 'manual';
      const envelope = {
        ...payload,
        workspaceId: request.workspace.id,
        manual: true,
        eventId: crypto.randomUUID(),
        origin: 'manual',
        depth: 0,
      };
      const t0 = Date.now();
      const outcome = await hookService.runTargeted(
        { hookFile }, eventName, envelope, { trigger: 'manual' },
      );
      // runTargeted swallows hook errors into the run log; surface the latest
      // record so the caller gets ok/error without a second round trip.
      const runs = await hookService.runLog?.query({ limit: 1, handler: hookFile }).catch(() => []);
      const run = Array.isArray(runs) && runs[0] && new Date(runs[0].ts).getTime() >= t0 - 1000 ? runs[0] : null;
      const response = new ResponseObject().success({
        target: { hookFile }, event: eventName, ...outcome,
        ...(run ? { status: run.status, error: run.error, durationMs: run.durationMs, runId: run.runId } : {}),
      }, 'Hook executed');
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) {
      const notFound = /not found|escapes/i.test(error.message);
      const response = notFound
        ? new ResponseObject().notFound(error.message)
        : new ResponseObject().serverError(`Run failed: ${error.message}`);
      return reply.code(response.statusCode).send(response.getResponse());
    }
  });

  fastify.post('/preview', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite(), requireAutomation('read')],
    schema: {
      description: 'Check an unsaved automation against current documents without saving or executing it. Results contain matching items only. Pass nextOffset as offset for the next page.',
      body: {
        type: 'object', additionalProperties: false, required: ['rule'],
        properties: {
          rule: {
            type: 'object', required: ['id', 'when', 'then'],
            properties: {
              id: { type: 'string', minLength: 1 },
              when: { type: 'object', required: ['event'], properties: {
                event: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'array', minItems: 1, items: { type: 'string' } }] },
              } },
              then: { type: 'array', minItems: 1, items: { type: 'object', required: ['action'], properties: { action: { type: 'string' } } } },
            },
          },
          limit: { type: 'integer', minimum: 1, maximum: BACKFILL_MAX_LIMIT, default: 100 },
          offset: { type: 'integer', minimum: 0, default: 0 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const result = await reviewDraft(request.workspace, request.body);
      const response = new ResponseObject().success(result, 'Automation preview');
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) { return sendBackfillError(request, reply, error); }
  });

  // cascade-guarded like any automation. Each envelope carries the document's
  // LIVE tree placements (payload.treePaths), so `when.path` matchers — incl.
  // tree-qualified ones like 'backends:/github/x' — evaluate against where
  // the document is filed right now.
  fastify.post('/backfill', {
    config: { mcp: {
      name: 'hook_backfill_preview',
      description: 'Preview one rule against existing documents without executing actions. For one document use hook_explain. Narrow by ids, folder path and timeline filters before paging. Return matched, total, per-document checks and nextOffset. Actual execution requires a separate authorized REST request.',
      args: { ...arg.workspace,
        ruleId: { description: 'Rule ID from the rules file.' },
        filters: { description: 'document_find filters, e.g. ["t:content:2026-12-01..2026-12-31"].' },
        path: { description: 'Folder subtree, e.g. dir:/Upload/Doklady. Intersects the rule scope.' },
        ids: { description: 'Only evaluate these document IDs.' },
      },
      only: ['ruleId', 'schema', 'event', 'filters', 'ids', 'path', 'limit', 'offset'],
      required: ['ruleId'], fixedBody: { dryRun: true },
    } },
    // A dry run only evaluates matchers, so the read level is enough for it.
    onRequest: [fastify.authenticate, requireWorkspaceWrite(), requireAutomation('read')],
    preHandler: async (request, reply) => {
      if (request.body?.dryRun !== true) return requireAutomation('write')(request, reply);
    },
    schema: {
      description: 'Preview one rule or run a rule or script on existing documents. Pass exactly one of ruleId or hookFile. Set dryRun:true explicitly to skip actions (default false). A script preview lists candidates only. Narrow before paging with ids, a folder subtree (path, e.g. dir:/Upload) and document_find filters such as ["t:content:2026-12-01..2026-12-31"]. Follow nextOffset with the same scope.',
      body: {
        type: 'object',
        properties: {
          ruleId: { type: 'string' },
          hookFile: { type: 'string' },
          event: { type: 'string', default: 'document.inserted' },
          schema: { type: 'string' },
          filters: { type: 'array', minItems: 1, items: { type: 'string', pattern: '\\S' } },
          ids: { type: 'array', minItems: 1, items: { type: 'integer', minimum: 1, maximum: 4294967295 } },
          path: { type: 'string', pattern: '^([A-Za-z][\\w-]*:)?/' },
          // Batch size. 100 keeps an accidental click cheap; the webui exposes
          // the knob (Batch size) for deliberate bulk runs over a big index.
          limit: { type: 'integer', minimum: 1, maximum: BACKFILL_MAX_LIMIT, default: 100 },
          offset: { type: 'integer', minimum: 0, default: 0 },
          dryRun: { type: 'boolean', default: false },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const { dryRun = false } = request.body || {};
      const response = new ResponseObject().success(await runBackfillBatch(request.workspace, request.body || {}),
        dryRun ? 'Backfill dry-run evaluated' : 'Backfill executed');
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) {
      return sendBackfillError(request, reply, error);
    }
  });

  // Whole-rule runs: the workspace walks every matching document itself, so
  // a run does not depend on the client that started it. Poll for progress.
  fastify.post('/backfill/jobs', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite(), requireAutomation('write')],
    schema: {
      body: {
        type: 'object',
        required: ['ruleIds'],
        properties: {
          ids: { type: 'array', minItems: 1, uniqueItems: true, maxItems: BACKFILL_MAX_LIMIT, items: { type: 'integer', minimum: 1, maximum: 4294967295 } },
          event: { type: 'string', minLength: 1 },
          ruleIds: { type: 'array', items: { type: 'string' }, minItems: 1 },
          limit: { type: 'integer', minimum: 1, maximum: BACKFILL_MAX_LIMIT, default: BACKFILL_JOB_LIMIT },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const response = new ResponseObject().success(request.workspace.hooks.backfillJobs.start(request.body), 'Backfill started');
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) {
      return sendBackfillError(request, reply, error);
    }
  });

  fastify.get('/backfill/jobs', {
    onRequest: [fastify.authenticate, requireWorkspaceRead(), requireAutomation('read')],
  }, async (request, reply) => {
    const jobs = request.workspace.hooks.backfillJobs.list();
    const response = new ResponseObject().found(jobs, 'Backfill jobs retrieved', 200, jobs.length);
    return reply.code(response.statusCode).send(response.getResponse());
  });

  // Ends between documents; job.finished reports `cancelled`.
  fastify.delete('/backfill/jobs/:jobId', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite(), requireAutomation('write')],
  }, async (request, reply) => {
    const job = request.workspace.hooks.backfillJobs.cancel(request.params.jobId);
    const response = job ? new ResponseObject().found(job, 'Backfill job cancelling') : new ResponseObject().notFound('Backfill job not found');
    return reply.code(response.statusCode).send(response.getResponse());
  });

  fastify.get('/backfill/jobs/:jobId', {
    onRequest: [fastify.authenticate, requireWorkspaceRead(), requireAutomation('read')],
  }, async (request, reply) => {
    const job = request.workspace.hooks.backfillJobs.get(request.params.jobId);
    const response = job ? new ResponseObject().found(job, 'Backfill job retrieved') : new ResponseObject().notFound('Backfill job not found');
    return reply.code(response.statusCode).send(response.getResponse());
  });

  // Replay one logged run: reload the document(s) by id, rebuild the envelope
  // (fresh eventId, origin:'replay', causedBy = the original eventId) and
  // re-run the recorded handler.
  fastify.post('/runs/:runId/replay', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite(), requireAutomation('write')],
  }, async (request, reply) => {
    try {
      const hookService = request.workspace.hooks;
      const runLog = hookService?.runLog;
      if (!runLog) {
        const response = new ResponseObject().serverError('Hook service unavailable');
        return reply.code(response.statusCode).send(response.getResponse());
      }

      const record = await runLog.get(request.params.runId);
      if (!record) {
        const response = new ResponseObject().notFound(`Run ${request.params.runId} not found`);
        return reply.code(response.statusCode).send(response.getResponse());
      }
      if (!record.replayEnvelope || record.handlerType === 'dispatch') {
        const response = new ResponseObject().badRequest('Run record carries no replayable envelope');
        return reply.code(response.statusCode).send(response.getResponse());
      }

      const basePayload = { ...(record.replayEnvelope.payload || {}) };
      const docId = basePayload.document?.id ?? basePayload.id ?? null;
      if (docId != null) {
        let document = null;
        try { document = await request.workspace.get(docId); }
        catch (error) { request.log.debug(`replay: get(${docId}) failed: ${error.message}`); }
        if (!document) {
          const response = new ResponseObject().notFound(`Document ${docId} no longer exists — cannot replay`);
          return reply.code(response.statusCode).send(response.getResponse());
        }
        basePayload.document = document;
      }

      const payload = {
        ...basePayload,
        eventId: crypto.randomUUID(),
        origin: 'replay',
        causedBy: record.eventId ?? null,
        depth: 0,
      };

      const target = record.handlerType === 'rule' ? { ruleId: record.handler } : { hookFile: record.handler };
      const outcome = await hookService.runTargeted(
        target, record.replayEnvelope.event, payload, { trigger: 'replay' },
      );

      const response = new ResponseObject().success({
        replayedRunId: record.runId,
        target,
        event: record.replayEnvelope.event,
        ...outcome,
      }, 'Run replayed');
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) {
      request.log.error(error);
      const response = new ResponseObject().serverError(`Replay failed: ${error.message}`);
      return reply.code(response.statusCode).send(response.getResponse());
    }
  });

  // Who besides users may work with this workspace's automation. Readable by
  // anyone with read access (an agent learns its own level here); only a user
  // with admin rights changes it, never a token bound to a resource.
  fastify.get('/settings', {
    onRequest: [fastify.authenticate, requireWorkspaceRead()],
  }, async (request, reply) => {
    const agentLevel = agentAutomationLevel(request);
    const response = new ResponseObject().found({
      ...request.workspace.automationSettings,
      agentAccessLevels: AGENT_ACCESS_LEVELS,
      ...(agentLevel ? { yourAccess: agentLevel } : {}),
    }, 'Automation settings retrieved');
    return reply.code(response.statusCode).send(response.getResponse());
  });

  fastify.put('/settings', {
    onRequest: [fastify.authenticate, requireWorkspaceAdmin()],
    schema: {
      body: {
        type: 'object', required: ['agentAccess'], additionalProperties: false,
        properties: { agentAccess: { type: 'string', enum: [...AGENT_ACCESS_LEVELS] } },
      },
    },
  }, async (request, reply) => {
    if (request.resourceToken) {
      const response = new ResponseObject().forbidden('Automation settings are changed by a user, not by a token bound to a workspace or agent');
      return reply.code(response.statusCode).send(response.getResponse());
    }
    const response = new ResponseObject().updated(request.workspace.setAutomationSettings(request.body), 'Automation settings updated');
    return reply.code(response.statusCode).send(response.getResponse());
  });

  // Empty rules.json body for workspaces that haven't saved any rules yet.
  // Returned virtually on GET so the UI can open Rules without a 404 toast;
  // the file is only written when something is actually saved (PUT).
  const EMPTY_RULES_JSON = `${JSON.stringify({ $schema: 'canvas.hook-rules/v1', rules: [] }, null, 2)}\n`;

  fastify.get('/*', {
    onRequest: [fastify.authenticate, requireWorkspaceRead(), requireAutomation('read')],
    config: { mcp: {
      name: 'hook_get',
      description: 'Read one automation file from hook_list: the rule definitions of rules.json or rules/<name>.json (JSON text, tree paths written as ctx:/… and dir:/…), or a hook script. Changes go through api_request PUT /workspaces/:id/hooks/<path>, as far as the workspace allows agents.',
      args: { ...arg.workspace, '*': { name: 'path', description: 'File path from hook_list, e.g. rules.json.' } },
    } },
  }, async (request, reply) => {
    try {
      const result = validateHookPath(request.params['*']);
      if (result.error) {
        const response = new ResponseObject().badRequest(result.error);
        return reply.code(response.statusCode).send(response.getResponse());
      }

      const filePath = path.join(request.workspace.hooksPath, result.path);
      let content;
      try {
        content = await fs.readFile(filePath, 'utf-8');
      } catch (error) {
        if (error?.code === 'ENOENT' && result.path === 'rules.json') {
          content = EMPTY_RULES_JSON;
        } else {
          throw error;
        }
      }
      if (isRuleFile(result.path)) {
        try { content = transformRuleFile(content, request.workspace, 'decode'); }
        catch (error) { request.log.debug(`Rule file cannot be rendered: ${error.message}`); }
      }
      const response = new ResponseObject().found({ path: result.path, content }, 'Workspace hook retrieved successfully');
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) {
      request.log.error(error);
      const response = error?.code === 'ENOENT'
        ? new ResponseObject().notFound('Workspace hook not found')
        : new ResponseObject().serverError('Failed to get workspace hook');
      return reply.code(response.statusCode).send(response.getResponse());
    }
  });

  fastify.put('/*', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite(), requireAutomation('propose')],
    schema: {
      body: {
        type: 'object',
        required: ['content'],
        properties: {
          content: { type: 'string' },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const result = validateHookPath(request.params['*']);
      if (result.error) {
        const response = new ResponseObject().badRequest(result.error);
        return reply.code(response.statusCode).send(response.getResponse());
      }

      const filePath = path.join(request.workspace.hooksPath, result.path);
      const content = request.body?.content || '';
      let stored = content;
      let proposed = [];
      const agentLevel = agentAutomationLevel(request);
      if (isRuleFile(result.path)) {
        try {
          stored = transformRuleFile(content, request.workspace, 'encode');
          if (agentLevel) {
            // An active rule file is live the moment it is saved; a disabled
            // or example file is not, so only the former is level-checked.
            const previous = await fs.readFile(filePath, 'utf-8').catch(() => null);
            ({ content: stored, proposed } = reviewAgentRuleFile({
              level: agentLevel, previous, next: stored, agent: request.resourceToken.agentName || request.resourceToken.agentId,
            }));
          }
        } catch (error) {
          const response = error.statusCode === 403 ? new ResponseObject().forbidden(error.message) : new ResponseObject().badRequest(error.message);
          return reply.code(response.statusCode).send(response.getResponse());
        }
      } else {
        // JS hooks and lib modules are code: they run with the workspace's
        // files and its context functions at hand.
        const denial = automationDenial(request, 'write');
        if (denial) {
          const response = new ResponseObject().forbidden(`${denial}. At the "propose" level an agent can only save rule files (rules.json, rules/{name}.json)`);
          return reply.code(response.statusCode).send(response.getResponse());
        }
      }
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, stored, 'utf-8');
      await commitHooks(fastify, request, `Update hook ${result.path}`);
      if (proposed.length) {
        const agent = request.resourceToken.agentName || request.resourceToken.agentId;
        request.workspace.hooks.notifyOwner?.(`Agent ${agent} proposed ${proposed.length === 1 ? 'a rule' : `${proposed.length} rules`} in ${request.workspace.name}: ${proposed.join(', ')}. Review and enable under Automation › Rules.`);
      }

      const response = new ResponseObject().success(
        { path: result.path, ...(agentLevel ? { proposed } : {}) },
        proposed.length
          ? `Saved. ${proposed.length} rule(s) are proposals: stored with "enabled": false until a user enables them (${proposed.join(', ')})`
          : 'Workspace hook saved successfully',
      );
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) {
      request.log.error(error);
      const response = new ResponseObject().serverError('Failed to save workspace hook');
      return reply.code(response.statusCode).send(response.getResponse());
    }
  });

  fastify.delete('/*', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite(), requireAutomation('propose')],
  }, async (request, reply) => {
    try {
      const result = validateHookPath(request.params['*']);
      if (result.error) {
        const response = new ResponseObject().badRequest(result.error);
        return reply.code(response.statusCode).send(response.getResponse());
      }

      const filePath = path.join(request.workspace.hooksPath, result.path);
      const agentLevel = agentAutomationLevel(request);
      if (agentLevel) {
        let denial = isRuleFile(result.path) ? null : automationDenial(request, 'write');
        if (!denial && isRuleFile(result.path)) {
          const blocking = rulesBlockingAgentDelete(await fs.readFile(filePath, 'utf-8'), agentLevel);
          if (blocking.length) denial = `An agent cannot delete this file: it holds rules that are active or require user approval (${blocking.join(', ')})`;
        }
        if (denial) {
          const response = new ResponseObject().forbidden(denial);
          return reply.code(response.statusCode).send(response.getResponse());
        }
      }
      await fs.unlink(filePath);
      await commitHooks(fastify, request, `Delete hook ${result.path}`);
      const response = new ResponseObject().deleted({ path: result.path }, 'Workspace hook deleted successfully');
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) {
      request.log.error(error);
      const response = error?.code === 'ENOENT'
        ? new ResponseObject().notFound('Workspace hook not found')
        : new ResponseObject().serverError('Failed to delete workspace hook');
      return reply.code(response.statusCode).send(response.getResponse());
    }
  });
}
