'use strict';

import ResponseObject from '../../ResponseObject.js';
import * as arg from '../../mcp/args.js';
import { requireWorkspaceRead } from '../../middleware/workspace-acl.js';
import { TRANSACTION_OPS } from '../../../runtimes/workspace/services/transactions/index.js';

/**
 * Workspace transaction log: every document that was ingested, changed,
 * filed, unfiled or deleted, and every tree change, newest first. The same
 * lines are on disk in `<var>/log/transactions.jsonl`.
 */
export default async function workspaceTransactionsRoutes(fastify) {
  fastify.get('/', {
    onRequest: [fastify.authenticate, requireWorkspaceRead()],
    config: { mcp: {
      name: 'transaction_list',
      description: 'Read the workspace transaction log, newest first: one entry per document that was inserted, updated, moved, linked to a path, unlinked or deleted, plus tree changes, with who did it (by: user:…, agent:…, rule, hook, system; handler names the rule or hook file), where (paths such as ctx:/projects/x or backends:/imap/account/INBOX) and a title, sender and url to recognise the document. Use it to review what came into a workspace and how it was filed, for example before proposing rules: op=insert shows what arrives, op=link with by=user: shows where the user files things. Page with before=<nextBefore of the previous answer>.',
      args: { ...arg.workspace },
    } },
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 1000, default: 100, description: 'Entries per page.' },
          before: { type: 'string', description: 'nextBefore of the previous page, or an ISO time: only older entries.' },
          since: { type: 'string', description: 'ISO time; entries at or after it.' },
          until: { type: 'string', description: 'ISO time; entries before it.' },
          op: { type: 'string', description: `One of ${TRANSACTION_OPS.join(', ')}, or tree for tree changes. Several separated by commas.` },
          schema: { type: 'string', description: 'Document type: email, note, tab, file, or a parent such as message.' },
          by: { type: 'string', description: 'Who wrote: exact (rule, hook, system, user:jane@corp.tld) or a prefix ending in a colon (user:, agent:).' },
          handler: { type: 'string', description: 'What one rule or hook file wrote: the rule id or hook file path, as hook_list and hook_run_list name it.' },
          path: { type: 'string', description: 'Tree path prefix. Qualify the tree (ctx:/projects, dir:/Archive, backends:/imap) or give a bare path to match any tree.' },
          documentId: { type: 'integer', minimum: 1, description: 'History of one document.' },
          q: { type: 'string', description: 'Text anywhere in the entry (title, sender, url, path), case- and accent-insensitive ("nakup" finds "Nákup").' },
        },
      },
    },
  }, async (request, reply) => {
    const binding = request.resourceToken;
    if (binding?.type === 'agent' && binding.basePath && binding.basePath !== '/') {
      const response = new ResponseObject().forbidden(`The transaction log covers the whole workspace; this agent is bound to ${binding.basePath}`);
      return reply.code(response.statusCode).send(response.getResponse());
    }
    try {
      const { op, ...filter } = request.query || {};
      const result = await request.workspace.transactions.query({ ...filter, ...(op ? { op: op.split(',').map((value) => value.trim()).filter(Boolean) } : {}) });
      const response = new ResponseObject().found(result, 'Transactions retrieved', 200, result.entries.length);
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) {
      request.log.error(error);
      const response = new ResponseObject().serverError('Failed to read the transaction log');
      return reply.code(response.statusCode).send(response.getResponse());
    }
  });
}
