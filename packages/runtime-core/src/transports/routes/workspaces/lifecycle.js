import { readCanvasMenu } from '../../../runtimes/workspace/db/canvas-menu.js';
import { workspaceErrorResponse } from '../../../runtimes/workspace/runtime/errors.js';
'use strict';

import ResponseObject from '../../ResponseObject.js';
import * as arg from '../../mcp/args.js';
import { requireWorkspaceRead, requireWorkspaceWrite, requireWorkspaceAdmin } from '../../middleware/workspace-acl.js';

/**
 * Workspace lifecycle routes handler for the API
 * @param {FastifyInstance} fastify - Fastify instance
 * @param {Object} options - Plugin options
 */
export default async function workspaceLifecycleRoutes(fastify, _options) {
  fastify.get('/cache/reads', {
    onRequest: [fastify.authenticate, requireWorkspaceAdmin()],
  }, async request => new ResponseObject().found(request.workspace.readCacheSettings, 'Remote read cache').getResponse());

  fastify.patch('/cache/reads', {
    onRequest: [fastify.authenticate, requireWorkspaceAdmin()],
  }, async (request, reply) => {
    try {
      const result = await request.workspace.updateReadCache(request.body);
      return new ResponseObject().success(result, 'Remote read cache updated').getResponse();
    } catch (error) {
      if (error.statusCode) return reply.code(error.statusCode).send(workspaceErrorResponse(error));
      throw error;
    }
  });

  fastify.get('/cache/maintenance', {
    onRequest: [fastify.authenticate, requireWorkspaceAdmin()],
  }, async (request, reply) => {
    const result = request.workspace.cacheMaintenance.status();
    const response = new ResponseObject().found(result, 'Cache maintenance status');
    return reply.code(response.statusCode).send(response.getResponse());
  });

  fastify.post('/cache/maintenance', {
    onRequest: [fastify.authenticate, requireWorkspaceAdmin()],
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['store', 'action'],
        properties: {
          store: { type: 'string', enum: ['workspace:cache', 'workspace:data'] },
          action: { type: 'string', enum: ['collect', 'verify', 'cleanup'] },
          confirm: { type: 'boolean' },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const job = request.workspace.cacheMaintenance.start(request.body);
      const response = new ResponseObject().success(job, 'Cache maintenance queued', 202);
      return reply.code(202).send(response.getResponse());
    } catch (error) {
      const response = new ResponseObject().serverError(error.message || 'Failed to start cache maintenance');
      response.statusCode = error.statusCode || 500;
      return reply.code(response.statusCode).send(response.getResponse());
    }
  });

  const backupOwner = async (request, reply) => {
    if (request.resourceToken || !request.workspaceAccess?.isOwner) {
      return reply.code(403).send({ message: 'Only the workspace owner can manage database backups' });
    }
  };
  fastify.get('/db/backups', {
    onRequest: [fastify.authenticate, requireWorkspaceAdmin(), backupOwner],
  }, async request => new ResponseObject().found(await request.workspace.backups.status(), 'Workspace backups').getResponse());

  fastify.post('/db/backups', {
    onRequest: [fastify.authenticate, requireWorkspaceAdmin(), backupOwner],
    schema: { body: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: ['backup', 'restore'] },
      backupId: { type: 'string', maxLength: 160 }, confirm: { type: 'boolean' },
    } } },
  }, async (request, reply) => {
    try {
      const job = request.workspace.backups.start(request.body);
      return reply.code(202).send(new ResponseObject().success(job, 'Database operation started', 202).getResponse());
    } catch (error) {
      return reply.code(error.statusCode || 500).send({ message: error.message });
    }
  });

  const manifestOwner = async (request, reply) => {
    if (request.resourceToken || !request.workspaceAccess?.isOwner) {
      return reply.code(403).send({ message: 'Only the workspace owner can manage the workspace manifest' });
    }
  };
  // The manifest kept beside the content store: its snapshots, journal and
  // the buckets it was uploaded to.
  fastify.get('/manifest', {
    onRequest: [fastify.authenticate, requireWorkspaceAdmin(), manifestOwner],
  }, async request => new ResponseObject().found(await request.workspace.manifest.status(), 'Workspace manifest').getResponse());

  // Write a snapshot now. Answers with the job; GET /manifest shows it finish.
  fastify.post('/manifest', {
    onRequest: [fastify.authenticate, requireWorkspaceAdmin(), manifestOwner],
    schema: { body: { type: 'object', additionalProperties: false, properties: {} } },
  }, async (request, reply) => {
    try {
      const job = request.workspace.manifest.snapshot({ reason: 'manual' });
      return reply.code(202).send(new ResponseObject().success(job, 'Manifest snapshot started', 202).getResponse());
    } catch (error) {
      return reply.code(error.statusCode || 500).send({ message: error.message });
    }
  });

  // When snapshots are written: `{ enabled?, onStart?, intervalHours?, journalLimitMb?, whenStale?, keep? }`;
  // `intervalHours` and `journalLimitMb` take null for off.
  // Applies at once and answers with the status.
  fastify.put('/manifest', {
    onRequest: [fastify.authenticate, requireWorkspaceAdmin(), manifestOwner],
    schema: { body: { type: 'object' } },
  }, async (request, reply) => {
    try {
      return new ResponseObject().updated(await request.workspace.manifest.configure(request.body), 'Workspace manifest settings updated').getResponse();
    } catch (error) {
      return reply.code(error.statusCode || 500).send({ message: error.message });
    }
  });

  async function resolveWorkspaceId(request, reply) {
    const identifier = request.params.id;
    const userId = request.user.id;
    const isWorkspaceId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(identifier);
    const workspaceId = isWorkspaceId ? identifier : fastify.workspaceManager.resolveWorkspaceId(userId, identifier);
    if (!workspaceId) {
      const responseObject = new ResponseObject().notFound(`Workspace with ID ${identifier} not found`);
      reply.code(responseObject.statusCode).send(responseObject.getResponse());
      return null;
    }
    return workspaceId;
  }

  // The menu is available while stopped without loading the tree or launching a child.
  fastify.get('/canvas-menu', {
    onRequest: [fastify.authenticate, requireWorkspaceRead()],
  }, async (request, reply) => {
    if (request.resourceToken?.type === 'agent') {
      return reply.code(403).send(new ResponseObject().forbidden('Use canvas_list for canvases in the agent binding').getResponse());
    }
    const workspace = request.workspace;
    const rows = workspace.status === 'inactive' ? await readCanvasMenu(workspace.rootPath, workspace.id) : [];
    return new ResponseObject().found(rows, 'Stopped workspace canvas menu').getResponse();
  });

  // Get workspace status
  fastify.get('/status', {
    onRequest: [fastify.authenticate, requireWorkspaceRead()],
    schema: {
      params: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string' }
        }
      }
    }
  }, async (request, reply) => {
    try {
      const workspace = request.workspace;
      const responseObject = new ResponseObject().found({ status: workspace.status, protection: workspace.protection, lastStopReason: workspace.lastStopReason, stoppedAt: workspace.stoppedAt }, 'Workspace status retrieved successfully');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const responseObject = new ResponseObject().serverError('Failed to get workspace status');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    }
  });

  // On-demand on-disk size of the whole workspace root with a per-top-level
  // directory breakdown (db, data, home, cache, …). Potentially slow on large
  // workspaces (full tree walk), hence user-triggered — the export/sync
  // planning number.
  fastify.get('/usage', {
    onRequest: [fastify.authenticate, requireWorkspaceRead()],
    schema: {
      params: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string' }
        }
      }
    }
  }, async (request, reply) => {
    try {
      const usage = await request.workspace.getDiskUsage();
      const responseObject = new ResponseObject().found(usage, 'Workspace disk usage computed successfully');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const responseObject = new ResponseObject().serverError('Failed to compute workspace disk usage');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    }
  });

  // Wipe the on-demand thumbnail cache (thumb:* entries in the stored cache).
  // Always safe: thumbnails are derived artifacts regenerated on demand.
  fastify.delete('/thumbnails', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite()],
    schema: {
      params: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string' }
        }
      }
    }
  }, async (request, reply) => {
    try {
      const result = await request.workspace.clearThumbnailCache();
      const responseObject = new ResponseObject().success(result, `Thumbnail cache cleared (${result.removed} entries)`);
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const responseObject = new ResponseObject().serverError('Failed to clear thumbnail cache');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    }
  });

  // Get database stats (SynapsD internals: FTS + dense-vector + embedder/queue).
  // Lives under the /db namespace — future dump/snapshot routes belong here too.
  fastify.get('/db/stats', {
    onRequest: [fastify.authenticate, requireWorkspaceRead()],
    schema: {
      params: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string' }
        }
      }
    }
  }, async (request, reply) => {
    try {
      const workspace = request.workspace;
      if (!workspace.isActive) {
        const responseObject = new ResponseObject().workspaceNotActive();
        return reply.code(responseObject.statusCode).send(responseObject.getResponse());
      }
      const stats = await workspace.getStats();
      const responseObject = new ResponseObject().found(stats, 'Database stats retrieved successfully');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const responseObject = new ResponseObject().serverError('Failed to get database stats');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    }
  });

  // Index maintenance, owner/admin only, as receipts (202) the client polls on
  // GET /db/maintenance: a rebuild over a large workspace outlasts any HTTP
  // timeout. All idempotent and safe on the live workspace: rebuild crud
  // timelines or per-MIME bitmaps from stored documents, backfill the
  // full-text (BM25) index (`?rebuild=true` wipes the table and its coverage
  // bitmap first, for a drifted index), or compact and prune Lance tables and
  // rebuild their ANN indexes (`space`: 'fts', a vector space, or omitted for
  // all). Embeddings are /inferd/reindex.
  fastify.get('/db/maintenance', {
    onRequest: [fastify.authenticate, requireWorkspaceAdmin()],
  }, async (request, reply) => {
    const response = new ResponseObject().found(request.workspace.dbMaintenance.status(), 'Index maintenance status');
    return reply.code(response.statusCode).send(response.getResponse());
  });

  const maintenance = (path, schema, action, options = () => ({})) => fastify.post(path, {
    onRequest: [fastify.authenticate, requireWorkspaceAdmin()],
    schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, ...schema },
  }, async (request, reply) => {
    try {
      const job = request.workspace.dbMaintenance.start({ action, options: options(request) });
      const response = new ResponseObject().success(job, 'Index maintenance started', 202);
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) {
      const response = error.statusCode ? new ResponseObject().error(error.message, null, error.statusCode) : new ResponseObject().serverError(error.message || 'Index maintenance failed');
      return reply.code(response.statusCode).send(response.getResponse());
    }
  });
  maintenance('/db/reindex/timelines', {}, 'reindex:timelines');
  maintenance('/db/reindex/mime', {}, 'reindex:mime');
  maintenance('/db/reindex/search', {
    querystring: { type: 'object', properties: { rebuild: { type: 'boolean', default: false } } },
  }, 'reindex:search', request => ({ rebuild: request.query.rebuild === true }));
  maintenance('/db/optimize', {
    body: { type: 'object', properties: { space: { type: 'string' } }, additionalProperties: false },
  }, 'optimize', request => ({ space: request.body?.space ?? null }));

  // Live-tune search knobs (image relevance floor + hybrid RRF fusion weights).
  // Persisted to workspace.json and applied to the running DB without a restart.
  // { imageMaxDistance?: number|null, searchWeights?: { fts?, dense?, image? } }.
  fastify.put('/db/tuning', {
    onRequest: [fastify.authenticate, requireWorkspaceAdmin()],
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      body: {
        type: 'object',
        properties: {
          imageMaxDistance: { type: ['number', 'null'] },
          // 'relative' (default) keeps hits within imageRelativeMargin of the
          // query's own best hit — text→image distances shift per query and per
          // model, so a single absolute cutoff cannot travel. 'absolute' is the
          // pre-3.3 behaviour (imageMaxDistance alone).
          imageFloorMode: { type: 'string', enum: ['relative', 'absolute'] },
          imageRelativeMargin: { type: 'number', exclusiveMinimum: 0, maximum: 2 },
          searchWeights: {
            type: 'object',
            properties: {
              fts: { type: 'number', minimum: 0 },
              dense: { type: 'number', minimum: 0 },
              image: { type: 'number', minimum: 0 },
            },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    try {
      const workspace = request.workspace;
      if (!workspace.isActive) {
        const r = new ResponseObject().workspaceNotActive();
        return reply.code(r.statusCode).send(r.getResponse());
      }
      const result = await workspace.setSearchTuning(request.body || {});
      const r = new ResponseObject().success(result, 'Search tuning updated');
      return reply.code(r.statusCode).send(r.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const r = new ResponseObject().serverError('Failed to update search tuning');
      return reply.code(r.statusCode).send(r.getResponse());
    }
  });

  fastify.put('/protection', {
    onRequest: [fastify.authenticate, requireWorkspaceAdmin()],
    schema: { body: { type: 'object', required: ['passphrase', 'mode'], additionalProperties: false, properties: {
      passphrase: { type: 'string', minLength: 4, maxLength: 1024 },
      currentPassphrase: { type: 'string', maxLength: 1024 },
      mode: { type: 'string', enum: ['secrets', 'workspace'] },
    } } },
  }, async (request, reply) => {
    if (request.resourceToken || !request.workspaceAccess?.isOwner) return reply.code(403).send({ message: 'Only the owner can change workspace protection' });
    reply.header('Cache-Control', 'no-store');
    try {
      const result = await fastify.workspaceManager.configureWorkspaceProtection(request.workspace.id, request.user.id, request.body);
      return new ResponseObject().success(result, 'Protection saved. Keep the recovery key somewhere safe.').getResponse();
    } catch (error) {
      if (error.statusCode) return reply.code(error.statusCode).send(workspaceErrorResponse(error));
      throw error;
    }
  });

  // Start workspace — any member may start it (a stopped team workspace is
  // unusable otherwise); stopping stays admin-only since it affects everyone.
  fastify.post('/start', {
    config: { mcp: {
      name: 'workspace_start',
      description: 'Start a stopped workspace so its documents and trees can be used. Document and tree tools answer 503 WORKSPACE_NOT_READY until the workspace is active. Starting an active workspace is harmless.',
      args: { ...arg.workspace, passphrase: { description: 'Only for a protected (encrypted) workspace: the passphrase that unlocks it.' } },
      only: ['passphrase'],
    } },
    preValidation: async (request) => { if (request.body === undefined || request.body === null) request.body = {}; },
    onRequest: [fastify.authenticate, requireWorkspaceRead()],
    schema: {
      body: { type: 'object', additionalProperties: false, properties: { passphrase: { type: 'string', maxLength: 1024 }, withoutSecrets: { type: 'boolean' } } },
      params: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string' }
        }
      }
    }
  }, async (request, reply) => {
    if (request.resourceToken) return reply.code(403).send({ message: 'Resource tokens cannot start workspaces; ask the owner' });
    let workspace;
    try {
      const workspaceId = await resolveWorkspaceId(request, reply);
      if (!workspaceId) return;

      workspace = await fastify.workspaceManager.startWorkspace(workspaceId, request.user.id, request.body || {});
      if (!workspace) {
        const responseObject = new ResponseObject().notFound(`Workspace with ID ${request.params.id} not found`);
        return reply.code(responseObject.statusCode).send(responseObject.getResponse());
      }

      // Emit WebSocket event for status change
      {
        const payload = { workspaceId, status: 'active' };
        fastify.broadcastToUser(request.user.id, 'workspace:status:changed', payload);
        fastify.broadcastToUser(request.user.id, 'workspace.status.changed', payload);
        fastify.broadcastToUser(request.user.id, 'status.changed', payload);
      }

      const responseObject = new ResponseObject().success(workspace, 'Workspace started successfully');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    } catch (error) {
      if (error.statusCode) return reply.code(error.statusCode).send(workspaceErrorResponse(error));
      fastify.log.error(error);
      const responseObject = new ResponseObject().serverError('Failed to start workspace');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    }
  });

  // Stop workspace
  fastify.post('/stop', {
    config: { mcp: {
      name: 'workspace_stop',
      description: 'Stop a running workspace and close its database. Its documents and trees are unavailable to every user until it is started again. Requires admin rights on the workspace.',
      args: { ...arg.workspace },
    } },
    onRequest: [fastify.authenticate, requireWorkspaceAdmin()],
    schema: {
      params: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string' }
        }
      }
    }
  }, async (request, reply) => {
    let success;
    try {
      const workspaceId = await resolveWorkspaceId(request, reply);
      if (!workspaceId) return;

      success = await fastify.workspaceManager.stopWorkspace(workspaceId, request.user.id);
      if (!success) {
        const responseObject = new ResponseObject().notFound(`Workspace with ID ${request.params.id} not found`);
        return reply.code(responseObject.statusCode).send(responseObject.getResponse());
      }

      // Emit WebSocket event for status change
      {
        const payload = { workspaceId, status: 'inactive' };
        fastify.broadcastToUser(request.user.id, 'workspace:status:changed', payload);
        fastify.broadcastToUser(request.user.id, 'workspace.status.changed', payload);
        fastify.broadcastToUser(request.user.id, 'status.changed', payload);
      }

      const responseObject = new ResponseObject().success(true, 'Workspace stopped successfully');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const responseObject = new ResponseObject().serverError('Failed to stop workspace');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    }
  });
}
