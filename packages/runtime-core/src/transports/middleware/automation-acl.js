'use strict';

import { agentAccessDenial } from '../../runtimes/workspace/security/automation-access.js';
import ResponseObject from '../ResponseObject.js';

/**
 * Agent tokens and workspace automation (hooks, rules, scripts, runs).
 *
 * Runs after the workspace ACL middleware, which sets `request.workspace`.
 * The workspace's own `hooks.agentAccess` decides; a workspace that cannot
 * report it grants nothing. Other principals pass through untouched.
 */

function forbidden(reply, message) {
    const response = new ResponseObject().forbidden(message);
    return reply.code(response.statusCode).send(response.getResponse());
}

/** Why the calling agent may not act at `needed`; null for other principals and for permitted agents. */
export function automationDenial(request, needed) {
    if (request.resourceToken?.type !== 'agent') return null;
    return agentAccessDenial(request.workspace?.automationSettings?.agentAccess, request.resourceToken, needed);
}

/** The level granted to the calling agent, or null when the caller is not an agent. */
export function agentAutomationLevel(request) {
    if (request.resourceToken?.type !== 'agent') return null;
    for (const level of ['write', 'propose', 'read']) if (!automationDenial(request, level)) return level;
    return 'none';
}

/**
 * @param {'read'|'propose'|'write'} needed
 * @returns {Function} Fastify hook
 */
export function requireAutomation(needed) {
    return async function automationAccess(request, reply) {
        const denial = automationDenial(request, needed);
        if (denial) return forbidden(reply, denial);
    };
}

/** Confirmation belongs to a user: agents never approve or decline pending actions. */
export async function rejectAgentDecisions(request, reply) {
    if (request.resourceToken?.type === 'agent') {
        return forbidden(reply, 'Pending actions are approved or declined by a user. An agent can read them (GET …/hooks/pending) and notify the user');
    }
}
