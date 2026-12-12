import { requireStorageScope, storageOperationView } from '../../lib/storage-operation.js';
import * as arg from '../../mcp/args.js';
import ResponseObject from '../../ResponseObject.js';
import { requireWorkspaceRead, requireWorkspaceWrite } from '../../middleware/workspace-acl.js';
import { readPolicyConfig, writePolicies, blobBackendName, policyCapabilities } from '../../../runtimes/workspace/storage/policies/index.js';

export default async function storagePoliciesRoutes(fastify) {
    fastify.addHook('preHandler', requireStorageScope);
    const send = (reply, data, message) => {
        const response = new ResponseObject().success(data, message);
        return reply.code(response.statusCode).send(response.getResponse());
    };
    const fail = (reply, error) => reply.code(error.statusCode || 500).send({ error: error.message, code: error.code });
    const listing = workspace => ({ ...readPolicyConfig(workspace), blobBackend: blobBackendName(workspace),
        capabilities: policyCapabilities(workspace),
        status: workspace.storagePolicyService?.status() || { state: 'unavailable' } });
    fastify.get('/', { onRequest: [fastify.authenticate, requireWorkspaceRead()] }, async (request, reply) => {
        try { return send(reply, listing(request.workspace), 'Storage policies retrieved'); }
        catch (error) { return fail(reply, error); }
    });
    fastify.put('/', { onRequest: [fastify.authenticate, requireWorkspaceWrite()] }, async (request, reply) => {
        try {
            if (!request.workspace.storageOperations) throw Object.assign(new Error('Stored replication service is unavailable'), { statusCode: 503 });
            await writePolicies(request.workspace, request.body?.policies, request.body?.revision);
            request.workspace.storagePolicyService.schedule();
            return send(reply, listing(request.workspace), 'Storage policies saved; replication is asynchronous');
        } catch (error) { return fail(reply, error); }
    });
    fastify.post('/:policyId/apply', { onRequest: [fastify.authenticate, requireWorkspaceWrite()] }, async (request, reply) => {
        try {
            const workspace = request.workspace;
            if (!readPolicyConfig(workspace).policies.some(p => p.id === request.params.policyId)) throw Object.assign(new Error('Policy not found'), { statusCode: 404 });
            if (!workspace.storagePolicyService) throw Object.assign(new Error('Stored replication service is unavailable'), { statusCode: 503 });
            // The completion barrier includes every matching policy, including
            // overlapping targets; a single-policy backfill must not evict early.
            return send(reply, await workspace.storagePolicyService.reconcile({ dryRun: request.body?.dryRun === true }), 'Policy placement planned');
        } catch (error) { return fail(reply, error); }
    });
    const operationArgs = { ...arg.workspace, ':operationId': { description: 'Exact operationId from OPERATION_PENDING or the storage policy status.' } };
    fastify.get('/operations/:operationId', {
        onRequest: [fastify.authenticate, requireWorkspaceRead()],
        config: { mcp: { name: 'storage_operation_get', args: operationArgs } },
        schema: { description: 'Inspect one storage operation, its policies, incoming document and conflicting occupant. Use after OPERATION_PENDING. For a blocked operation without conflict details, review the policy and source before authorizing a single POST /workspaces/:id/storage-policies/operations/:operationId/retry. This can complete the placement. Inspect the result again. Never retry all operations.' },
    }, async (request, reply) => {
        const operation = request.workspace.storageOperations?.get(request.params.operationId);
        if (!operation) return reply.code(404).send({ code: 'NOT_FOUND', error: 'Storage operation not found' });
        return send(reply, await storageOperationView(request.workspace, operation), 'Storage operation retrieved');
    });
    fastify.post('/operations/:operationId/keep-both', {
        onRequest: [fastify.authenticate, requireWorkspaceWrite()],
        config: { mcp: { name: 'storage_operation_keep_both', args: operationArgs } },
        schema: {
            description: 'Resolve one blocked TARGET_CONFLICT only after approval. Pass the exact conflict fields from storage_operation_get. Move the reviewed occupant to a free sibling key, then retry that placement. Inspect state and setAside. Repeating the same successful request returns its receipt.',
            body: {
                type: 'object', required: ['backend', 'key', 'contentId'],
                properties: {
                    backend: { type: 'string', minLength: 1, description: 'conflict.backend' },
                    key: { type: 'string', minLength: 1, description: 'conflict.key, relative to the backend' },
                    contentId: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$', description: 'conflict.contentId of the existing occupant, never the incoming contentId' },
                },
            },
        },
    }, async (request, reply) => {
        try {
            const operations = request.workspace.storageOperations;
            if (!operations) return reply.code(503).send({ error: 'Stored replication service is unavailable' });
            const operation = await operations.keepBoth(request.params.operationId, request.body);
            return send(reply, await storageOperationView(request.workspace, operation), 'Storage recovery status');
        } catch (error) {
            if (error.code === 'NOT_FOUND') error.statusCode = 404;
            if (error.code === 'CONFLICT_CHANGED') error.statusCode = 409;
            return fail(reply, error);
        }
    });
    // Every blocked copy at once: `retry` queues them again, `cancel` gives up
    // the copy-only ones (uploads and rule copies; policy placements stay).
    fastify.post('/operations/retry', { onRequest: [fastify.authenticate, requireWorkspaceWrite()] }, async (request, reply) => {
        try { return send(reply, { retried: request.workspace.storageOperations.retryBlocked() }, 'Blocked operations queued again'); }
        catch (error) { return fail(reply, error); }
    });
    fastify.post('/operations/cancel', { onRequest: [fastify.authenticate, requireWorkspaceWrite()] }, async (request, reply) => {
        try { return send(reply, { cancelled: await request.workspace.storageOperations.cancelBlocked() }, 'Blocked copies cancelled'); }
        catch (error) { return fail(reply, error); }
    });
    fastify.post('/operations/:operationId/cancel', { onRequest: [fastify.authenticate, requireWorkspaceWrite()] }, async (request, reply) => {
        try { return send(reply, await request.workspace.storageOperations.cancel(request.params.operationId), 'Copy cancelled'); }
        catch (error) {
            if (error.code === 'UNSUPPORTED_CANCEL') error.statusCode = 409;
            if (error.code === 'NOT_FOUND') error.statusCode = 404;
            return fail(reply, error);
        }
    });
    fastify.post('/operations/:operationId/retry', { onRequest: [fastify.authenticate, requireWorkspaceWrite()] }, async (request, reply) => {
        try { return send(reply, await request.workspace.storageOperations.retry(request.params.operationId), 'Operation retried'); }
        catch (error) { return fail(reply, error); }
    });
}
