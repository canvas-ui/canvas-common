import { treeScopeBase } from '../middleware/tree-scope.js';

// Physical keys and replica plans are workspace-wide, even when the caller
// originally reached one of the files through a virtual folder.
export async function requireStorageScope(request, reply) {
    if (treeScopeBase(request)) return reply.code(403).send({ message: 'Storage operations require a workspace-wide binding' });
}

export async function storageOperationView(workspace, operation) {
    const { id, owner, state, phase, error, plan, setAside } = operation;
    const ownerId = /^workspace-document:(\d+)$/.exec(owner)?.[1];
    const docId = async contentId => {
        if (!contentId) return null;
        const document = await workspace.getByChecksumString(contentId.replace(':', '/')).catch(() => null);
        return document?.id ?? null;
    };
    const conflict = error?.conflict;
    const targets = plan.replicas.filter(r => !conflict || (r.backend === conflict.backend && r.key === conflict.key));
    const policies = [...new Set(targets.flatMap(r => (r.bindings || []).map(b => b.policy)).filter(Boolean))];
    return {
        operationId: id, state, phase, policies, reason: error?.code,
        documentId: ownerId ? Number(ownerId) : await docId(plan.contentId),
        contentId: plan.contentId,
        ...(conflict && {
            conflict: { ...conflict, documentId: await docId(conflict.contentId) },
            recovery: 'After approval, use storage_operation_keep_both with operationId and the conflict backend, key and contentId. The existing file moves to a free sibling key and the incoming file takes its place. Check state and setAside before doing anything else.',
        }),
        ...(setAside?.length && { setAside }),
    };
}
