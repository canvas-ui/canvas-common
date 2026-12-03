'use strict';

import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Who is behind the workspace request being served.
 *
 * The workspace routes enter this context once per request; code deep in the
 * write path (the transaction log) reads it without every caller passing the
 * request down. Work that does not start from a request (connector sync,
 * scheduled jobs) has no actor.
 */
const requests = new AsyncLocalStorage();
const handlers = new AsyncLocalStorage();
const LOCAL_OWNER_EMAIL = 'local@canvas.local';

/** Fastify onRequest hook (callback style, so the handler chain runs inside the context). */
export function enterRequestActor(request, _reply, done) {
    requests.run({ request }, done);
}

/**
 * The caller of the current request, read when asked: authentication fills the
 * request in after the context was entered.
 * @returns {{ by: string, via?: string }|null} by: `user:<email>`, `user:owner`, `agent:<name>` or `share-token`
 */
export function currentActor() {
    const request = requests.getStore()?.request;
    if (!request?.user && !request?.resourceToken) return null;
    const binding = request.resourceToken;
    // A runtime knows its owner only as a local stand-in; a hub names members by e-mail.
    const email = request.principalEmail || (request.user?.email === LOCAL_OWNER_EMAIL ? null : request.user?.email);
    const by = binding?.type === 'agent' ? `agent:${binding.agentName || binding.agentId}`
        : binding?.type === 'workspace' && !request.principalEmail ? 'share-token'
            : `user:${email || 'owner'}`;
    const client = request.client || {};
    const via = [client.appKey && client.appKey !== 'unknown' ? client.appKey : null, client.deviceName || null].filter(Boolean).join('@');
    return via ? { by, via } : { by };
}

/**
 * Run `fn` as one rule or hook file. What it writes is logged with that name,
 * so a reader of the transaction log sees which rule filed a document.
 * @param {string} handler - rule id, or hook file path relative to the hooks folder
 */
export function runAsHandler(handler, fn) {
    return handlers.run({ handler }, fn);
}

/** The rule or hook file whose run is making the current write, or null. */
export function currentHandler() {
    return handlers.getStore()?.handler ?? null;
}
