import crypto from 'node:crypto';
import { documentLinkUrl } from './download.js';
import { youtubeVideoId } from '../fetchers/drivers/video/index.js';
import { explainRule } from './rules.js';
import { classifyDocument, normalizeSchemaId } from '../../db/classifier.js';
import { filedTreePaths } from '../../db/placements.js';
import { parseRulePath } from './rule-paths.js';

// Hard ceiling on one batch; the webui's batch size knob goes up to this.
export const BACKFILL_MAX_LIMIT = 10000;
export const BACKFILL_JOB_LIMIT = 500;

export class BackfillRequestError extends Error {
    constructor(statusCode, message) {
        super(message);
        this.statusCode = statusCode;
    }
}

export function ruleRevision(rule) {
    return crypto.createHash('sha256').update(JSON.stringify(rule)).digest('hex');
}

export function requireBackfillRule(hooks, ruleId) {
    const rule = hooks.findRule(ruleId);
    if (!rule) throw new BackfillRequestError(404, `Rule "${ruleId}" not found`);
    if (rule.when?.eventPathExact !== undefined) {
        throw new BackfillRequestError(400, 'This rule requires the original insert/link destination. Current Context membership cannot reconstruct it; replay an original event instead.');
    }
    return rule;
}

// Discover the same subtree a rule's segment-bounded path matcher accepts.
// Directory membership is node-exact unless recursive is explicitly requested.
export async function discoverBackfillDocuments(workspace, { paths = [], path, ids: candidates, filters, recursive = true, schemas = [], limit = 100, offset = 0 } = {}) {
    const selectorFor = (raw, includeChildren) => {
        const { tree, path } = parseRulePath(raw);
        return tree === 'context' ? { context: path || '/' } : { directory: { tree, path: path || '/', recursive: includeChildren } };
    };
    const scope = { ...(filters && { filters }), ...(candidates && { ids: candidates }) };
    // A request path narrows the union of rule paths, even across trees.
    if (path && paths.length) {
        const batch = await workspace.list({ ...selectorFor(path, true), ...scope, applyCanvasQuerySpec: false, idsOnly: true, limit: 0 });
        if (batch?.error) throw new Error(String(batch.error));
        scope.ids = Array.isArray(batch) ? batch : batch?.data;
        if (!scope.ids?.length) return { docs: [], total: 0, nextOffset: null };
    }
    const selectors = paths.length ? paths.map(raw => selectorFor(raw, recursive)) : [path ? selectorFor(path, true) : {}];
    const featureSets = schemas.length ? schemas.map((key) => [key]) : [null];
    const single = selectors.length * featureSets.length === 1;
    const seen = new Set();
    for (const selector of selectors) {
        for (const features of featureSets) {
            const batch = await workspace.list({
                ...scope, ...selector, ...(features ? { features } : {}),
                applyCanvasQuerySpec: false, order: 'asc',
                // For a union, count unique IDs before paging. Only hydrate
                // the selected page, not every document in every source path.
                idsOnly: !single,
                limit: single ? limit + 1 : 0,
                offset: single ? offset : 0,
            });
            if (batch?.error) throw new Error(String(batch.error));
            const data = Array.isArray(batch) ? batch : batch?.data || [];
            if (single) {
                return {
                    docs: data.slice(0, limit),
                    total: batch.totalCount ?? (data.length <= limit ? offset + data.length : undefined),
                    nextOffset: data.length > limit ? offset + limit : null,
                };
            }
            for (const id of data) seen.add(id);
        }
    }
    const ordered = [...seen].sort((a, b) => a - b);
    const ids = ordered.slice(offset, offset + limit);
    const batch = ids.length ? await workspace.list({ ids, applyCanvasQuerySpec: false, order: 'asc', limit: ids.length }) : [];
    if (batch?.error) throw new Error(String(batch.error));
    return {
        docs: Array.isArray(batch) ? batch : batch?.data || [],
        total: ordered.length,
        nextOffset: offset + limit < ordered.length ? offset + limit : null,
    };
}

// One page of documents through a rule or JS hook. `onResult` sees each
// document as it finishes; `shouldStop` ends the page early between documents.
export function runBackfillBatch(workspace, request, options) {
    return evaluateBatch(workspace, request, options);
}

// A draft never enters the rule registry or the action dispatcher.
export function previewDraft(workspace, rule, { limit, offset }) {
    const event = [rule.when.event].flat()[0];
    return evaluateBatch(workspace, { ruleId: rule.id, event, dryRun: true, limit, offset }, {}, { ...rule, enabled: true });
}

