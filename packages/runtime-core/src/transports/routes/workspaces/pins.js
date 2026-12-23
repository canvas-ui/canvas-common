'use strict';

import ResponseObject from '../../ResponseObject.js';
import { requireWorkspaceRead, requireWorkspaceWrite } from '../../middleware/workspace-acl.js';

/**
 * Workspace Pins Routes — per-workspace pinned tree paths ("task containers")
 * and pinned documents.
 *
 * Stored in workspace.json `pins`, ordered: path pins
 * `{ id, tree, path, layerId, label, createdAt }` and document pins
 * `{ id, document, label, createdAt }`. Renderer-agnostic: the webui M2 Pins
 * tab, the desktop overlay and agents all read the same list. Every mutation
 * emits `pins.changed` on the workspace channel.
 *
 *   GET    /                 -> resolved pins (layer label/color/icon or
 *                               document title/schema, resolvable flag)
 *   POST   /   { path, tree?, label? }  -> pin a path (idempotent)
 *   POST   /   { document, label? }     -> pin a document (idempotent)
 *   DELETE /   { path, tree? } | { document } -> unpin by address
 *   DELETE /:pinId                      -> unpin by id
 *   PATCH  /order { order: [pinId] }    -> reorder
 */
export default async function workspacePinsRoutes(fastify) {
  const send = (reply, response) => reply.code(response.statusCode).send(response.getResponse());

  const listResolved = async (workspace) => {
    // A stopped workspace still lists its pins (unresolved) — the tab should
    // never go blank just because the workspace is idle.
    try { return await workspace.listPins(); }
    catch { return workspace.listUnresolvedPins(); }
  };
  const isPinInputError = (error) => /not found|cannot be pinned|needs exactly one|must be a numeric|Unpin needs/i.test(error?.message || '');
  // Exactly one of path / document; the model names both when that is wrong.
  const pinAddress = {
    path: { type: 'string', minLength: 1, description: 'Tree path to pin, e.g. /work/project' },
    tree: { type: 'string', description: 'Tree of the path (default: directory)' },
    document: { type: ['integer', 'string'], description: 'Document id to pin instead of a path' },
  };

  fastify.get('/', {
    onRequest: [fastify.authenticate, requireWorkspaceRead()],
  }, async (request, reply) => {
    try {
      const pins = await listResolved(request.workspace);
      return send(reply, new ResponseObject().found(pins, 'Workspace pins retrieved successfully', 200, pins.length, pins.length));
    } catch (error) {
      request.log.error(error);
      return send(reply, new ResponseObject().serverError(error.message || 'Failed to list pins'));
    }
  });

  fastify.post('/', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite()],
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: { ...pinAddress, label: { type: 'string' } },
      },
    },
  }, async (request, reply) => {
    try {
      const workspace = request.workspace;
      if (!workspace.isActive) workspace.assertActive();
      const { pin, created } = await workspace.addPin(request.body);
      const resolved = (await listResolved(workspace)).find((p) => p.id === pin.id) || pin;
      const what = pin.document != null ? 'Document' : 'Path';
      const response = created
        ? new ResponseObject().created(resolved, `${what} pinned`)
        : new ResponseObject().found(resolved, `${what} already pinned`);
      return send(reply, response);
    } catch (error) {
      if (isPinInputError(error)) {
        return send(reply, new ResponseObject().badRequest(error.message));
      }
      request.log.error(error);
      return send(reply, new ResponseObject().serverError(error.message || 'Failed to pin path'));
    }
  });

  fastify.delete('/', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite()],
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: pinAddress,
      },
    },
  }, async (request, reply) => {
    try {
      const { path, tree, document } = request.body;
      if ((path == null) === (document == null)) {
        return send(reply, new ResponseObject().badRequest('Unpin needs exactly one of "path" (with optional "tree") or "document"'));
      }
      const address = document != null ? { document } : { path, tree: tree || 'directory' };
      const removed = request.workspace.removePin(address);
      const label = document != null ? `document ${document}` : `${address.tree}:${path}`;
      if (!removed) return send(reply, new ResponseObject().notFound(`No pin for ${label}`));
      return send(reply, new ResponseObject().deleted(address, 'Unpinned'));
    } catch (error) {
      if (isPinInputError(error)) return send(reply, new ResponseObject().badRequest(error.message));
      request.log.error(error);
      return send(reply, new ResponseObject().serverError(error.message || 'Failed to unpin path'));
    }
  });

  fastify.delete('/:pinId', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite()],
    schema: {
      params: { type: 'object', required: ['pinId'], properties: { pinId: { type: 'string' } } },
    },
  }, async (request, reply) => {
    try {
      const { pinId } = request.params;
      const removed = request.workspace.removePin(pinId);
      if (!removed) return send(reply, new ResponseObject().notFound(`Pin not found: ${pinId}`));
      return send(reply, new ResponseObject().deleted({ id: pinId }, 'Pin removed'));
    } catch (error) {
      request.log.error(error);
      return send(reply, new ResponseObject().serverError(error.message || 'Failed to remove pin'));
    }
  });

  fastify.patch('/order', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite()],
    schema: {
      body: {
        type: 'object',
        required: ['order'],
        properties: { order: { type: 'array', items: { type: 'string' } } },
      },
    },
  }, async (request, reply) => {
    try {
      request.workspace.reorderPins(request.body.order);
      const pins = await listResolved(request.workspace);
      return send(reply, new ResponseObject().updated(pins, 'Pins reordered', 200, pins.length));
    } catch (error) {
      request.log.error(error);
      return send(reply, new ResponseObject().serverError(error.message || 'Failed to reorder pins'));
    }
  });
}
