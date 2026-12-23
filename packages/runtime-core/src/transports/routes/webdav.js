import { workspaceStopped, workspaceErrorResponse } from '../../runtimes/workspace/runtime/errors.js';
'use strict';

import { parseBasicAuth, looksLikeToken } from '../lib/basic-auth.js';
import { promises as fs } from 'fs';
import { WebDAVHandler } from '../webdav/server.js';
import ResponseObject from '../ResponseObject.js';
import { createLogger } from '../../utils/log.js';
import { throttleKey, isThrottled, recordFailure, clearFailures } from '../lib/basic-auth-throttle.js';
import { env } from '../../env.js';

const logger = createLogger('webdav:routes');

const DAV_READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PROPFIND', 'REPORT']);
const DAV_METHODS = ['GET', 'HEAD', 'PUT', 'DELETE', 'PROPFIND', 'PROPPATCH', 'MKCOL', 'COPY', 'MOVE', 'LOCK', 'UNLOCK'];

/**
 * WebDAV Routes — provides DAV protocol access to workspace /home folders.
 * Route: /workspaces/:workspace/dav[/*]
 *
 * Options:
 * - `identify(request, reply)`: sets `request.user` (and `request.resourceToken`
 *   for a bound token). Defaults to the hub's Basic/Bearer authentication; a
 *   workspace runtime passes its own token check.
 * - `forward(request, reply, workspace, access)`: resolves true when it served
 *   the request elsewhere (the hub streams it to a workspace child).
 * - `trustPrefixHeader`: take the mount path the client sees from
 *   `x-canvas-dav-prefix` (a runtime behind a hub that forwards to it).
 */