async function evaluateBatch(workspace, { ruleId, hookFile, event = 'document.inserted', schema, path, ids, filters, limit = 100, offset = 0, dryRun = false }, { onResult, shouldStop, revision } = {}, draft) {
    if ((ruleId ? 1 : 0) + (hookFile ? 1 : 0) !== 1) throw new BackfillRequestError(400, 'Pass exactly one of ruleId or hookFile');
    const hooks = workspace.hooks;
    const rule = draft || (ruleId ? requireBackfillRule(hooks, ruleId) : null);

    // Discovery: schema filter from the request, else from the rule's own
    // matcher (short names → full ids via the classifier map — plain prefix
    // concat cannot reach hierarchical ids like data/schema/message/email).
    const ruleSchemas = rule?.when?.schema ? (Array.isArray(rule.when.schema) ? rule.when.schema : [rule.when.schema]) : [];
    const requested = (schema ? [schema] : ruleSchemas).map((s) => normalizeSchemaId(s)).filter(Boolean);

    // Hierarchical expansion against the schema bitmaps actually present:
    // a parent-schema rule ('message') must discover sub-schema docs
    // ('message/email'), mirroring the matcher's segment-bounded semantics.
    let schemas = requested;
    if (requested.length) {
        const available = await workspace.listBitmaps('data/schema/').then((bitmaps) => bitmaps.map((b) => b.key)).catch(() => null);
        if (available) {
            schemas = [...new Set(requested.flatMap((id) => {
                const matches = available.filter((key) => key === id || key.startsWith(`${id}/`));
                return matches.length ? matches : [id];
            }))];
        }
    }

    // A `path` condition scopes discovery to the documents actually filed
    // under those prefixes, so a rule on `/To Read` reaches its own folder
    // however large the index is. Same grammar as the matcher
    // (`parseRulePath`).
    const sourcePaths = rule?.when?.pathExact ?? rule?.when?.path;
    const rulePaths = sourcePaths ? (Array.isArray(sourcePaths) ? sourcePaths : [sourcePaths]) : [];
    let page;
    try {
        page = await discoverBackfillDocuments(workspace, { path, ids, filters, paths: rulePaths, recursive: rule?.when?.pathExact === undefined, schemas, limit, offset });
    } catch (error) {
        throw new Error(`Document discovery failed (workspace active?): ${error.message}`, { cause: error });
    }
    const { docs, nextOffset, total } = page;

    const selected = ids && new Set(ids);
    const results = [];
    let matched = 0;
    let failed = 0;
    for (const document of docs) {
        if (shouldStop?.()) break;
        if (!document?.id || (selected && !selected.has(document.id))) continue;
        // Where the document is filed now stands in for the landing selector
        // of a live event.
        const placements = workspace.listDocumentPlacements(document.id);
        const treePaths = filedTreePaths(await (draft || selected ? placements : placements.catch(() => [])));
        const payload = {
            id: document.id, document, context: null, directory: null, treePaths,
            eventId: crypto.randomUUID(), origin: 'backfill', depth: 0, backfill: true,
        };

        if (dryRun) {
            const explained = rule
                ? explainRule(rule, event, classifyDocument(document, payload))
                : { matched: null, checks: [] }; // JS hooks decide in code
            if (draft) {
                if (!explained.matched) continue;
                const url = documentLinkUrl(document);
                if (draft.then.length === 1 && draft.then[0].action === 'download' && (!url || document.schema === 'data/schema/file')) continue;
                matched++;
                results.push({
                    docId: document.id,
                    title: String(document.data?.title || document.data?.label || document.data?.subject || document.metadata?.filename || url || '#' + document.id).slice(0, 180),
                    videoId: youtubeVideoId(url),
                    folders: Object.entries(treePaths).filter(([tree]) => tree !== 'backends')
                        .flatMap(([tree, paths]) => paths.map(path => tree + ':' + path)),
                });
                continue;
            }
            if (explained.matched) matched++;
            results.push({ docId: document.id, schema: document.schema, matched: explained.matched, checks: explained.checks });
            continue;
        }

        if (revision && revision !== ruleRevision(requireBackfillRule(hooks, ruleId))) {
            throw new Error('Automation changed during the run. Review it again before continuing.');
        }
        const outcome = await hooks.runTargeted(ruleId ? { ruleId } : { hookFile }, event, payload, { trigger: 'backfill' });
        if (outcome.status !== 'skipped') matched++;
        if (outcome.status === 'error') failed++;
        results.push({ docId: document.id, schema: document.schema, ...outcome });
        onResult?.(outcome);
    }

    return {
        target: ruleId ? { ruleId } : { hookFile }, event, dryRun,
        scope: { path, ids, filters, rulePaths, schemas, limit, offset },
        processed: docs.length, total, nextOffset, matched, failed, results,
    };
}
