'use strict';

import { isDeepStrictEqual } from 'node:util';

/**
 * What an agent token may do with a workspace's automation (hooks, rules,
 * scripts and their runs) — pure helpers, no I/O.
 *
 * A JS hook runs inside the workspace process and a rule can relink, move or
 * destroy every document, so the token's `write` permission is not enough.
 * The owner picks a level in workspace.json (`hooks.agentAccess`):
 *
 *   none     no access to hooks, rules, scripts or their runs (default)
 *   read     read hook, rule and script files, runs and pending actions;
 *            explain a document; dry-run a backfill
 *   propose  read, plus add rules that are saved disabled for a user to enable
 *   write    read, plus edit rules, JS hooks and scripts, run, replay and backfill
 *
 * Whatever the level, an agent never decides a pending action and never
 * removes a rule's approval requirement: confirmation belongs to a user.
 * A path-bound agent has no automation access, because rules and the run log
 * span the whole workspace.
 */

export const AGENT_ACCESS_LEVELS = Object.freeze(['none', 'read', 'propose', 'write']);

export function normalizeAgentAccess(value) {
    return AGENT_ACCESS_LEVELS.includes(value) ? value : 'none';
}

const forbidden = (message) => Object.assign(new Error(message), { statusCode: 403 });
const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400 });

/**
 * Why an agent binding may not act at `needed`, or null when it may.
 * @param {string} level - the workspace's `hooks.agentAccess`
 * @param {{ basePath?: string }} binding - the agent's resource binding
 * @param {'read'|'propose'|'write'} needed
 * @returns {string|null}
 */
export function agentAccessDenial(level, binding, needed) {
    if (binding?.basePath && binding.basePath !== '/') {
        return `This agent is bound to ${binding.basePath}; automation spans the whole workspace and is not available to path-bound agents`;
    }
    const granted = normalizeAgentAccess(level);
    if (AGENT_ACCESS_LEVELS.indexOf(granted) >= AGENT_ACCESS_LEVELS.indexOf(needed)) return null;
    return `Agent access to automation is "${granted}" in this workspace; this needs "${needed}". `
        + 'The workspace owner sets it with PUT /workspaces/:id/hooks/settings { "agentAccess": "read" | "propose" | "write" }';
}

function parseRules(content, label) {
    let parsed;
    try { parsed = JSON.parse(content); } catch (error) { throw badRequest(`${label} is not valid JSON: ${error.message}`); }
    const rules = Array.isArray(parsed) ? parsed : parsed?.rules;
    if (!Array.isArray(rules)) throw badRequest(`${label} must contain a rules array`);
    return { parsed, rules };
}

const serialize = (parsed, rules) => `${JSON.stringify(Array.isArray(parsed) ? rules : { ...parsed, rules }, null, 2)}\n`;
const isOpenProposal = (rule) => Boolean(rule?.proposedBy) && rule.enabled === false;
const heldActions = (rule) => new Set((rule?.then || []).filter((action) => action?.approval === true).map((action) => action.action));

function indexById(rules, label) {
    const byId = new Map();
    for (const rule of rules) {
        if (typeof rule?.id !== 'string' || !rule.id) throw badRequest(`Every rule in ${label} needs a string "id"`);
        if (byId.has(rule.id)) throw badRequest(`Duplicate rule id "${rule.id}" in ${label}`);
        byId.set(rule.id, rule);
    }
    return byId;
}

/**
 * Apply the agent's level to a rule file it wants to save.
 *
 * @param {Object} options
 * @param {'propose'|'write'} options.level
 * @param {string|null} options.previous - stored file content, null for a new file
 * @param {string} options.next - content the agent sent (same path encoding as `previous`)
 * @param {string} options.agent - agent name, recorded on proposals
 * @param {string} [options.now]
 * @returns {{ content: string, proposed: string[] }} what to store, and the rule ids held for a user
 */
export function reviewAgentRuleFile({ level, previous, next, agent, now = new Date().toISOString() }) {
    const incoming = parseRules(next, 'The rule file');
    const stored = previous ? parseRules(previous, 'The stored rule file') : { rules: [] };
    const nextById = indexById(incoming.rules, 'the rule file');
    const storedById = new Map(stored.rules.filter((rule) => typeof rule?.id === 'string').map((rule) => [rule.id, rule]));

    for (const [id, before] of storedById) {
        const after = nextById.get(id);
        const needsApproval = before.approval === true;
        const held = heldActions(before);
        if (!after) {
            if (level === 'propose' && !isOpenProposal(before)) {
                throw forbidden(`Rule "${id}" is not an open proposal; at the "propose" level an agent can only remove rules that are still proposals`);
            }
            if (needsApproval || held.size) throw forbidden(`Rule "${id}" requires user approval and cannot be removed by an agent`);
            continue;
        }
        if (needsApproval && after.approval !== true) {
            throw forbidden(`Rule "${id}" requires user approval; an agent cannot remove "approval": true`);
        }
        if (after.approval !== true) {
            const dropped = (after.then || []).find((action) => held.has(action?.action) && action.approval !== true);
            if (dropped) throw forbidden(`The "${dropped.action}" action of rule "${id}" requires user approval; an agent cannot remove "approval": true`);
        }
    }

    if (level !== 'propose') return { content: serialize(incoming.parsed, incoming.rules), proposed: [] };

    const proposed = [];
    const rules = incoming.rules.map((rule) => {
        const before = storedById.get(rule.id);
        if (before && isDeepStrictEqual(before, rule)) return rule;
        if (before && !isOpenProposal(before)) {
            throw forbidden(`Rule "${rule.id}" is not an open proposal and cannot be changed at the "propose" level. Propose the change as a new rule with its own id`);
        }
        proposed.push(rule.id);
        return { ...rule, enabled: false, proposedBy: { agent, at: now } };
    });
    return { content: serialize(incoming.parsed, rules), proposed };
}

/** Rule ids in a stored rule file that an agent may not delete along with the file. */
export function rulesBlockingAgentDelete(previous, level) {
    const { rules } = parseRules(previous, 'The stored rule file');
    return rules
        .filter((rule) => rule?.approval === true || heldActions(rule).size || (level === 'propose' && !isOpenProposal(rule)))
        .map((rule) => rule?.id ?? '?');
}