export default async function webdavRoutes(fastify, { identify = null, forward = null, trustPrefixHeader = false } = {}) {
  for (const method of DAV_METHODS) {
    if (!fastify.supportedMethods.includes(method)) fastify.addHttpMethod(method, { hasBody: true });
  }
  // ── WebDAV handler wired to workspace resolution ────────────────────────

  const handler = new WebDAVHandler(async (userId, workspace) => {
    const workspaceId = fastify.workspaceManager.resolveWorkspaceId(userId, workspace);
    if (!workspaceId) return null;

    let ws = await fastify.workspaceManager.getWorkspace(workspaceId, userId);
    if (!ws?.rootPath) return null;

    if (!ws.isActive) throw workspaceStopped(ws);

    // The workspace decides where its home drive lives — `home/` under the
    // root (full layout) or the root itself (home layout).
    const homePath = ws.homePath;
    await fs.mkdir(homePath, { recursive: true }).catch(() => {});
    return { homePath, workspace: ws, contextManager: fastify.contextManager };
  });

  // ── Content-type parser (scoped to this plugin) ──────────────────────────
  // Keep request bodies as streams for all DAV methods. XML bodies are
  // explicitly drained/limited in the handler methods that use them.

  fastify.removeAllContentTypeParsers();
  fastify.addContentTypeParser('*', { bodyLimit: env.uploads.maxBytes }, (_req, payload, done) => done(null, payload));

  // ── Auth preHandler (shared by all DAV routes) ──────────────────────────

  async function hubIdentify(request, reply) {
    const authHeader = request.headers.authorization;

    if (!authHeader) {
      reply.header('WWW-Authenticate', 'Basic realm="Canvas WebDAV"');
      return reply.code(401).send(new ResponseObject().unauthorized('Authentication required').getResponse());
    }

    let token = null;

    if (authHeader.startsWith('Bearer ')) {
      token = authHeader.substring(7);
    } else if (authHeader.startsWith('Basic ')) {
      try {
        const { username = '', password = '' } = parseBasicAuth(authHeader) || {};

        if (looksLikeToken(password)) {
          token = password;
        } else {
          // Username/password auth — throttled against brute forcing.
          const tkey = throttleKey(request, username);
          if (isThrottled(tkey)) {
            return reply.code(429).send(new ResponseObject().tooManyRequests('Too many failed authentication attempts, try again later').getResponse());
          }
          const user = await fastify.users.getByEmail(username);
          if (!user || !(await fastify.authService.verifyPassword(user.id, password))) {
            recordFailure(tkey);
            return reply.code(401).send(new ResponseObject().unauthorized('Invalid credentials').getResponse());
          }
          // A suspended account keeps its password/tokens; REST cuts it off via
          // the status check, WebDAV must too.
          if (user.status && user.status !== 'active') {
            recordFailure(tkey);
            return reply.code(403).send(new ResponseObject().forbidden('User account is not active').getResponse());
          }
          clearFailures(tkey);
          request.user = { id: user.id, name: user.name || user.email, email: user.email, userType: user.userType || 'user' };
        }
      } catch {
        return reply.code(401).send(new ResponseObject().unauthorized('Invalid credentials').getResponse());
      }
    } else {
      return reply.code(401).send(new ResponseObject().unauthorized('Unsupported auth scheme').getResponse());
    }

    // Token-based auth (Bearer or Basic with canvas- token)
    if (token) {
      const result = await fastify.authService.verifyToken(token);
      if (!result?.valid) {
        return reply.code(401).send(new ResponseObject().unauthorized(result?.message || 'Invalid token').getResponse());
      }
      request.user = result.user;
    }
  }

  async function authenticate(request, reply) {
    await (identify || hubIdentify)(request, reply);
    if (reply.sent) return reply;
    if (!request.user) {
      return reply.code(401).send(new ResponseObject().unauthorized('Authentication failed').getResponse());
    }

    // Verify workspace access
    const workspace = request.params.workspace;
    const workspaceId = fastify.workspaceManager.resolveWorkspaceId(request.user.id, workspace);
    if (!workspaceId) {
      return reply.code(404).send(new ResponseObject().notFound('Workspace not found').getResponse());
    }

    const ws = await fastify.workspaceManager.getWorkspace(workspaceId, request.user.id);
    if (!ws) {
      return reply.code(404).send(new ResponseObject().notFound('Workspace not found').getResponse());
    }

    // Owner, or an e-mail / group member (resolved by the manager), or a token
    // bound to this workspace; a read-only grant may PROPFIND/GET but not write.
    const access = request.resourceToken
      ? { isOwner: false, permissions: request.resourceToken.permissions || [] }
      : await fastify.workspaceManager.resolveWorkspaceAccess(workspaceId, request.user.id);
    if (!access) {
      return reply.code(403).send(new ResponseObject().forbidden('Access denied').getResponse());
    }
    const required = DAV_READ_METHODS.has(request.method.toUpperCase()) ? 'read' : 'write';
    if (!access.isOwner && !access.permissions.includes(required)) {
      return reply.code(403).send(new ResponseObject().forbidden('This workspace is shared with you read-only').getResponse());
    }
    request.davWorkspace = ws;
    request.davAccess = access;
  }

  // ── Route registration ──────────────────────────────────────────────────

  for (const url of ['/workspaces/:workspace/dav', '/workspaces/:workspace/dav/*']) {
    // OPTIONS — capability discovery (no auth required for CORS preflight)
    fastify.options(url, (request, reply) => {
      reply.header('DAV', '1, 2');
      reply.header('MS-Author-Via', 'DAV');
      reply.header('Allow', 'OPTIONS, ' + DAV_METHODS.join(', '));
      reply.header('Access-Control-Allow-Origin', '*');
      reply.header('Access-Control-Allow-Methods', 'OPTIONS, ' + DAV_METHODS.join(', '));
      reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, Depth, If, Overwrite, Destination, Lock-Token, Timeout');
      reply.header('Access-Control-Expose-Headers', 'DAV, ETag, Lock-Token, Content-Type');
      reply.header('Access-Control-Max-Age', '86400');
      return reply.code(200).send();
    });

    // All other WebDAV methods
    fastify.route({
      method: DAV_METHODS,
      url,
      bodyLimit: env.uploads.maxBytes,
      preHandler: authenticate,
      handler: async (request, reply) => {
        const workspace = request.davWorkspace;
        if (workspace.isActive === false) return reply.code(423).send(workspaceErrorResponse(workspaceStopped(workspace)));
        if (forward && await forward(request, reply, workspace, request.davAccess)) return reply;
        if (!workspace.isServiceEnabled('webdav')) {
          return reply.code(403).send(new ResponseObject().forbidden('WebDAV is not enabled for this workspace').getResponse());
        }
        const mountedAt = trustPrefixHeader ? request.headers['x-canvas-dav-prefix'] : null;
        reply.hijack();
        await handler.handle(reply.raw, {
          method: request.method,
          url: mountedAt ? request.url.replace(/^\/workspaces\/[^/?]+\/dav/, () => mountedAt) : request.url,
          headers: request.headers,
          body: request.body,
          userId: request.user.id,
          workspace: request.params.workspace,
          prefix: mountedAt || undefined,
        });
      },
    });
  }

  logger.info('WebDAV routes registered at /workspaces/:workspace/dav');
}
