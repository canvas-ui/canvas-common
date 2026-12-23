'use strict';

import ResponseObject from '../../ResponseObject.js';
import * as arg from '../../mcp/args.js';
import { requireWorkspaceWrite } from '../../middleware/workspace-acl.js';
import Ajv from 'ajv';
import { calendarFilters } from '../../document-dates.js';
import { binaryLimit } from '../../mcp/binary.js';
import { documentQuerySchema, timezoneSchema, dateHelp } from '../../document-query-schema.js';
import { parseSpec } from '@augmentd-labs/canvas-synapsd/src/utils/spec.js';
import { deleteDocumentsInBatches } from '../../../runtimes/workspace/db/bulk-delete.js';
import { parseDocumentId, parseDocumentIdArray } from '../../../utils/documentId.js';
import { parseDocumentIdQuery } from '../../lib/document-id-query.js';
import { stripDeviceFeatureTags } from '../../../utils/device-features.js';
import { parseByteRange, storedSize } from '../../lib/http-range.js';
import { resolveContentType } from '../../lib/mime.js';
import { attachmentDisposition } from '../../lib/content-disposition.js';
import { sandboxActiveContent } from '../../lib/active-content.js';
import { zipStream, ZIP_MAX_BYTES } from '../../lib/zip-stream.js';
import { docEntries, docContentType, resolveDocContent, httpError } from '../../webdav/vfs-shared.js';
import { docName } from '../../../utils/document-names.js';
import { Readable } from 'node:stream';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { normalizeSchemaId } from '../../../runtimes/workspace/db/classifier.js';
import { PREDICATES, listPredicates } from '@augmentd-labs/canvas-synapsd/src/indexes/edges/predicates.js';
import Identity from '@augmentd-labs/canvas-synapsd/src/schemas/core/Identity.js';
import { isEmail, emailListPreview, resolveEmailBody } from '../../../runtimes/workspace/connectors/imap/content.js';

// Human filename for a location URL: basename of the key after scheme://backend/.
function locationFilename(url) {
  if (!url) return null;
  const afterScheme = String(url).replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const slash = afterScheme.indexOf('/');
  const key = slash >= 0 ? afterScheme.slice(slash + 1) : afterScheme;
  const base = key.split('/').filter(Boolean).pop();
  if (!base) return null;
  try { return decodeURIComponent(base); } catch { return base; }
}

// Relation rows only need labels and icon hints. Full bodies are fetched when
// opened, so a contact with hundreds of emails is still a small paged read.
function relationPreview(document) {
  const data = {};
  for (const key of ['title', 'name', 'subject', 'displayName', 'text', 'content', 'uri', 'url', 'label', 'filename', 'platform']) {
    const value = document.data?.[key];
    if (typeof value === 'string') data[key] = value.slice(0, 400);
  }
  return { id: document.id, schema: document.schema, schemaVersion: document.schemaVersion,
    createdAt: document.createdAt, updatedAt: document.updatedAt, data,
    metadata: { contentType: document.metadata?.contentType, filename: document.metadata?.filename },
    // File names often live on a location, not on the document itself. Keep
    // the naming fields so previews use the same label as the full document.
    locations: (document.locations || []).filter(Boolean).map(location => ({
      url: location.url, metadata: { filename: location.metadata?.filename },
    })),
  };
}

// Short-lived, HttpOnly cookie that lets <video>/<audio> stream document bytes
// directly (they can't send an Authorization header). Minted by /content-ticket,
// accepted by /content. Scoped to the workspace's documents path, ~2 min TTL.
const MEDIA_COOKIE = 'cvs_media';
const MEDIA_TICKET_TTL = 3600; // seconds — covers a viewing session (seeks/resumes)

function readCookie(request, name) {
  const raw = request.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const val = part.slice(eq + 1).trim();
    try { return decodeURIComponent(val); } catch { return val; }
  }
  return null;
}

// Named MCP tools keep pages small. REST and explicit ID/count requests
// retain the native query contract, including limit 0 for all IDs.
function prepareListing(args) {
  const options = { ...args.options, ...args };
  if (args.scope === 'workspace' && args.path) return 'Remove scope: workspace to filter by path, or omit path for the whole workspace.';
  for (const key of ['idsOnly', 'countOnly']) {
    if (options[key] !== undefined && typeof options[key] !== 'boolean') return 'Pass ' + key + ' as true or false without quotes.';
  }
  if (options.idsOnly === true || options.countOnly === true) return;
  const limit = options.limit ?? 25;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return 'Use limit 1–100 with offset for summaries, or idsOnly:true with limit:0 for all IDs.';
  args.limit = limit;
}

const newDocument = {
  type: 'object', required: ['schema', 'data'],
  properties: {
    schema: { type: 'string', description: 'Full schema ID, e.g. data/schema/task.' },
    data: { type: 'object', additionalProperties: true, description: 'Fields from schema_get, e.g. {"title":"Review expenses","status":"pending"}.' },
  },
};

export default async function workspaceDocumentRoutes(fastify, _options) {
  // `device/*` is engine-owned: synapsd DERIVES presence from a document's
  // locations. Clients neither assert it nor have it injected on their behalf —
  // we only strip what they should not be sending. Everything else passes
  // through verbatim, including the whole optional `client/*` namespace
  // (client/app/firefox, client/device/os/*, …) which consumers populate, or
  // don't, entirely at their own discretion.
  function enforceClientTags(request, features = []) {
    return stripDeviceFeatureTags(features);
  }

  // Whether a selector addresses a directory tree. The tree's own type wins
  // over the client's treeType hint, so a stale hint (e.g. "backends" sent as
  // a context tree) still resolves; the hint decides only for unknown trees.
  // Only "not found" is swallowed so an unknown tree still produces a clean
  // error from the selector build; any other error propagates.
  function isDirectoryTree(workspace, treeNameOrId, treeType) {
    if (treeNameOrId) {
      try {
        const type = workspace.getTree(treeNameOrId)?.type;
        if (type) return type === 'directory';
      } catch (err) {
        if (!/not found/i.test(err?.message || '')) throw err;
      }
    }
    return treeType !== 'context';
  }

  function resolveContextSelector(workspace, source = {}, fallbackPath = '/') {
    const path = source?.context ?? fallbackPath;
    if (!path) { return null; }
    const treeNameOrId = source?.treeNameOrTreeId ?? null;
    return isDirectoryTree(workspace, treeNameOrId, source?.treeType)
      ? workspace.getDirectoryTreeSelector(path, treeNameOrId)
      : workspace.getContextTreeSelector(path, treeNameOrId);
  }

  // Read scoping mirrors write scoping: a directory tree must land in spec.directory
  // (→ dir: path grammar), NOT spec.context (→ ctx:), otherwise list/search query
  // the wrong tree and return nothing. Returns { context, directory } with exactly
  // one populated. Defaults to the primary directory.
  // A single-document read (by id, by checksum) is scoped only when the caller
  // names a scope: a path-bound agent always does (the binding middleware sets
  // `context`), everyone else reads the whole workspace, like search does. A
  // default of the directory root would hide every document that is only in a
  // backend mirror tree, which search and content reads still return.
  function resolveReadScope(workspace, query) {
    return query?.context != null || query?.treeNameOrTreeId
      ? resolveScopeSelectors(workspace, query, '/')
      : { context: null, directory: null };
  }

  function resolveScopeSelectors(workspace, source = {}, fallbackPath = '/') {
    const path = source?.context ?? fallbackPath;
    const treeNameOrId = source?.treeNameOrTreeId ?? null;
    return isDirectoryTree(workspace, treeNameOrId, source?.treeType)
      ? { context: null, directory: workspace.getDirectoryTreeSelector(path, treeNameOrId) }
      : { context: workspace.getContextTreeSelector(path, treeNameOrId), directory: null };
  }

  function sendLinkResult(reply, result) {
    if (!result || !Array.isArray(result.failed)) {
      return null;
    }

    const failedCount = result.failed.length;
    const successCount = result.successful?.length || 0;
    if (failedCount === 0) {
      return null;
    }

    const message = successCount > 0
      ? `Inserted ${successCount} document(s), ${failedCount} failed`
      : 'Failed to insert documents';
    const responseObject = new ResponseObject().badRequest(message, result);
    return reply.code(responseObject.statusCode).send(responseObject.getResponse());
  }

  // Generic document writes must not target the backends tree — its content
  // mirrors backend storage (populated by sync workers only).
  function rejectBackendsWrite(reply, workspace, selector) {
    if (!selector?.tree) return false;
    let isBackends;
    try {
      isBackends = workspace.getBackendsTree()?.id === workspace.getTree(selector.tree)?.id;
    } catch (_) {
      return false;
    }
    if (!isBackends) return false;
    const responseObject = new ResponseObject().badRequest('The backends tree mirrors the storage backends and only sync changes it: documents cannot be added, filed or removed there. File them in a context or directory tree instead; to clear a stale folder from the backends tree, delete the path (DELETE /workspaces/:id/trees/backends/path/<path>, MCP path_delete).');
    reply.code(responseObject.statusCode).send(responseObject.getResponse());
    return true;
  }

  async function getWorkspaceInstance(request, reply) {
    const identifier = request.params.id;
    const userId = request.user.id;
    const isWorkspaceId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(identifier);
    const workspaceId = isWorkspaceId ? identifier : await fastify.workspaceManager.resolveWorkspaceId(userId, identifier);
    if (!workspaceId) {
      const responseObject = new ResponseObject().notFound(`Workspace with ID ${identifier} not found`);
      reply.code(responseObject.statusCode).send(responseObject.getResponse());
      return null;
    }
    const workspace = await fastify.workspaceManager.getWorkspace(workspaceId, userId);
    if (!workspace) {
      const responseObject = new ResponseObject().notFound(`Workspace with ID ${identifier} not found`);
      reply.code(responseObject.statusCode).send(responseObject.getResponse());
      return null;
    }

    if (!workspace.isActive) {
      const responseObject = new ResponseObject().workspaceNotActive();
      reply.code(responseObject.statusCode).send(responseObject.getResponse());
      return null;
    }

    return workspace;
  }

  function readOptions(workspace, request) {
    const binding = request.resourceToken;
    return binding?.type === 'agent' && binding.basePath && binding.basePath !== '/'
      ? { scope: { directory: { ...workspace.getDirectoryTreeSelector(binding.basePath), recursive: true } } } : {};
  }

  async function withAttachmentIds(workspace, request, document) {
    if (!isEmail(document) || !document.data?.attachments?.length) return document;
    // Match only visible includes targets. A file can be attached under
    // different names across messages, and inline parts need no file ID.
    const files = await workspace.list({
      rel: { p: 'includes', of: document.id }, features: ['data/schema/file'], limit: 0, parse: false,
    }, readOptions(workspace, request));
    if (files.error) throw new Error(files.error);
    const ids = new Map();
    for (const file of files) {
      for (const checksum of file.checksumArray || []) ids.set(checksum, file.id);
    }
    const attachments = document.data.attachments.map(item => {
      const id = ids.get(item.checksum);
      return id && !item.isInline ? { ...item, documentId: id } : item;
    });
    const json = document.toJSON?.() || document;
    return { ...json, data: { ...json.data, attachments } };
  }

  // Authorize every explicitly addressed document before any batch mutation.
  fastify.addHook('preHandler', async (request, reply) => {
    const binding = request.resourceToken;
    if (binding?.type !== 'agent' || !binding.basePath || binding.basePath === '/') return;
    const workspace = await getWorkspaceInstance(request, reply);
    if (!workspace) return reply;
    const scope = readOptions(workspace, request).scope;
    const ids = [request.params?.docId, request.body?.similarTo];
    const body = request.body;
    if (Array.isArray(body)) ids.push(...body);
    if (body?.documentIds) ids.push(...(Array.isArray(body.documentIds) ? body.documentIds : [body.documentIds]));
    for (const doc of [body?.documents || []].flat()) if (doc?.id !== undefined) ids.push(doc.id);
    for (const spec of [body, body?.options, ...(body?.lines || [])]) {
      const relations = Array.isArray(spec?.rel) ? spec.rel : spec?.rel ? [spec.rel] : [];
      for (const rel of relations) ids.push(...(Array.isArray(rel.of) ? rel.of : [rel.of]));
    }
    if (request.params?.hash) {
      const doc = await workspace.getByChecksumString(`${request.params.algo}/${request.params.hash}`);
      if (!doc) return reply.code(404).send(new ResponseObject().notFound('Document not found in the agent bound scope').getResponse());
      ids.push(doc.id);
    }
    for (const id of new Set(ids.filter(value => value !== undefined))) {
      if (!await workspace.has(id, scope)) {
        const response = ['GET', 'HEAD'].includes(request.method)
          ? new ResponseObject().notFound('Document not found in the agent bound scope')
          : new ResponseObject().forbidden('Document is outside the agent bound scope');
        return reply.code(response.statusCode).send(response.getResponse());
      }
    }
  });

  function buildAttributes(query) {
    const { allOf, noneOf, anyOf } = query;
    if (!allOf?.length && !noneOf?.length && !anyOf?.length) return undefined;
    const attrs = {};
    if (allOf?.length) attrs.allOf = allOf;
    if (noneOf?.length) attrs.noneOf = noneOf;
    if (anyOf?.length) attrs.anyOf = anyOf;
    return attrs;
  }

  // ── Shared querystring schema fragments ──────────────────────────────────

  const treeTypeDescription = 'context: bitmap nodes ANDed along the path; linking ticks every node and does not record an explicit filing location. directory: filesystem-like folders with exact membership; recursive queries OR descendant folders.';

  const contextQueryProps = {
    treeNameOrTreeId: { type: 'string' },
    treeType: { type: 'string', enum: ['context', 'directory'], description: treeTypeDescription },
    context: { type: 'string', default: '/' },
  };

  const arrayOfStrings = { type: 'array', items: { type: 'string' }, default: [] };

  const attributesQueryProps = {
    allOf: arrayOfStrings,
    noneOf: arrayOfStrings,
    anyOf: arrayOfStrings,
  };

  const filtersQueryProps = {
    filters: { type: 'array', items: { type: 'string' }, default: [] },
  };

  // Graph-adjacency constraint, one hop from a known document. Repeatable
  // (?rel=mentions:12&rel=!replies-to:34), same sigil trio as features:
  //
  //   mentions:12        anyOf  — documents 12 mentions
  //   +mentions:12       allOf
  //   !mentions:12       noneOf
  //   mentions:12:in     the incoming axis — documents that mention 12
  //
  // DIRECTION IS AN AXIS, never a predicate name (synapsd indexes/edges/
  // predicates.js) — hence the trailing `:in`/`:out` rather than an inverse
  // spelling. Shape errors throw here so a malformed token is a 400, not a
  // silently-wider result set.
  const relQueryProps = {
    rel: { type: 'array', items: { type: 'string' }, default: [] },
  };

  const REL_SIGILS = { '+': 'allOf', '!': 'noneOf', '-': 'noneOf' };

  function parseRelTokens(tokens = []) {
    const parsed = [];
    for (const raw of tokens) {
      const token = String(raw).trim();
      if (!token) continue;
      const op = REL_SIGILS[token[0]] || 'anyOf';
      const body = REL_SIGILS[token[0]] ? token.slice(1) : token;
      const [p, of, dir = 'out'] = body.split(':');
      if (!p || !of) {
        throw new Error(`rel token "${token}" must be "[+|!|-]<predicate>:<documentId>[:in|:out]"`);
      }
      // Checked here so an unknown (or inverse-style) predicate is a 400 rather
      // than a 500 thrown from deep inside the query resolver.
      if (!Object.hasOwn(PREDICATES, p)) {
        throw new Error(`rel token "${token}" uses an unknown predicate. Allowed: ${Object.keys(PREDICATES).join(', ')}`);
      }
      if (dir !== 'in' && dir !== 'out') {
        throw new Error(`rel token "${token}" direction must be 'in' or 'out'`);
      }
      parsed.push({ op, p, of: parseDocumentId(of, `rel token "${token}" document id`), dir });
    }
    return parsed;
  }

  // ── Inline relation grammar in q ──────────────────────────────────────────
  // `@<predicate>:<value>[:in|:out]` inside a text query, negated with a
  // leading `!` or `-`. The value is a document id (`42` / `#42`) or an identity
  // name (`jane`, `"Jane Doe"` — quoted for spaces), resolved against
  // data/schema/identity documents by FTS; several matches union into ONE
  // rel operand (multi-id `of`), AND-ed with the rest of the query.
  //
  // DEFAULT DIRECTION IS THE SUBJECT READING: `@authored-by:jane` means
  // "documents that declare authored-by → jane", which on the engine axis is
  // `in` (scan jane's incoming edges). Every predicate reads naturally this
  // way (document-as-subject convention, indexes/edges/predicates.js) — the
  // raw `?rel=` parameter's anchor-outward default is id-plumbing for the
  // object card, not a grammar for humans. Append `:out` for the mirror
  // ("documents jane points at"). Unknown predicates are NOT stripped — the
  // token stays ordinary search text, so an email address or handle in a
  // query never 400s.
  const INLINE_REL_RE = /(^|\s)([!-]?)@([a-z][a-z-]*):\s*(?![!-]?@[a-z][a-z-]*:)("[^"]*"|[^\s"]+?)(:(in|out))?(?=\s|$)/g;

  function parseInlineRelQuery(query) {
    const tokens = [];
    const text = String(query).replace(INLINE_REL_RE, (match, lead, bang, p, value, _dirGroup, dir) => {
      if (!Object.hasOwn(PREDICATES, p)) { return match; }
      if (value.startsWith('"')) { value = value.slice(1, -1); }
      if (!value) { return lead; }
      tokens.push({ negated: bang !== '', p, value, dir: dir === 'out' ? 'out' : 'in' });
      return lead;
    }).trim();
    return { text, tokens };
  }

  const DOMAIN_RE = /^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+$/u;

  // A token value → anchor document ids. Numeric (with optional `#`) is used
  // as-is; an email address resolves exactly by alias key; a domain resolves
  // to every identity with an address at it or at a subdomain of it (whole
  // labels, so `vub.sk` never catches `vubnovinky.sk`); anything else by FTS
  // over identity documents, whole workspace (an identity is rarely filed in
  // the current context).
  async function resolveRelAnchors(workspace, value) {
    const bare = value.startsWith('#') ? value.slice(1) : value;
    if (/^\d+$/.test(bare)) { return [parseInt(bare, 10)]; }
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      const exact = await workspace.findIdentityByEmail(value).catch(() => null);
      return exact != null ? [exact] : [];
    }
    if (DOMAIN_RE.test(value)) {
      const domain = value.toLowerCase();
      const identities = await workspace.list({
        context: null, directory: null, attributes: { allOf: ['data/schema/identity'] }, limit: 0, applyCanvasQuerySpec: false,
      });
      return (Array.isArray(identities) ? identities : []).filter((doc) => Identity.prototype.emailAddresses.call(doc)
        .some((address) => { const at = String(address).toLowerCase().split('@')[1] || ''; return at === domain || at.endsWith(`.${domain}`); }))
        .map((doc) => doc.id);
    }
    const matches = await workspace.search({
      query: value,
      mode: 'fts',
      context: null,
      directory: null,
      attributes: { allOf: ['data/schema/identity'] },
      idsOnly: true,
      limit: 8,
      applyCanvasQuerySpec: false,
    });
    return Array.isArray(matches) ? matches.filter((id) => Number.isInteger(id)) : [];
  }

  // The same grammar inside a native spec (POST /search): tokens leave the
  // text of `query`, or of each string in a compound line's `queries`, and
  // join `rel`. A positive token that names nobody matches nothing
  // (`ids: []`), never the unconstrained set.
  async function applyInlineRelations(workspace, spec) {
    const strings = typeof spec.query === 'string' ? [spec.query] : Array.isArray(spec.queries) ? spec.queries : null;
    if (!strings) return spec;
    const texts = [];
    const rel = Array.isArray(spec.rel) ? [...spec.rel] : spec.rel ? [spec.rel] : [];
    let changed = false;
    for (const raw of strings) {
      const { text, tokens } = parseInlineRelQuery(raw);
      if (text) texts.push(text);
      if (!tokens.length) continue;
      changed = true;
      for (const token of tokens) {
        const anchors = await resolveRelAnchors(workspace, token.value);
        if (anchors.length === 0) {
          if (token.negated) continue;
          return { ...spec, ids: [] };
        }
        rel.push({ op: token.negated ? 'noneOf' : 'allOf', p: token.p, of: anchors, dir: token.dir });
      }
    }
    if (!changed) return spec;
    const next = { ...spec, rel };
    if (typeof spec.query === 'string') { if (texts.length) next.query = texts[0]; else delete next.query; }
    else if (texts.length) next.queries = texts; else delete next.queries;
    return next;
  }

  const paginationQueryProps = {
    limit: { type: 'integer', default: 200 },
    offset: { type: 'integer' },
    page: { type: 'integer' },
    // Document lists default to newest first; search results stay ranked.
    order: { type: 'string', enum: ['asc', 'desc'], default: 'desc' },
    // Sort a listing by a named timeline (e.g. 'content' = EXIF capture date,
    // 'crud:created'/'crud:updated'); order applies to the timeline value.
    // Docs with no value on that timeline trail the sorted ones. List-only —
    // search results stay relevance-ranked.
    sortBy: { type: 'string' },
  };

  const documentQueryProps = {
    ...contextQueryProps,
    ...attributesQueryProps,
    ...filtersQueryProps,
    ...relQueryProps,
    ...paginationQueryProps,
    // q may repeat (?q=car&q=red): a stack of text queries that AND-narrow
    // each other (stateless refinement). Single q == ordinary search.
    q: { type: ['string', 'array'], items: { type: 'string' } },
    search: { type: 'string' },
    mode: { type: 'string', enum: ['fts', 'vector', 'hybrid'] },
    // Search text grammar: bare words match in any order (all required,
    // widening to any when nothing matches every word); a double-quoted
    // segment is a verbatim phrase; a leading - or ! excludes a word or
    // phrase. 'exact' treats the whole text as one phrase. Any phrase ranks
    // on FTS alone.
    match: { type: 'string', enum: ['any', 'exact'] },
    // Optional cosine-distance floor for the dense side of vector/hybrid
    // search — drops weak (far) kNN hits before fusion. 0..2 (0 = identical).
    minDistance: { type: 'number' },
    maxDistance: { type: 'number' },
    // Calibration aid: attach raw (unfloored) image kNN cosine distances for
    // the query to the response (`.debug.imageDistances`), to pick a floor.
    debug: { type: 'boolean' },
    // How many raw image distances to attach when debug is on. The top-25
    // neighbours of any query cluster tightly, so calibrating a relevance
    // floor needs a deeper window than the default.
    debugLimit: { type: 'integer', minimum: 1, maximum: 500 },
    // 'workspace' drops the path bucket entirely → list every document in
    // the DB (synapsd default). 'path' (default) scopes to context/tree.
    scope: { type: 'string', enum: ['path', 'workspace'], default: 'path' },
    // Literal id-set constraint (may repeat: ?ids=1&ids=2) — ANDs into the
    // structured scope. The external-producer seam: a lens/camera refine
    // sends its kNN survivors here. NO default — [] means "match nothing"
    // in synapsd, so absent must stay absent.
    ids: { type: 'array', items: { type: 'integer', minimum: 1 } },
    // Return document ids instead of documents — the cheap read a client
    // uses to check whether a cached result set is still current.
    idsOnly: { type: 'boolean', default: false },
    // When false, do NOT fold a canvas leaf's stored querySpec into the
    // read — the client is driving the filters itself (live canvas filter
    // preview via the toolbox). Default true = normal canvas behavior.
    applyCanvasSpec: { type: 'boolean', default: true },
    // Subtract descendant matches from the context path's bitmap intersection.
    // This cannot recover where a document was explicitly filed.
    currentPathOnly: { type: 'boolean', default: false, description: 'Subtract descendant matches from context membership. Does not identify explicit filing locations or preserve parent-link history.' },
  };

  // All server-side selection semantics live here: list and purge must agree.
  async function resolveDocumentSelection(workspace, query, reply) {
    // Whole-workspace scope = no path selector. Backend mirrors live in their
    // own tree (linkContextRoot:false), so root/context queries never see
    // them unless a user filed them somewhere.
    const scoped = query.scope === 'workspace' || query.layerId
      ? { context: null, directory: null }
      : resolveScopeSelectors(workspace, query, '/');
    const ctxSelector = scoped.context && query.currentPathOnly ? { ...scoped.context, currentPathOnly: true } : scoped.context;
    const dirSelector = scoped.directory;

    // Collect the (possibly stacked) text queries. `q` may be a string or an
    // array (repeated param); `search` is the single-term form the CLI sends.
    const rawQ = query.q;
    const rawQueries = (Array.isArray(rawQ) ? rawQ : (rawQ ? [rawQ] : []))
      .concat(query.search ? [query.search] : [])
      .filter((s) => typeof s === 'string' && s.trim().length > 0);

    // A malformed rel token is a caller bug, like an unknown filter — 400 it
    // instead of letting the generic catch report a 500.
    let relFilters;
    try { relFilters = parseRelTokens(query.rel); }
    catch (e) { const r = new ResponseObject().badRequest(e.message); reply.code(r.statusCode).send(r.getResponse()); return null; }

    // Inline `@predicate:value` tokens: strip them from the text, resolve
    // values to anchor ids, fold into the rel filters. A POSITIVE token that
    // resolves to no identity short-circuits to an empty result — running
    // without the constraint would silently widen. A NEGATED one that
    // resolves to nothing excludes nothing, so it is simply dropped.
    const queries = [];
    let queryIds = query.ids ?? null;
    let hasIdQuery = false;
    for (const q of rawQueries) {
      if (query.layerId) { queries.push(q); continue; }
      let idQuery;
      try { idQuery = parseDocumentIdQuery(q); }
      catch (e) { const r = new ResponseObject().badRequest(e.message); reply.code(r.statusCode).send(r.getResponse()); return null; }
      for (const id of idQuery.ids) {
        hasIdQuery = true;
        queryIds = queryIds === null ? [id] : queryIds.filter(existing => existing === id);
      }
      const { text, tokens } = parseInlineRelQuery(idQuery.text);
      if (text) { queries.push(text); }
      for (const token of tokens) {
        const anchors = await resolveRelAnchors(workspace, token.value);
        if (anchors.length === 0) {
          if (token.negated) { continue; }
          return { documents: Object.assign([], { count: 0, totalCount: 0 }), ctxSelector, dirSelector, isSearch: true, spec: {} };
        }
        relFilters.push({ op: token.negated ? 'noneOf' : 'allOf', p: token.p, of: anchors, dir: token.dir });
      }
    }
    const isSearch = queries.length > 0 || hasIdQuery;

    const spec = {
      context: ctxSelector,
      // Directory membership is node-exact (docs tick only their leaf node),
      // so a folder listing stays exact but a search must scope to the whole
      // subtree — otherwise searching the backends/directory tree at an
      // ancestor folder matches nothing.
      directory: isSearch && dirSelector ? { ...dirSelector, recursive: true } : dirSelector,
      attributes: buildAttributes(query),
      filters: query.filters,
      ...(relFilters.length ? { rel: relFilters } : {}),
      ...(queryIds !== null ? { ids: queryIds } : {}),
      limit: query.limit,
      offset: query.offset,
      page: query.page,
      order: query.order,
      sortBy: query.sortBy,
      idsOnly: query.idsOnly,
      // Client-driven canvas preview opts out of stored-querySpec folding.
      applyCanvasQuerySpec: query.applyCanvasSpec,
    };

    if (query.layerId) {
      const tree = workspace.getTree(query.treeNameOrTreeId);
      const layer = tree.getLayerById(query.layerId) || tree.getLayer(query.layerId);
      if (!layer) {
        const r = new ResponseObject().notFound(`Layer not found: ${query.layerId}`);
        reply.code(r.statusCode).send(r.getResponse()); return null;
      }
      spec.attributes = { ...spec.attributes, allOf: [`context/${tree.id}/${layer.id}`, ...(spec.attributes?.allOf || [])] };
      spec.applyCanvasQuerySpec = false;
    }

    const { minDistance, maxDistance } = query;
    let documents;
    if (queries.length > 1) {
      // Stacked queries → stateless multi-query refinement (AND-narrow, last ranks).
      documents = await workspace.searchRefined(queries, spec, {
        ...readOptions(workspace, reply.request),
        limit: query.limit,
        offset: query.offset,
        mode: query.mode,
        match: query.match,
        minDistance,
        maxDistance,
        debug: query.debug,
        debugLimit: query.debugLimit,
      });
    } else if (queries.length === 1) {
      documents = await workspace.search({ query: queries[0], mode: query.mode, match: query.match, minDistance, maxDistance, debug: query.debug, debugLimit: query.debugLimit, ...spec }, readOptions(workspace, reply.request));
    } else {
      documents = await workspace.list(spec, readOptions(workspace, reply.request));
    }
    return { documents, ctxSelector, dirSelector, spec, isSearch };
  }

  // ── List documents ──────────────────────────────────────────────────────

  fastify.get('/', {
    onRequest: [fastify.authenticate],
    config: { mcp: {
      name: 'document_list', prepare: prepareListing, summarize: true,
      description: 'List compact summaries under one tree path (document_get for details, nextOffset for more), newest first, or search them by text when query is given. This is the simple search: one path, optional text, optional feature and date filters. Use document_find when you need several paths, relations, counts or a directory tree with exact folder membership.',
      args: {
        ...arg.workspace, ...arg.documentPath,
        q: { name: 'query', description: 'Search text. Words match in any order; "double quotes" match a phrase; a leading - excludes a word. Omit to list everything under the path.' },
        match: { description: 'exact treats the whole query as one phrase. Default any.' },
        allOf: { description: 'Feature keys a document must have all of, e.g. data/schema/note, tag/finance, data/mime/application/pdf.' },
        anyOf: { description: 'Feature keys of which a document must have at least one.' },
        noneOf: { description: 'Feature keys a document must not have.' },
        filters: { description: 'Timeline filters, e.g. t:content:2026-10-01..2026-10-31 or t:crud:updated:thisWeek. ' + dateHelp },
        scope: { description: 'workspace ignores path and covers every document in the workspace. Default path.' },
        sortBy: { description: 'Timeline to sort a listing by, e.g. content, crud:created, crud:updated. Text search results stay ranked by relevance.' },
        limit: { description: 'Page size 1–100, default 25. With idsOnly, 0 returns all IDs.' },
        idsOnly: { description: 'Return document ids instead of full documents.' },
      },
      only: ['context', 'treeNameOrTreeId', 'treeType', 'q', 'match', 'allOf', 'anyOf', 'noneOf', 'filters', 'timezone', 'scope', 'sortBy', 'order', 'limit', 'offset', 'idsOnly'],
    } },
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      querystring: {
        type: 'object',
        properties: {
          ...documentQueryProps,
          timezone: timezoneSchema,
        },
      },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;

      try {
        request.query.filters = request.query.filters.map(calendarFilters(request.query.timezone));
      } catch (error) {
        return reply.code(400).send(new ResponseObject().badRequest(error.message).getResponse());
      }
      const selection = await resolveDocumentSelection(workspace, request.query, reply);
      if (!selection) return reply;
      const { documents, isSearch } = selection;

      if (documents.error) {
        fastify.log.error(`SynapsD error: ${documents.error}`);
        const responseObject = new ResponseObject().error(`Failed to ${isSearch ? 'search' : 'list'} documents due to a database error.`, documents.error);
        return reply.code(responseObject.statusCode).send(responseObject.getResponse());
      }

      const responseObject = new ResponseObject().found(documents.map(emailListPreview), isSearch ? 'Search results retrieved successfully' : 'Documents retrieved successfully', 200, documents.count, documents.totalCount);
      // Arrays lose non-index props in JSON — lift the calibration debug across.
      if (documents.debug) { responseObject.debug = documents.debug; }
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const responseObject = ResponseObject.fromError(error, 'Failed to list documents');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    }
  });

  // Convert named tree tokens to native selectors before parsing. Keep
  // negated tokens in the exclusion bucket, including inside compound lines.
  function resolvePathSelectors(workspace, spec) {
    if (!spec.paths) return null;
    const paths = Array.isArray(spec.paths) ? { in: spec.paths } : spec.paths;
    const resolved = { in: [], not: [] };
    for (const bucket of ['in', 'not']) {
      for (let entry of paths[bucket] || []) {
        let destination = bucket;
        if (typeof entry === 'string') {
          const match = /^([!+-]?)\s*([^/:]+):(\/.*)$/.exec(entry.trim());
          if (match && !['ctx', 'dir'].includes(match[2])) {
            if (match[1] === '!' || match[1] === '-') destination = 'not';
            entry = { tree: match[2], path: match[3] };
          }
        }
        if (entry?.tree) {
          let tree;
          try {
            tree = workspace.getTree(entry.tree);
          } catch (error) {
            if (!/not found/i.test(error?.message || '')) throw error;
          }
          if (!tree) return `Unknown tree "${entry.tree}" in paths. Use tree_list, then pass a selector such as {"tree":"backends","path":"/imap","recursive":true}.`;
          if (entry.type && entry.type !== tree.type) return `Tree "${entry.tree}" requires type "${tree.type}".`;
          entry = { ...entry, tree: tree.id, type: tree.type };
        }
        resolved[destination].push(entry);
      }
    }
    spec.paths = resolved;
    return null;
  }

  // One JSON read contract for native specs, text queries and compound lines.
  // Reject unknown fields instead of letting Fastify remove a query constraint.
  const queryValidator = new Ajv({ coerceTypes: false, removeAdditional: false, strict: false });
  fastify.post('/search', {
    onRequest: [fastify.authenticate],
    config: { mcp: {
      name: 'document_find', prepare: prepareListing, summarize: true,
      description: 'Find documents with a structured query. Supply workspace and put filters at the top level, e.g. {"workspace":"work","context":"/Projects","features":["data/schema/task"],"idsOnly":true}. Combine query, context, directory or paths with features, timeline filters, relations (rel) and ids. Workspace alone selects all accessible documents. Set countOnly for a count or idsOnly for ids without loading documents. Summaries default to 25 hits (max 100). Use nextOffset as offset and document_get for details. Use attachmentEmailDate to find files by parent email date. hasMore indicates another page. fieldsTruncated marks shortened summaries on the page and individual hits. For one path use document_list.',
      args: {
        ...arg.workspace,
        limit: { description: 'Summary page size 1–100, default 25. With idsOnly, 0 returns all IDs.' },
        rel: { description: 'Relation anchor(s), e.g. {"p":"includes","of":[1001,1002]} for attachments of two emails. Use dir:"in" for parents.' },
        paths: { description: 'Union paths like ["ctx:/Work","dir:/Inbox","backends:/imap/account/inbox"] or use {"in":["ctx:/Work"],"not":["ctx:/Done"]}. Named directories match exactly. For descendants use [{"tree":"backends","path":"/imap","recursive":true}]. Other filter groups intersect.' },
      },
    } },
    validatorCompiler: ({ schema }) => queryValidator.compile(schema),
    schema: {
      description: 'Query workspace documents with the native Synapsd spec: bitmap paths/features/timelines/relations, text ranking, IDs or countOnly. Empty spec selects the workspace. Compound lines intersect the shared spec, then combine by op. query accepts inline @predicate:value tokens (an id, e-mail address or identity name; :out reverses the direction). PDF MIME matches attachments; use includes relations to select their emails.',
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      body: documentQuerySchema,
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;
      const { lines: rawLines, op, timezone, attachmentEmailDate, ...rawSpec } = request.body;
      const unknownTree = [rawSpec, ...(rawLines || [])].map(part => resolvePathSelectors(workspace, part)).find(Boolean);
      if (unknownTree) return reply.code(400).send(new ResponseObject().badRequest(unknownTree).getResponse());
      let parentFilter;
      try {
        const normalize = calendarFilters(timezone);
        for (const part of [rawSpec, ...(rawLines || [])]) {
          if (part.filters) part.filters = part.filters.map(normalize);
        }
        if (attachmentEmailDate) parentFilter = normalize('t:content:' + attachmentEmailDate);
        parseSpec(rawSpec);
        for (const line of rawLines || []) parseSpec(line);
      } catch (error) {
        return reply.code(400).send(new ResponseObject().badRequest(error.message).getResponse());
      }
      const spec = await applyInlineRelations(workspace, rawSpec);
      const lines = rawLines ? await Promise.all(rawLines.map((line) => applyInlineRelations(workspace, line))) : rawLines;
      const { scope } = readOptions(workspace, request);
      if (parentFilter) {
        const parents = await workspace.list({
          features: ['data/schema/message/email'], filters: [parentFilter], idsOnly: true, limit: 0,
        }, { scope });
        if (parents.error) throw new Error(parents.error);
        if (!parents.length) spec.ids = [];
        else {
          const rel = spec.rel ?? spec.options?.rel ?? [];
          spec.rel = [...[rel].flat(), { p: 'includes', of: [...parents], op: 'allOf' }];
        }
      }
      const documents = lines
        ? await workspace.searchCompound(lines, spec, { op, scope })
        : spec.query !== undefined ? await workspace.search(spec, { scope }) : await workspace.list(spec, { scope });

      if (documents.error) {
        fastify.log.error(`SynapsD error: ${documents.error}`);
        const responseObject = new ResponseObject().error('Failed to search documents due to a database error.', documents.error);
        return reply.code(responseObject.statusCode).send(responseObject.getResponse());
      }

      const responseObject = new ResponseObject().found(documents.map(emailListPreview), 'Search results retrieved successfully', 200, documents.count, documents.totalCount);
      // Arrays lose non-index props in JSON — lift per-line counts across.
      if (documents.lines) { responseObject.lines = documents.lines; }
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const responseObject = ResponseObject.fromError(error, 'Failed to search documents');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    }
  });

  // ── Search by image ──────────────────────────────────────────────────────
  // kNN over the joint image space. Two query sources: `image` (base64 or data
  // URI — an EPHEMERAL query image: camera frame, upload; embedded via inferd,
  // never stored or indexed) or `similarTo` (an indexed document id — its
  // stored vector is reused, no bytes on the wire). Composes with the usual
  // structured scope, so a 2 FPS camera loop arrives pre-filtered by the
  // active context path. Results are best-first in kNN order; `debug` attaches
  // per-hit cosine distances for floor calibration.

  const IMAGE_QUERY_MAX_BYTES = 32 * 1024 * 1024; // decoded; matches bodyLimit ballpark

  fastify.post('/search/image', {
    onRequest: [fastify.authenticate],
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          image: { type: 'string' },        // base64 or data:image/...;base64,
          contentType: { type: 'string' },
          similarTo: { type: 'integer', minimum: 1 },
          // Optional text: switches to fused mode — the image becomes a vector
          // leg RRF-merged with the full text pipeline, so notes surface too.
          q: { type: 'string' },
          ...contextQueryProps,
          ...attributesQueryProps,
          ...filtersQueryProps,
          limit: { type: 'integer', default: 25 },
          offset: { type: 'integer' },
          minDistance: { type: 'number' },
          maxDistance: { type: 'number' },
          debug: { type: 'boolean', default: false },
          idsOnly: { type: 'boolean', default: false },
          applyCanvasQuerySpec: { type: 'boolean' },
          scope: { type: 'string', enum: ['path', 'workspace'], default: 'workspace' },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;

      const body = request.body;
      if (!body.image && !body.similarTo) {
        const responseObject = new ResponseObject().badRequest('Image search requires `image` (base64) or `similarTo` (document id)');
        return reply.code(responseObject.statusCode).send(responseObject.getResponse());
      }

      let imageBytes = null;
      let contentType = body.contentType || null;
      if (body.image) {
        let b64 = body.image;
        const dataUri = b64.match(/^data:([^;,]+);base64,(.*)$/s);
        if (dataUri) { contentType = contentType || dataUri[1]; b64 = dataUri[2]; }
        try { imageBytes = Buffer.from(b64, 'base64'); } catch { imageBytes = null; }
        if (!imageBytes || imageBytes.length === 0) {
          const responseObject = new ResponseObject().badRequest('`image` is not valid base64');
          return reply.code(responseObject.statusCode).send(responseObject.getResponse());
        }
        if (imageBytes.length > IMAGE_QUERY_MAX_BYTES) {
          const responseObject = new ResponseObject().badRequest(`query image exceeds ${IMAGE_QUERY_MAX_BYTES} bytes`);
          return reply.code(responseObject.statusCode).send(responseObject.getResponse());
        }
      }

      // Default scope is the whole workspace: photos usually live in backend
      // mirrors, not under the current context path. 'path' opts back in.
      const { context: ctxSelector, directory: dirSelector } = body.scope === 'workspace'
        ? { context: null, directory: null }
        : resolveScopeSelectors(workspace, body, '/');

      const documents = await workspace.searchByImage({
        authorizationScope: readOptions(workspace, request).scope,
        imageBytes,
        contentType,
        similarTo: body.similarTo ?? null,
        text: body.q ?? null,
        spec: {
          context: ctxSelector,
          directory: dirSelector ? { ...dirSelector, recursive: true } : dirSelector,
          attributes: buildAttributes(body),
          filters: body.filters,
          applyCanvasQuerySpec: body.applyCanvasQuerySpec,
        },
        limit: body.limit,
        offset: body.offset,
        minDistance: body.minDistance,
        maxDistance: body.maxDistance,
        debug: body.debug,
        idsOnly: body.idsOnly,
      });

      if (documents.error) {
        fastify.log.error(`SynapsD error: ${documents.error}`);
        const responseObject = new ResponseObject().error('Failed to search by image.', documents.error);
        return reply.code(responseObject.statusCode).send(responseObject.getResponse());
      }

      const responseObject = new ResponseObject().found(documents, 'Image search results retrieved successfully', 200, documents.count, documents.totalCount);
      if (documents.debug) { responseObject.debug = documents.debug; }
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const responseObject = ResponseObject.fromError(error, 'Failed to search by image');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    }
  });

  // ── Insert documents ────────────────────────────────────────────────────

  // Cross-workspace copy is a source READ and destination WRITE. Resource-bound
  // tokens cannot authorize a second workspace with their owner's identity.
  fastify.post('/copy-to-workspace', {
    onRequest: [fastify.authenticate],
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      body: { type: 'object', required: ['documentId', 'destination', 'context', 'operationId'], properties: {
        documentId: { type: 'integer', minimum: 1 }, destination: { type: 'string', minLength: 1 },
        context: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string', pattern: '^/' } },
        treeType: { type: 'string', enum: ['context', 'directory'], default: 'directory' },
        treeNameOrTreeId: { type: 'string' }, operationId: { type: 'string', minLength: 1, maxLength: 100 },
      } },
    },
  }, async (request, reply) => {
    try {
      if (request.resourceToken) {
        const response = new ResponseObject().forbidden('Workspace copies require a user account with access to both workspaces');
        return reply.code(response.statusCode).send(response.getResponse());
      }
      const source = await getWorkspaceInstance(request, reply);
      if (!source) return reply;
      const destination = await getWorkspaceInstance({ ...request, params: { id: request.body.destination }, user: request.user }, reply);
      if (!destination) return reply;
      const access = await fastify.workspaceManager.resolveWorkspaceAccess(destination.id, request.user.id);
      if (!access || (!access.isOwner && !access.permissions.includes('write'))) {
        const response = new ResponseObject().forbidden('Write access to the destination workspace is required');
        return reply.code(response.statusCode).send(response.getResponse());
      }
      if (source.id === destination.id) {
        const response = new ResponseObject().badRequest('Choose a different workspace; use Link to for paths in this workspace');
        return reply.code(response.statusCode).send(response.getResponse());
      }
      const spec = resolveScopeSelectors(destination, request.body);
      if (spec.directory && rejectBackendsWrite(reply, destination, spec.directory)) return reply;
      const result = await fastify.workspaceManager.copyDocument({ source, destination, documentId: request.body.documentId, spec, operationId: request.body.operationId, userId: request.user.id });
      const response = new ResponseObject().created(result, 'Document copied');
      return reply.code(response.statusCode).send(response.getResponse());
    } catch (error) {
      const response = ResponseObject.fromError(error, 'Workspace copy failed');
      return reply.code(response.statusCode).send(response.getResponse());
    }
  });

  fastify.post('/', {
    onRequest: [fastify.authenticateClient],
    config: { mcp: [
      {
        name: 'document_add',
        prepare: ({ documents }) => {
          const items = Array.isArray(documents) ? documents : [documents];
          if (items.some(item => item?.id !== undefined)) return 'Use document_update for an existing id or document_link to file it. document_add takes {schema, data} without id.';
        },
        description: 'Add new documents (notes, links, tasks and other typed documents) to a workspace and file them under a tree path. Each document is { schema, data }, where schema is a full id such as data/schema/note and data holds the fields of that type; schema_get lists them. A document whose content already exists is not duplicated: the existing one is filed under the path. To file documents that already exist by id, use document_link. Before filing under a path you have not checked yet, read its instructions with path_get.',
        args: {
          ...arg.workspace, ...arg.documentPath,
          documents: { schema: { oneOf: [newDocument, { type: 'array', minItems: 1, items: newDocument }] }, description: 'One document or an array of documents, each { schema, data }, e.g. { "schema": "data/schema/note", "data": { "title": "Shopping", "content": "milk" } }.' },
          features: { description: 'Extra feature keys to set on every added document, e.g. tag/finance.' },
        },
        only: ['documents', 'context', 'treeNameOrTreeId', 'treeType', 'features', 'createPath', 'returnDetails'],
        required: ['documents'],
      },
      {
        name: 'document_link',
        description: 'File existing documents under a tree path by id, without changing their content. In a context tree, linking to /a/b makes the document a member of both a and b. Linking does not remove a document from the paths it is already in; for a virtual move, verify the new membership before document_unlink on the old path. To move stored bytes within one backend, look up objects/rename with api_route_list. Before filing under a path you have not checked yet, read its instructions with path_get.',
        args: { ...arg.workspace, ...arg.documentPath },
        only: ['documentIds', 'context', 'treeNameOrTreeId', 'treeType', 'createPath'],
        required: ['documentIds', 'context'],
      },
    ] },
    schema: {
      description: 'Insert documents or link existing IDs into destination paths. Fetch /schemas/data/schema/<type> for required fields and examples. Missing paths are created by default; set createPath false to require existing destinations. Validation failures return INVALID_DOCUMENT with field paths.',
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      body: {
        oneOf: [
          {
            type: 'object',
            properties: {
              treeNameOrTreeId: { type: 'string' },
              treeType: { type: 'string', enum: ['context', 'directory'], description: treeTypeDescription },
              // A single path, or an array of paths to insert the same docs into
              // multiple tree paths in ONE op (one embed, all memberships). Use a
              // type union (not oneOf) — Fastify array-coercion makes a string
              // satisfy both oneOf branches → ambiguous → 400.
              context: { type: ['string', 'array'], items: { type: 'string' } },
              features: { type: 'array', items: { type: 'string' } },
              createPath: { type: 'boolean', description: 'Create missing destination paths (default true). False requires every path to exist; returns 404 without inserting when one is missing. Never falls back to root.' },
              returnDetails: { type: 'boolean', description: 'For documents, return one {id, created, status: created|existing|updated} result per input instead of IDs. Computed during the write, including checksum and in-batch deduplication. Use document_link for existing IDs.' },
              documents: { oneOf: [{ type: 'object' }, { type: 'array' }] },
              documentIds: {
                description: 'Link existing IDs without changing document content, dates, checksums or versions. Every ID must be accessible within an agent token’s bound context. Returns successful and failed items; thread roots also file their replies.',
                anyOf: [
                  { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }] }, minItems: 1 },
                  { type: 'string' },
                  { type: 'number' },
                ],
              },
            },
            anyOf: [{ required: ['documents'] }, { required: ['documentIds'] }],
          },
          {
            type: 'array',
            items: { anyOf: [{ type: 'string' }, { type: 'number' }] },
            minItems: 1,
          },
        ],
      },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;

      const isTopLevelArray = Array.isArray(request.body);
      const { context, directory } = resolveScopeSelectors(workspace, request.body);
      if (directory && rejectBackendsWrite(reply, workspace, directory)) return reply;
      const features = isTopLevelArray ? [] : (request.body.features || []);
      const enforcedFeatures = enforceClientTags(request, features);

      const treeSpec = {
        context, directory,
        features: enforcedFeatures,
        createPath: isTopLevelArray ? true : request.body.createPath,
        returnDetails: !isTopLevelArray && request.body.returnDetails === true,
      };

      let documents;
      const linkExisting = async rawIds => {
        const ids = parseDocumentIdArray(rawIds, 'Document ID array');
        return workspace.linkMany(ids, treeSpec);
      };
      if (isTopLevelArray) {
        documents = await linkExisting(request.body);
      } else if (request.body.documentIds) {
        const ids = Array.isArray(request.body.documentIds) ? request.body.documentIds : [request.body.documentIds];
        documents = await linkExisting(ids);
      } else if (request.body.documents) {
        const docs = Array.isArray(request.body.documents) ? request.body.documents : [request.body.documents];
        documents = await workspace.putMany(docs, treeSpec);
      } else {
        const responseObject = new ResponseObject().badRequest('Body must include either "documents" or "documentIds", or be an array of IDs');
        return reply.code(responseObject.statusCode).send(responseObject.getResponse());
      }

      const linkErrorResponse = sendLinkResult(reply, documents);
      if (linkErrorResponse) return linkErrorResponse;

      const responseObject = new ResponseObject().created(documents, isTopLevelArray || request.body.documentIds ? 'Documents linked successfully' : 'Documents stored successfully');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    } catch (error) {
      fastify.log.error(error);
      // Same mapping as PUT: naming an id that is gone is a 404, not a fault.
      const responseObject = ResponseObject.fromError(error, 'Failed to insert documents');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    }
  });

  // The editor owns the unsaved scene, undo history, checksum and PNG export.
  // Suggestions are transient, like a collaborator pointing at the canvas.
  const coordinate = { type: 'number', minimum: -100000, maximum: 100000 };
  const extent = { type: 'number', minimum: -4000, maximum: 4000 };
  fastify.post('/:docId/drawing/suggestions', {
    onRequest: [fastify.authenticateClient, requireWorkspaceWrite()],
    config: { mcp: {
      name: 'drawing_suggest',
      description: 'Send editable Excalidraw shapes to open editors of a saved Canvas drawing. Read document_get data.scene for saved coordinates. Unsaved strokes are private. The user inserts or dismisses the batch and saves. No delivery when closed, no automatic save. Send one batch at a time.',
      args: { ...arg.workspace, ...arg.document },
    } },
    schema: {
      params: { type: 'object', required: ['id', 'docId'], properties: { id: { type: 'string' }, docId: { type: 'integer', minimum: 1 } } },
      body: { type: 'object', required: ['shapes'], additionalProperties: false, properties: {
        shapes: { type: 'array', minItems: 1, maxItems: 50,
          description: 'Scene pixels. Boxes default to 160 by 80 with optional text label. Text needs text. For arrows and lines width and height are signed offsets to the endpoint.',
          items: { type: 'object', additionalProperties: false, required: ['type', 'x', 'y'], properties: {
            type: { type: 'string', enum: ['rectangle', 'ellipse', 'diamond', 'text', 'arrow', 'line'] },
            x: coordinate, y: coordinate, width: extent, height: extent,
            text: { type: 'string', minLength: 1, maxLength: 500 },
            strokeColor: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
          } },
        },
      } },
    },
  }, async (request, reply) => {
    const { workspace, body: { shapes }, params: { docId } } = request;
    const drawing = await workspace.get(docId);
    if (drawing?.schema !== 'data/schema/drawing') {
      return reply.code(404).send(new ResponseObject().notFound('Use the documentId of a saved data/schema/drawing document').getResponse());
    }
    for (const [i, shape] of shapes.entries()) {
      const { type, width = 160, height = 80 } = shape;
      const invalid = type === 'text' ? !shape.text?.trim()
        : ['arrow', 'line'].includes(type) ? !width && !height : width <= 0 || height <= 0;
      if (invalid) return reply.code(400).send(new ResponseObject().badRequest(
        `shapes[${i}] needs nonempty text for text, positive dimensions for boxes or a nonzero offset for lines and arrows`,
      ).getResponse());
    }
    workspace.emit('drawing.suggested', { workspaceId: workspace.id, workspaceName: workspace.name, documentId: docId, shapes });
    return new ResponseObject().success({ documentId: docId, count: shapes.length, saved: false }, 'Broadcast to open editors. Delivery and insertion are not confirmed.').getResponse();
  });

  // ── Get document by ID (by-id route) ────────────────────────────────────

  fastify.get('/by-id/:docId', {
    onRequest: [fastify.authenticate],
    schema: {
      params: { type: 'object', required: ['id', 'docId'], properties: { id: { type: 'string' }, docId: { type: 'number' } } },
      querystring: {
        type: 'object',
        properties: { ...contextQueryProps, ...attributesQueryProps },
      },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;
      const { context: ctxSel, directory: dirSel } = resolveReadScope(workspace, request.query);

      const document = await workspace.get(request.params.docId);
      if (!document) {
        const responseObject = new ResponseObject().notFound(`Document with ID ${request.params.docId} not found`);
        return reply.code(responseObject.statusCode).send(responseObject.getResponse());
      }

      const matchesScope = await workspace.has(document.id, {
        context: ctxSel,
        directory: dirSel,
        attributes: buildAttributes(request.query),
      });
      if (!matchesScope) {
        const responseObject = new ResponseObject().notFound(`Document with ID ${request.params.docId} not found in the selected tree/path scope`);
        return reply.code(responseObject.statusCode).send(responseObject.getResponse());
      }

      const result = await withAttachmentIds(workspace, request, document);
      const responseObject = new ResponseObject().found(result, 'Document retrieved successfully');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const responseObject = new ResponseObject().serverError('Failed to get document');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    }
  });

  // ── Get documents by abstraction ────────────────────────────────────────

  fastify.get('/by-abstraction/:abstraction', {
    onRequest: [fastify.authenticate],
    schema: {
      params: { type: 'object', required: ['id', 'abstraction'], properties: { id: { type: 'string' }, abstraction: { type: 'string' } } },
      querystring: {
        type: 'object',
        properties: {
          ...contextQueryProps,
          ...attributesQueryProps,
          ...filtersQueryProps,
          ...paginationQueryProps,
        },
      },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;
      const { context: ctxSel, directory: dirSel } = resolveScopeSelectors(workspace, request.query, '/');
      const attrs = buildAttributes(request.query) || {};
      // normalizeSchemaId maps short names onto the hierarchical ids (`email`
      // -> data/schema/message/email), which plain prefix-concat cannot.
      const allOf = [normalizeSchemaId(request.params.abstraction), ...(attrs.allOf || [])];

      const documents = await workspace.list({
        context: ctxSel,
        directory: dirSel,
        attributes: { ...attrs, allOf },
        filters: request.query.filters,
        limit: request.query.limit,
        offset: request.query.offset,
        page: request.query.page,
        order: request.query.order,
        sortBy: request.query.sortBy,
      });

      if (documents.error) {
        fastify.log.error(`SynapsD error in findDocuments (by-abstraction): ${documents.error}`);
        const responseObject = new ResponseObject().error('Failed to list documents by abstraction due to a database error.', documents.error);
        return reply.code(responseObject.statusCode).send(responseObject.getResponse());
      }

      const responseObject = new ResponseObject().found(documents, 'Documents retrieved successfully', 200, documents.count, documents.totalCount);
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const responseObject = new ResponseObject().serverError('Failed to get documents');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    }
  });

  // ── Update documents ────────────────────────────────────────────────────

  fastify.put('/', {
    onRequest: [fastify.authenticateClient],
    config: { mcp: {
      name: 'document_update',
      prepare: ({ documents }) => {
        if (!Array.isArray(documents) || !documents.length) return 'Pass documents as a non-empty array of {id, data}.';
        const index = documents.findIndex(doc => !doc || !['number', 'string'].includes(typeof doc.id) || !Number.isSafeInteger(Number(doc.id)) || !/^[1-9]\d*$/.test(String(doc.id)) || !doc.data || typeof doc.data !== 'object' || Array.isArray(doc.data));
        if (index >= 0) return `documents[${index}] requires an existing numeric id and complete data object. Read document_get first or use document_add to create.`;
      },
      description: 'Change existing documents. Each item carries the id of the document and the fields to replace; data replaces the whole data object, so read the document with document_get first and send the complete new data. To change where a document is filed use document_link and document_unlink.',
      args: { ...arg.workspace, documents: { schema: {
        type: 'array', minItems: 1, items: { type: 'object', required: ['id', 'data'], properties: {
          id: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'string', pattern: '^[1-9][0-9]*$' }] },
          data: { type: 'object', additionalProperties: true, description: 'Complete replacement data including fields to retain.' },
          schema: newDocument.properties.schema,
        } },
      }, description: 'Documents to update, each { id, data, ... }, e.g. [{ "id": 100001, "data": { "title": "New title", "content": "..." } }].' } },
      only: ['documents'],
    } },
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      body: {
        type: 'object',
        // Update carries document BODIES — there is nothing to update about a
        // bare id. Membership lives on the other axis: POST /documents with
        // `documentIds` links existing documents into a path, DELETE
        // /documents/remove unlinks them.
        properties: {
          treeNameOrTreeId: { type: 'string' },
          treeType: { type: 'string', enum: ['context', 'directory'], description: treeTypeDescription },
          context: { type: 'string' },
          features: { type: 'array', items: { type: 'string' }, default: [] },
          // No `id` requirement: PUT is an upsert. A body carrying an id
          // updates exactly that document (and 404s if it is gone); a body
          // without one is content-addressed — synapsd's checksum dedup
          // resolves it onto the matching document, or inserts.
          documents: {
            type: 'array',
            minItems: 1,
            items: { type: 'object', properties: { id: { anyOf: [{ type: 'string' }, { type: 'number' }] } } },
          },
        },
        required: ['documents'],
      },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;

      const itemsToUpdate = Array.isArray(request.body.documents) ? request.body.documents : [request.body.documents];

      // Editing document bodies by ID must not refile them at the root.
      const editing = itemsToUpdate.every(item => item?.id != null);
      const { context, directory } = editing && !request.body.context && !request.body.treeNameOrTreeId && !request.body.treeType
        ? { context: null, directory: null }
        : resolveScopeSelectors(workspace, request.body);
      if (directory && rejectBackendsWrite(reply, workspace, directory)) return reply;
      const result = await workspace.putMany(itemsToUpdate, {
        context, directory,
        features: enforceClientTags(request, request.body.features || []),
      });
      if (!result) {
        const responseObject = new ResponseObject().badRequest('Failed to update documents');
        return reply.code(responseObject.statusCode).send(responseObject.getResponse());
      }

      const responseObject = new ResponseObject().success(result, 'Documents updated successfully');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    } catch (error) {
      fastify.log.error(error);
      // A connector source refusing the write-through is the user's problem to
      // see, not an internal fault to hide: 502, with the reason the source
      // gave. Everything else stays a generic 500.
      const responseObject = ResponseObject.fromError(error, 'Failed to update documents');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    }
  });

  // ── Delete documents ────────────────────────────────────────────────────

  fastify.delete('/', {
    onRequest: [fastify.authenticate],
    config: { mcp: {
      name: 'document_delete',
      description: 'Delete documents from the workspace permanently: they disappear from every tree path and from search. This cannot be undone. To take a document out of one path and keep it, use document_unlink.',
      args: { ...arg.workspace },
      body: 'documentIds',
      only: [],
    } },
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      querystring: { type: 'object', properties: { ...contextQueryProps, ...attributesQueryProps } },
      body: {
        type: 'array',
        items: { anyOf: [{ type: 'string' }, { type: 'number' }] },
        minItems: 1,
      },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;
      // Note: NO rejectIncomingWrite here. Deleting a document from the index is
      // removal, not a write INTO the incoming tree — and we allow purging
      // backend-ingested incoming docs (it's the lightweight sibling of Destroy,
      // which is likewise unguarded). Insert/update stay guarded; delete is by id.
      const rawIds = Array.isArray(request.body) ? request.body : [request.body];
      let documentIds;
      try {
        documentIds = parseDocumentIdArray(rawIds, 'Document ID array');
      } catch (e) {
        const responseObject = new ResponseObject().badRequest(e.message);
        return reply.code(responseObject.statusCode).send(responseObject.getResponse());
      }

      const result = await workspace.deleteMany(documentIds);

      if (result?.failed?.length) {
        fastify.log.warn({
          workspace: request.params.id,
          userId: request.user?.id,
          op: 'workspace.documents.delete',
          requested: documentIds.length,
          successful: result.successful?.length || 0,
          failed: result.failed?.length || 0,
          failedSamples: (result.failed || []).slice(0, 5),
        }, 'Workspace document delete had failures');
      }

      const message = (result?.successful?.length || 0) > 0
        ? 'Documents deleted successfully'
        : 'No documents deleted (not found or already deleted)';

      const responseObject = new ResponseObject().deleted(result, message, 200, result?.count ?? documentIds.length);
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const responseObject = new ResponseObject().serverError('Failed to delete documents');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    }
  });

  // ── Purge documents ─────────────────────────────────────────────────────

  const purgeSelectionProps = Object.fromEntries(Object.entries(documentQueryProps)
    .filter(([key]) => !['limit', 'offset', 'page', 'order', 'sortBy', 'debug', 'debugLimit', 'idsOnly'].includes(key))
    .map(([key, value]) => [key, Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'default'))]));
  purgeSelectionProps.layerId = { type: 'string', minLength: 1 };

  fastify.post('/purge', {
    onRequest: [fastify.authenticate],
    // Fastify normally removes unknown fields during validation. For a
    // destructive selection that would silently drop a constraint: reject it.
    preValidation: async (request, reply) => {
      const body = request.body;
      const unknown = Object.keys(request.query || {}).length > 0
        || Object.keys(body || {}).some(key => !['selection', 'expectedCount'].includes(key))
        || Object.keys(body?.selection || {}).some(key => !Object.hasOwn(purgeSelectionProps, key));
      if (unknown) {
        const r = new ResponseObject().badRequest('Unknown purge selection field; nothing was deleted.');
        return reply.code(r.statusCode).send(r.getResponse());
      }
    },
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      body: {
        type: 'object', additionalProperties: false, required: ['selection', 'expectedCount'],
        properties: {
          expectedCount: { type: 'integer', minimum: 0 },
          selection: {
            type: 'object', additionalProperties: false,
            required: ['treeNameOrTreeId', 'context', 'scope', 'allOf', 'anyOf', 'noneOf', 'filters', 'rel', 'q', 'applyCanvasSpec'],
            properties: purgeSelectionProps,
          },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;
      const selection = await resolveDocumentSelection(workspace, {
        ...request.body.selection, limit: 0, offset: 0, idsOnly: true,
      }, reply);
      if (!selection) return reply;
      const { documents: matches, ctxSelector, dirSelector } = selection;
      if (matches.error || !Array.isArray(matches)) {
        throw new Error('Failed to resolve purge selection');
      }
      // Resolve ONCE, before deleting. Never paginate a shrinking result set.
      // Reject truncated, malformed, or stale results before the first mutation.
      const documentIds = matches.map(doc => typeof doc === 'number' ? doc : doc?.id);
      if (documentIds.some(id => !Number.isSafeInteger(id) || id <= 0)
          || new Set(documentIds).size !== documentIds.length
          || (matches.totalCount != null && matches.totalCount !== documentIds.length)) {
        throw new Error('Incomplete purge selection');
      }
      if (documentIds.length !== request.body.expectedCount) {
        const r = new ResponseObject().conflict('Matching documents changed. Nothing was deleted. Refresh the results and review the count before purging.', {
          expectedCount: request.body.expectedCount, actualCount: documentIds.length,
        });
        return reply.code(r.statusCode).send(r.getResponse());
      }

      const result = await deleteDocumentsInBatches(workspace, documentIds, { emitEvent: false });
      const purgedIds = result.successful.map(entry => entry.id).filter(Number.isSafeInteger);
      if (purgedIds.length) {
        workspace.emitTreeDocumentEvent('tree.document.deleted.batch', {
          context: ctxSelector, directory: dirSelector, documentIds: purgedIds,
        });
      }
      const deleted = result.successful.length;
      const r = new ResponseObject().deleted({ requested: documentIds.length, deleted, result },
        deleted === documentIds.length ? 'Documents purged successfully' : 'Purge stopped before all matching documents were deleted', 200, deleted);
      return reply.code(r.statusCode).send(r.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const r = new ResponseObject().serverError('Failed to purge documents. Refresh the results before retrying.');
      return reply.code(r.statusCode).send(r.getResponse());
    }
  });

  // ── Remove documents (unlink from tree) ─────────────────────────────────

  fastify.delete('/remove', {
    onRequest: [fastify.authenticate],
    config: { mcp: {
      name: 'document_unlink',
      description: 'Remove virtual membership without moving stored bytes. For a keyed file move look up objects/rename with api_route_list. Unlink documents from a tree path without deleting them; they stay in the workspace and in their other paths. In a context tree this clears membership of the last path segment only: unlinking from /a/b leaves the document in /a. Unlinking from / is refused, and so is the backends tree, which only sync changes (path_delete clears a stale folder there).',
      args: { ...arg.workspace, ...arg.documentPath },
      body: 'documentIds',
      only: ['context', 'treeNameOrTreeId', 'treeType'],
      required: ['context'],
    } },
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      querystring: {
        type: 'object',
        properties: {
          ...contextQueryProps,
          ...attributesQueryProps,
          // Filesystem-mount semantics: if this removes a document's LAST
          // placement, file it into the trash rather than leaving it reachable
          // only through the flat workspace-wide list. Used by WebDAV and
          // canvas-fuse; off by default so the plain API keeps detaching.
          trashIfOrphaned: { type: 'boolean' },
        },
      },
      body: {
        type: 'array',
        items: { anyOf: [{ type: 'string' }, { type: 'number' }] },
        minItems: 1,
      },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;
      const contextSelector = resolveContextSelector(workspace, request.query, '/');

      const rawIds = Array.isArray(request.body) ? request.body : [request.body];
      let documentIds;
      try {
        documentIds = parseDocumentIdArray(rawIds, 'Document ID array');
      } catch (e) {
        const responseObject = new ResponseObject().badRequest(e.message);
        return reply.code(responseObject.statusCode).send(responseObject.getResponse());
      }

      const attributes = buildAttributes(request.query);
      // unlinkMany takes context/directory selectors under distinct keys.
      // resolveContextSelector already returns the right selector for the tree
      // type; route it to the matching key so a directory selector isn't
      // normalized as a context tree.
      const isDirectory = isDirectoryTree(workspace, request.query.treeNameOrTreeId, request.query.treeType);
      if (isDirectory && rejectBackendsWrite(reply, workspace, contextSelector)) return reply;
      const result = await workspace.unlinkMany(
        documentIds,
        isDirectory ? { directory: contextSelector, attributes } : { context: contextSelector, attributes },
        { trashIfOrphaned: request.query.trashIfOrphaned === true },
      );

      if (result?.failed?.length) {
        fastify.log.warn({
          workspace: request.params.id,
          userId: request.user?.id,
          op: 'workspace.documents.remove',
          context: contextSelector,
          requested: documentIds.length,
          successful: result.successful?.length || 0,
          failed: result.failed?.length || 0,
          failedSamples: (result.failed || []).slice(0, 5),
        }, 'Workspace document remove had failures');
      }

      const message = (result?.successful?.length || 0) > 0
        ? 'Documents removed successfully'
        : 'No documents removed (not found or already removed)';

      const responseObject = new ResponseObject().deleted(result, message, 200, result?.count ?? documentIds.length);
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const responseObject = new ResponseObject().serverError('Failed to remove documents');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    }
  });

  // Download what a link document points at, as a related file filed beside
  // it: the rule `download` action run once on request (services/hooks/download.js,
  // drivers in services/fetchers). The link document stays.
  //
  // Body: { kind?: 'auto'|'file'|'page'|'website'|'video', depth?: 1–5 (website),
  //         to?: backend address (default the primary data store), folder?: path on it }
  // 200 { documentId, reused } · 422 when the download did not happen.
  const DOWNLOAD_ARGS = ['kind', 'depth', 'to', 'folder'];
  fastify.post('/:docId/download', {
    onRequest: [fastify.authenticateClient],
    schema: {
      params: { type: 'object', required: ['id', 'docId'], properties: { id: { type: 'string' }, docId: { type: 'string' } } },
      body: {
        type: ['object', 'null'],
        properties: {
          kind: { type: 'string', enum: ['auto', 'file', 'page', 'website', 'video'] },
          depth: { type: 'integer', minimum: 1, maximum: 5 },
          to: { type: 'string', minLength: 1 },
          folder: { type: 'string', maxLength: 1024 },
        },
      },
    },
  }, async (request, reply) => {
    const workspace = await getWorkspaceInstance(request, reply);
    if (!workspace) return reply;
    try {
      const unknown = Object.keys(request.body || {}).filter(key => !DOWNLOAD_ARGS.includes(key));
      if (unknown.length) {
        const r = new ResponseObject().badRequest(`Unknown argument ${unknown.join(', ')}; allowed arguments: ${DOWNLOAD_ARGS.join(', ')}`);
        return reply.code(r.statusCode).send(r.getResponse());
      }
      const id = parseDocumentId(request.params.docId, 'Document ID');
      const { kind = 'auto', depth, to = workspace.primaryStore || 'workspace:data', folder = '' } = request.body || {};
      const action = { action: 'download', kind, to, ...(folder.trim() ? { folder: folder.trim() } : {}), ...(depth ? { depth } : {}) };
      const [result] = await workspace.hooks.runDocumentActions(id, [action], { handler: 'download-link', title: 'Download to workspace' });
      if (result.status === 'error' || result.documentId == null) {
        const r = new ResponseObject().error(result.error || 'Nothing was downloaded', null, 422);
        return reply.code(r.statusCode).send(r.getResponse());
      }
      const r = new ResponseObject().success({ documentId: result.documentId, reused: result.status === 'skipped' },
        result.status === 'skipped' ? 'Already downloaded; returning the existing copy' : 'Downloaded to workspace');
      return reply.code(r.statusCode).send(r.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const r = ResponseObject.fromError(error, error.message || 'Download failed');
      return reply.code(r.statusCode).send(r.getResponse());
    }
  });

  // Save a page the client already captured (the browser extension's
  // SingleFile copy, made with the user's own session) for a link document:
  // the download action above with these bytes as the page, always a fresh
  // copy. Body: the page as text/html.
  // Query: { to? (default the primary data store), folder?, finalUrl?, engine? } · 200 { documentId }.
  const CAPTURE_ARGS = ['to', 'folder', 'finalUrl', 'engine'];
  const CAPTURE_MAX_BYTES = 256 * 1024 * 1024;
  fastify.addContentTypeParser('text/html', { parseAs: 'buffer', bodyLimit: CAPTURE_MAX_BYTES }, (_request, body, done) => done(null, body));
  fastify.post('/:docId/capture', {
    onRequest: [fastify.authenticateClient],
    bodyLimit: CAPTURE_MAX_BYTES,
    schema: {
      params: { type: 'object', required: ['id', 'docId'], properties: { id: { type: 'string' }, docId: { type: 'string' } } },
      querystring: {
        type: 'object',
        properties: {
          to: { type: 'string', minLength: 1 },
          folder: { type: 'string', maxLength: 1024 },
          finalUrl: { type: 'string', maxLength: 8192 },
          engine: { type: 'string', maxLength: 128 },
        },
      },
    },
  }, async (request, reply) => {
    const workspace = await getWorkspaceInstance(request, reply);
    if (!workspace) return reply;
    const unknown = Object.keys(request.query || {}).filter(key => !CAPTURE_ARGS.includes(key));
    if (unknown.length) {
      const r = new ResponseObject().badRequest(`Unknown argument ${unknown.join(', ')}; allowed arguments: ${CAPTURE_ARGS.join(', ')}`);
      return reply.code(r.statusCode).send(r.getResponse());
    }
    const html = request.body;
    if (!Buffer.isBuffer(html) || !html.length || !/<html[\s>]/i.test(html.subarray(0, 65536).toString('utf8'))) {
      const r = new ResponseObject().badRequest('Send the captured page as a text/html body containing an <html> document');
      return reply.code(r.statusCode).send(r.getResponse());
    }
    try {
      const id = parseDocumentId(request.params.docId, 'Document ID');
      const { to = workspace.primaryStore || 'workspace:data', folder = '', finalUrl = null, engine = 'browser' } = request.query || {};
      const page = async (_url, ctx) => {
        const file = path.join(ctx.workDir, `${path.basename(ctx.fallbackBase)}.html`);
        await writeFile(file, html, { flag: 'wx', mode: 0o600 });
        ctx.metadata.capture = {
          finalUrl, engine, capturedAt: new Date().toISOString(),
          sha256: createHash('sha256').update(html).digest('hex'),
        };
        return file;
      };
      const action = { action: 'download', kind: 'page', refresh: true, to, ...(folder.trim() ? { folder: folder.trim() } : {}) };
      const [result] = await workspace.hooks.runDocumentActions(id, [action], { handler: 'browser-capture', title: 'Save page from the browser', fetchers: { page } });
      if (result.status === 'error' || result.documentId == null) {
        const r = new ResponseObject().error(result.error || 'The page was not saved', null, 422);
        return reply.code(r.statusCode).send(r.getResponse());
      }
      const r = new ResponseObject().success({ documentId: result.documentId }, 'Page saved to workspace');
      return reply.code(r.statusCode).send(r.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const r = ResponseObject.fromError(error, error.message || 'Saving the page failed');
      return reply.code(r.statusCode).send(r.getResponse());
    }
  });

  // ── Backend transfer (copy / move / delete-from-backend) ────────────────
  //
  // Batch counterpart of the per-object backends route: addressed by document
  // id, because that is what a UI selection holds. Each document's own source
  // location is resolved server-side, so external mounts (device file:// URLs)
  // work without the client knowing the address grammar.
  //
  // Body: { documentIds: number[], to: string[], mode?: 'copy'|'move'|'delete',
  //         keepDocument?: boolean, folder?: string, filename?: string,
  //         onConflict?: 'error'|'rename'|'overwrite' }
  //   folder/filename → placement on path-keyed backends (directory shares,
  //   drives); filename is single-document only, the default keeps the
  //   document's own name + extension. The blob store ignores both.
  //   copy   → each document gains a location on every target backend
  //   move   → exactly one target; source released only once the copy is durable
  //   delete → bytes removed from the target backends only (other copies stay)
  //
  // Per-document outcomes: one document already living on the target must not
  // fail the rest of the batch, so the response carries successful[] + failed[].
  fastify.post('/transfer', {
    onRequest: [fastify.authenticate],
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      body: {
        type: 'object',
        required: ['documentIds', 'to'],
        properties: {
          documentIds: {
            type: 'array',
            items: { anyOf: [{ type: 'string' }, { type: 'number' }] },
            minItems: 1,
          },
          to: { type: 'array', items: { type: 'string' }, minItems: 1 },
          deleteFrom: { type: 'object', additionalProperties: false, required: ['backend', 'folder'], properties: { backend: { type: 'string', minLength: 1 }, folder: { type: 'string', maxLength: 1024 } } },
          mode: { type: 'string', enum: ['copy', 'move', 'delete'], default: 'copy' },
          keepDocument: { type: 'boolean', default: false },
          // copy/move onto path-keyed backends: where and under what name.
          // Omitted → backend root, the document's own filename.
          folder: { type: 'string', maxLength: 1024 },
          filename: { type: 'string', maxLength: 255 },
          onConflict: { type: 'string', enum: ['error', 'rename', 'overwrite'], default: 'rename' },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;

      const { documentIds: rawIds, to, mode = 'copy', keepDocument = false, folder = '', filename = '', onConflict = 'rename', deleteFrom = null } = request.body;
      let documentIds;
      try {
        documentIds = parseDocumentIdArray(rawIds, 'Document ID array');
      } catch (e) {
        const r = new ResponseObject().badRequest(e.message);
        return reply.code(r.statusCode).send(r.getResponse());
      }

      let results;
      try {
        results = await workspace.transferDocumentsToBackends(documentIds, { to, mode, keepDocument, folder, filename, onConflict, deleteFrom });
      } catch (e) {
        // Request-level refusals (unknown/read-only backend, multi-target move)
        // are the caller's mistake, not a server fault.
        const r = new ResponseObject().badRequest(e.message);
        return reply.code(r.statusCode).send(r.getResponse());
      }

      const verb = mode === 'delete' ? 'Deleted from backend' : `${mode === 'move' ? 'Moved' : 'Copied'} to backend`;
      const r = new ResponseObject().success(results, `${verb}: ${results.successful.length} document(s)`);
      return reply.code(r.statusCode).send(r.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const r = new ResponseObject().serverError('Failed to transfer documents');
      return reply.code(r.statusCode).send(r.getResponse());
    }
  });

  // ── Destroy documents (storage-level wipe via Stored) ───────────────────
  //
  // Removes blobs through Stored.deleteByUrl for every targeted location
  // (RW backends only; read-only locations are reference-dropped). When the
  // document has no remaining locations the index entry is cascaded as well.
  //
  // Body: { documentIds: number[], urls?: string[], keepDocument?: boolean }
  //   urls omitted   → destroy all locations on each doc
  //   urls specified → destroy only those location URLs (must belong to the doc)
  //   keepDocument   → when the last location is wiped, keep the index entry
  //                    (locations: []) instead of cascading the doc deletion

  fastify.delete('/destroy', {
    onRequest: [fastify.authenticate],
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      body: {
        type: 'object',
        required: ['documentIds'],
        properties: {
          documentIds: {
            type: 'array',
            items: { anyOf: [{ type: 'string' }, { type: 'number' }] },
            minItems: 1,
          },
          urls: { type: 'array', items: { type: 'string' } },
          keepDocument: { type: 'boolean', default: false },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;

      const { documentIds: rawIds, urls = null, keepDocument = false } = request.body;
      let documentIds;
      try {
        documentIds = parseDocumentIdArray(rawIds, 'Document ID array');
      } catch (e) {
        const r = new ResponseObject().badRequest(e.message);
        return reply.code(r.statusCode).send(r.getResponse());
      }

      const results = { successful: [], failed: [] };
      for (const id of documentIds) {
        try {
          const doc = await workspace.get(id);
          if (!doc) { results.failed.push({ id, reason: 'not found' }); continue; }
          const res = await workspace.destroyDocument(doc, { ...(urls ? { urls } : {}), keepDocument });
          results.successful.push({ id, ...res });
        } catch (err) {
          results.failed.push({ id, reason: err.message });
        }
      }

      const r = new ResponseObject().success(results, `Destroyed ${results.successful.length} document(s)`);
      return reply.code(r.statusCode).send(r.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const r = new ResponseObject().serverError('Failed to destroy documents');
      return reply.code(r.statusCode).send(r.getResponse());
    }
  });

  // ── Get document by ID (direct route) ───────────────────────────────────

  fastify.get('/:docId', {
    onRequest: [fastify.authenticate],
    config: { mcp: {
      name: 'document_get',
      description: 'Read one document by id including documentId on linked email attachments: schema, data, features, metadata and storage locations. For a drawing, data.scene is saved Excalidraw JSON. Use drawing_suggest for editable additions. Notes, links, tasks, contacts and other structured documents carry their whole content in data, so this is how you read them. For the bytes of a stored file or the body of an e-mail use document_content_get.',
      args: { ...arg.workspace, ...arg.document },
      only: [],
    } },
    schema: {
      params: { type: 'object', required: ['id', 'docId'], properties: { id: { type: 'string' }, docId: { type: 'string' } } },
      querystring: { type: 'object', properties: { ...contextQueryProps, ...attributesQueryProps } },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;

      let documentId;
      try {
        documentId = parseDocumentId(request.params.docId, 'Document ID parameter');
      } catch (error) {
        const responseObject = new ResponseObject().badRequest(error.message);
        return reply.code(responseObject.statusCode).send(responseObject.getResponse());
      }

      const document = await workspace.get(documentId);
      if (!document) {
        const responseObject = new ResponseObject().notFound(`Document with ID ${request.params.docId} not found`);
        return reply.code(responseObject.statusCode).send(responseObject.getResponse());
      }

      const result = await withAttachmentIds(workspace, request, document);
      const responseObject = new ResponseObject().found(result, 'Document retrieved successfully');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const responseObject = new ResponseObject().serverError('Failed to get document');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    }
  });

  // Content auth: the normal bearer chain, OR a short-lived media-ticket cookie
  // (see /content-ticket) so <video>/<audio> can stream directly — those can't
  // send an Authorization header. The cookie is signed, workspace-scoped and
  // ~2 min-lived; the workspace ACL still runs via getWorkspaceInstance.
  async function authenticateContent(request, reply) {
    if (request.headers.authorization) {
      try { await fastify.authenticate(request, reply); return; } catch { /* try the media ticket */ }
    }
    const token = readCookie(request, MEDIA_COOKIE);
    if (token) {
      try {
        const payload = fastify.jwt.verify(token);
        if (payload && payload.scope === 'media' && payload.ws === request.params.id && payload.sub) {
          request.user = { id: payload.sub };
          return;
        }
      } catch { /* fall through to 401 */ }
    }
    const r = new ResponseObject().unauthorized('Authentication required');
    return reply.code(r.statusCode).send(r.getResponse());
  }

  // ── Mint a media-streaming ticket cookie (authed by bearer) ──────────────
  fastify.post('/:docId/content-ticket', {
    onRequest: [fastify.authenticate],
    schema: { params: { type: 'object', required: ['id', 'docId'], properties: { id: { type: 'string' }, docId: { type: 'string' } } } },
  }, async (request, reply) => {
    const workspace = await getWorkspaceInstance(request, reply);
    if (!workspace) return reply;
    const token = fastify.jwt.sign(
      { scope: 'media', ws: request.params.id, sub: request.user.id },
      { expiresIn: `${MEDIA_TICKET_TTL}s` },
    );
    // Scope the cookie to this workspace's documents subtree, derived from this
    // request's own path so it's independent of the API mount prefix.
    const urlPath = request.url.split('?')[0];
    const cut = urlPath.indexOf('/documents');
    const cookiePath = cut >= 0 ? urlPath.slice(0, cut + '/documents'.length) : '/';
    const cookie = [
      `${MEDIA_COOKIE}=${encodeURIComponent(token)}`,
      `Path=${cookiePath}`,
      `Max-Age=${MEDIA_TICKET_TTL}`,
      'HttpOnly',
      'SameSite=Strict',
      request.protocol === 'https' ? 'Secure' : null,
    ].filter(Boolean).join('; ');
    reply.header('Set-Cookie', cookie);
    const r = new ResponseObject().success({ ttl: MEDIA_TICKET_TTL }, 'Media ticket issued');
    return reply.code(r.statusCode).send(r.getResponse());
  });

  // ── Get document content (stream bytes from first reachable location) ──
  // Supports HTTP Range (206) for media seeking + resumable downloads.

  fastify.get('/:docId/content', {
    onRequest: [authenticateContent],
    config: { mcp: {
      name: 'document_content_get',
      description: `Read the stored bytes of a file document, or the parsed body of an e-mail with format "email". Text comes back as body. Binary files up to ${binaryLimit} before encoding come back as image content for PNG, JPEG, GIF and WebP or as base64 in bodyBase64 for other types. Larger binary files return their size and a download URL. Only documents with a storage location have content; notes, links and tasks answer 404 here and are read with document_get.`,
      args: {
        ...arg.workspace, ...arg.document,
        url: { description: 'Read one attachment or one stored copy instead of the primary content: a url from the document\'s data.attachments or locations.' },
        format: { description: 'email returns the parsed text and HTML bodies of an e-mail document instead of the raw message.' },
      },
      only: ['url', 'format'],
    } },
    schema: {
      params: { type: 'object', required: ['id', 'docId'], properties: { id: { type: 'string' }, docId: { type: 'string' } } },
      querystring: { type: 'object', properties: { download: { type: 'string' }, url: { type: 'string' }, format: { type: 'string', enum: ['email'] } } },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;

      let documentId;
      try { documentId = parseDocumentId(request.params.docId, 'Document ID parameter'); }
      catch (e) { const r = new ResponseObject().badRequest(e.message); return reply.code(r.statusCode).send(r.getResponse()); }

      const doc = await workspace.get(documentId);
      if (!doc) { const r = new ResponseObject().notFound('Document not found'); return reply.code(r.statusCode).send(r.getResponse()); }

      // ?url= may only target this document's own bytes: its locations[] or an
      // embedded attachment (email). Anything else is an arbitrary-blob fetch
      // primitive across the workspace — reject it.
      const attachments = Array.isArray(doc.data?.attachments) ? doc.data.attachments : [];
      let attachment = null;
      if (request.query.url) {
        const ownUrls = new Set((doc.locations || []).map((l) => l?.url).filter(Boolean));
        attachment = attachments.find((a) => a?.url === request.query.url) || null;
        if (!ownUrls.has(request.query.url) && !attachment) {
          const r = new ResponseObject().forbidden('URL does not belong to this document');
          return reply.code(r.statusCode).send(r.getResponse());
        }
      }

      if (request.query.format === 'email') {
        if (request.query.url) return reply.code(400).send({ error: 'Email bodies cannot select an attachment URL' });
        const body = await resolveEmailBody(doc, workspace.resolveDocument.bind(workspace));
        return reply.header('Cache-Control', 'private, no-cache').send(body);
      }

      // Attachment bytes carry their own contentType/size/filename — the doc's
      // metadata describes the primary content (e.g. the raw .eml), not them.
      const size = attachment ? attachment.size : storedSize(doc);
      const total = Number.isFinite(size) ? Number(size) : null;

      // Range only for whole-document bytes with a known size; attachments are
      // served whole (their resolver doesn't window).
      const rangeable = !attachment && total != null;
      if (rangeable) reply.header('Accept-Ranges', 'bytes');

      const parsed = (rangeable && request.headers.range)
        ? parseByteRange(request.headers.range, total)
        : null;
      if (parsed === 'unsatisfiable') {
        reply.header('Content-Range', `bytes */${total}`);
        return reply.code(416).send();
      }

      // Content-addressed ETag for whole-document bytes (same reasoning as the
      // thumbnail route: ids are recycled, so no-cache + revalidate). Remote
      // workspace forwarders and browsers both revalidate against it.
      const checksum = !attachment && Array.isArray(doc.checksumArray) ? doc.checksumArray[0] : null;
      const etag = checksum ? `"${checksum}"` : null;
      if (etag && !parsed && request.headers['if-none-match'] === etag) {
        reply.header('ETag', etag);
        return reply.code(304).send();
      }

      const resolved = await workspace.resolveDocument(doc, { stream: true, url: request.query.url, range: parsed || undefined });
      if (!resolved) { const r = new ResponseObject().notFound('No reachable location'); return reply.code(r.statusCode).send(r.getResponse()); }
      if (etag) {
        reply.header('ETag', etag);
        reply.header('Cache-Control', 'private, no-cache');
      }

      const filename = attachment?.filename || attachment?.name || (!attachment && (doc.metadata?.filename || doc.locations?.find(location => location.url === resolved.url)?.metadata?.filename)) || locationFilename(resolved.url) || `document-${documentId}`;
      const mime = resolveContentType(attachment ? (attachment.contentType || attachment.mimeType) : doc.metadata?.contentType, filename);
      reply.header('Content-Type', mime);
      sandboxActiveContent(reply, mime);
      if (request.query.download !== undefined) {
        reply.header('Content-Disposition', attachmentDisposition(filename));
      }

      // Only answer 206 when the resolver actually served the window — a backend
      // that can't range falls back to a full 200 (no length mismatch).
      if (parsed && resolved.ranged) {
        reply.code(206);
        reply.header('Content-Range', `bytes ${parsed.start}-${parsed.end}/${total}`);
        reply.header('Content-Length', parsed.end - parsed.start + 1);
      } else if (total != null) {
        reply.header('Content-Length', total);
      }
      return reply.send(resolved.stream || resolved.buffer);
    } catch (error) {
      fastify.log.error(error);
      const r = error.statusCode === 404 ? new ResponseObject().notFound(error.message)
        : error.statusCode === 400 ? new ResponseObject().badRequest(error.message)
          : new ResponseObject().serverError('Failed to read document content');
      return reply.code(r.statusCode).send(r.getResponse());
    }
  });

  // ── A document as a file, and a selection of them as one archive ──────────
  // What a file manager would be handed: a stored file's own bytes under its
  // own name, and for the rest the same rendering the WebDAV mount serves
  // (note → .note.md, link/tab → .url, e-mail → .eml, anything else → .json).
  // Both accept the media-ticket cookie, because a browser download and a
  // drag out of the page cannot send an Authorization header.

  const ARCHIVE_MAX_DOCUMENTS = 1000;

  async function documentAsFile(workspace, doc, name) {
    const content = await resolveDocContent(workspace, doc, name);
    // A file with no reachable copy must fail, never arrive as its JSON record
    // under the file's name.
    if (!content.stream && doc.schema === 'data/schema/file') throw httpError(404, `No reachable copy of "${name}"`);
    return content;
  }

  function fileRouteError(fastify, reply, error, fallback) {
    fastify.log.error(error);
    const r = error.statusCode === 404 ? new ResponseObject().notFound(error.message)
      : error.statusCode === 400 ? new ResponseObject().badRequest(error.message)
        : new ResponseObject().serverError(fallback);
    return reply.code(r.statusCode).send(r.getResponse());
  }

  fastify.get('/:docId/file', {
    onRequest: [authenticateContent],
    schema: { params: { type: 'object', required: ['id', 'docId'], properties: { id: { type: 'string' }, docId: { type: 'string' } } } },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;

      let documentId;
      try { documentId = parseDocumentId(request.params.docId, 'Document ID parameter'); }
      catch (e) { const r = new ResponseObject().badRequest(e.message); return reply.code(r.statusCode).send(r.getResponse()); }

      const doc = await workspace.get(documentId);
      if (!doc) { const r = new ResponseObject().notFound('Document not found'); return reply.code(r.statusCode).send(r.getResponse()); }

      const name = docName(doc);
      const content = await documentAsFile(workspace, doc, name);
      reply.header('Content-Type', docContentType(doc, name));
      reply.header('Content-Disposition', attachmentDisposition(name));
      reply.header('Cache-Control', 'private, no-store');
      if (Number.isFinite(content.size)) reply.header('Content-Length', content.size);
      return reply.send(content.stream || content.buffer);
    } catch (error) {
      return fileRouteError(fastify, reply, error, 'Failed to read document as a file');
    }
  });

  fastify.get('/archive', {
    onRequest: [authenticateContent],
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      querystring: {
        type: 'object',
        required: ['ids'],
        properties: {
          ids: { type: 'string', description: 'Comma-separated document ids' },
          name: { type: 'string', description: 'Archive file name without the extension' },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;

      let ids;
      try { ids = [...new Set(parseDocumentIdArray(request.query.ids.split(',').filter(Boolean), 'ids'))]; }
      catch (e) { const r = new ResponseObject().badRequest(e.message); return reply.code(r.statusCode).send(r.getResponse()); }
      if (ids.length === 0 || ids.length > ARCHIVE_MAX_DOCUMENTS) {
        const r = new ResponseObject().badRequest(`ids must name 1 to ${ARCHIVE_MAX_DOCUMENTS} documents`);
        return reply.code(r.statusCode).send(r.getResponse());
      }

      const docs = [];
      for (const id of ids) {
        const doc = await workspace.get(id);
        if (!doc) { const r = new ResponseObject().notFound(`Document ${id} not found`); return reply.code(r.statusCode).send(r.getResponse()); }
        docs.push(doc);
      }
      const files = docEntries(docs);
      if (files.reduce((sum, file) => sum + file.size, 0) > ZIP_MAX_BYTES - 1024 * files.length) {
        const r = new ResponseObject().error('The selection is larger than a 4 GiB archive can hold', null, 413);
        return reply.code(413).send(r.getResponse());
      }

      // Entries open one at a time, as the archive reaches them. A document
      // that fails to read ends the stream, so the download fails rather than
      // completing without it.
      async function* entries() {
        for (const file of files) {
          const content = await documentAsFile(workspace, file.doc, file.name);
          yield { name: file.name, mtime: file.mtime, content: content.stream || content.buffer };
        }
      }

      const archive = String(request.query.name || '').replace(/[\\/:*?"<>|]/g, ' ').trim() || 'canvas-documents';
      reply.header('Content-Type', 'application/zip');
      reply.header('Content-Disposition', attachmentDisposition(`${archive}.zip`));
      reply.header('Cache-Control', 'private, no-store');
      return reply.send(Readable.from(zipStream(entries()), { objectMode: false }));
    } catch (error) {
      return fileRouteError(fastify, reply, error, 'Failed to build the archive');
    }
  });

  // ── Document thumbnail (on-demand, cached in the stored cache) ──────────────

  fastify.get('/:docId/thumbnail', {
    onRequest: [fastify.authenticate],
    schema: {
      params: { type: 'object', required: ['id', 'docId'], properties: { id: { type: 'string' }, docId: { type: 'string' } } },
      querystring: { type: 'object', properties: { size: { type: 'integer', minimum: 16, maximum: 2048, default: 256 } } },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;

      let documentId;
      try { documentId = parseDocumentId(request.params.docId, 'Document ID parameter'); }
      catch (e) { const r = new ResponseObject().badRequest(e.message); return reply.code(r.statusCode).send(r.getResponse()); }

      const doc = await workspace.get(documentId);
      if (!doc) { const r = new ResponseObject().notFound('Document not found'); return reply.code(r.statusCode).send(r.getResponse()); }

      // Content-addressed ETag. The URL is keyed by doc id and ids are GC'd and
      // REUSED, so a plain max-age would let a browser serve the previous
      // document's thumbnail for a recycled id. no-cache forces revalidation —
      // a match is a cheap 304 (one LMDB doc read, no sharp/cache touch).
      const checksum = Array.isArray(doc.checksumArray) ? doc.checksumArray[0] : null;
      const etag = checksum ? `"${checksum}:${request.query.size}"` : null;
      reply.header('Cache-Control', 'private, no-cache');
      if (etag) {
        reply.header('ETag', etag);
        if (request.headers['if-none-match'] === etag) { return reply.code(304).send(); }
      }

      const thumb = await workspace.getDocumentThumbnail(doc, request.query.size);
      if (!thumb) { const r = new ResponseObject().notFound('No thumbnail available for this document'); return reply.code(r.statusCode).send(r.getResponse()); }

      reply.header('Content-Type', thumb.mime);
      reply.header('Content-Length', thumb.buffer.length);
      return reply.send(thumb.buffer);
    } catch (error) {
      fastify.log.error(error);
      const r = new ResponseObject().serverError('Failed to build document thumbnail');
      return reply.code(r.statusCode).send(r.getResponse());
    }
  });

  // ── Describe document locations (Destroy picker) ────────────────────────

  fastify.get('/:docId/locations', {
    onRequest: [fastify.authenticate],
    config: { mcp: {
      name: 'document_location_list',
      description: 'List the recorded storage locations of a file document. To check a copy, pass its url to document_content_get. This is about storage; for the tree paths a document is filed under use document_path_list.',
      args: { ...arg.workspace, ...arg.document },
      only: [],
    } },
    schema: {
      params: { type: 'object', required: ['id', 'docId'], properties: { id: { type: 'string' }, docId: { type: 'string' } } },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;

      let documentId;
      try { documentId = parseDocumentId(request.params.docId, 'Document ID parameter'); }
      catch (e) { const r = new ResponseObject().badRequest(e.message); return reply.code(r.statusCode).send(r.getResponse()); }

      const doc = await workspace.get(documentId);
      if (!doc) { const r = new ResponseObject().notFound('Document not found'); return reply.code(r.statusCode).send(r.getResponse()); }

      const locations = await workspace.describeDocumentLocations(doc);
      const r = new ResponseObject().found(locations, 'Document locations described');
      return reply.code(r.statusCode).send(r.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const r = new ResponseObject().serverError('Failed to describe document locations');
      return reply.code(r.statusCode).send(r.getResponse());
    }
  });

  // ── Document tree memberships (Synapses tab) ────────────────────────────
  // Which paths of which trees hold this document. `?tree=<nameOrId>` scopes to
  // one tree; default reports every tree in the workspace.

  fastify.get('/:docId/memberships', {
    onRequest: [fastify.authenticate],
    config: { mcp: {
      name: 'document_path_list',
      description: 'List every tree path a document is filed under, per tree. Use it to see where a document lives before linking, unlinking or moving it.',
      args: { ...arg.workspace, ...arg.document, tree: { description: 'Limit the answer to one tree name or id.' } },
    } },
    schema: {
      params: { type: 'object', required: ['id', 'docId'], properties: { id: { type: 'string' }, docId: { type: 'string' } } },
      querystring: { type: 'object', properties: { tree: { type: 'string' } } },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;

      let documentId;
      try { documentId = parseDocumentId(request.params.docId, 'Document ID parameter'); }
      catch (e) { const r = new ResponseObject().badRequest(e.message); return reply.code(r.statusCode).send(r.getResponse()); }

      const doc = await workspace.get(documentId);
      if (!doc) { const r = new ResponseObject().notFound('Document not found'); return reply.code(r.statusCode).send(r.getResponse()); }

      const trees = request.query.tree
        ? [workspace.getTree(request.query.tree)]
        : await workspace.listTrees();
      const memberships = [];
      for (const tree of trees) {
        if (!tree) continue;
        const paths = await workspace.listDocumentTreeMemberships(documentId, tree.id).catch(() => []);
        memberships.push({ tree: tree.name, treeId: tree.id, type: tree.type, paths });
      }

      const r = new ResponseObject().found({ documentId, memberships }, 'Document tree memberships retrieved');
      return reply.code(r.statusCode).send(r.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const r = new ResponseObject().serverError('Failed to list document tree memberships');
      return reply.code(r.statusCode).send(r.getResponse());
    }
  });

  // ── Document relations (typed doc<->doc edges) ──────────────────────────
  // The synapsd edge plane, surfaced for the object card's Synapses tab and the
  // "Link to…" relation picker. Direction is an AXIS, not a predicate name:
  // `outgoing` is this document as subject, `incoming` is it as object.

  const RELATION_PREDICATES = listPredicates();

  // Body shared by POST/DELETE: which edge, and on which axis.
  const relationArgs = {
    p: { name: 'predicate', description: 'Relation predicate, from relation_predicate_list.' },
    to: { description: 'Id or ids of the other document(s).' },
    dir: { name: 'direction', description: 'out (default): this document points at the others. in: the others point at this document.' },
  };
  const relationBodySchema = {
    type: 'object',
    required: ['p', 'to'],
    properties: {
      p: { type: 'string', enum: RELATION_PREDICATES },
      to: {
        anyOf: [
          { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'integer' }] }, minItems: 1 },
          { type: 'string' },
          { type: 'integer' },
        ],
      },
      // 'out' (default): :docId --p--> to. 'in': to --p--> :docId.
      dir: { type: 'string', enum: ['in', 'out'], default: 'out' },
    },
  };

  // Resolve the far side of each edge to a document, so a client can render a
  // relation list without an N+1 round trip. Capped: a hub document can have
  // thousands of incoming edges and this is a detail-panel read.
  const RELATION_RESOLVE_CAP = 200;

  async function resolveRelationTargets(workspace, entries, key, summary = false) {
    const resolved = [];
    for (const entry of entries.slice(0, RELATION_RESOLVE_CAP)) {
      const otherId = entry[key];
      const document = await workspace.get(otherId).catch(() => null);
      resolved.push({ ...entry, document: document && summary ? relationPreview(document) : document ?? null, ...(summary ? { preview: true } : {}) });
    }
    // Beyond the cap the edge is still reported, just without its document.
    for (const entry of entries.slice(RELATION_RESOLVE_CAP)) {
      resolved.push({ ...entry, document: null });
    }
    return resolved;
  }

  // The predicate registry on its own — the add forms need it before a
  // document exists (relations are picked at creation and written once the
  // new id is known), so the per-document read above is not usable there.
  // Registered before '/:docId/relations' so 'relations' is never parsed as
  // a document id.
  fastify.get('/relations/predicates', {
    onRequest: [fastify.authenticate],
    config: { mcp: {
      name: 'relation_predicate_list',
      description: 'List the relation predicates documents can be connected with (e.g. includes, replies-to, authored-by, mentions) and what each means. Use the names in document_relation_add and in the rel argument of document_find.',
      args: { ...arg.workspace },
    } },
    schema: {
      description: 'List every registered Synapsd relation predicate. Use @predicate: value in document text searches; whitespace after the colon is accepted. Values may be document IDs, email addresses or quoted identity names. The default finds documents pointing to the value; :out reverses the direction.',
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;
      const r = new ResponseObject().found({ predicates: listPredicates() }, 'Relation predicates retrieved');
      return reply.code(r.statusCode).send(r.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const r = new ResponseObject().serverError('Failed to list relation predicates');
      return reply.code(r.statusCode).send(r.getResponse());
    }
  });

  fastify.get('/:docId/relations', {
    onRequest: [fastify.authenticate],
    config: { mcp: {
      name: 'document_relation_list',
      description: 'List the relations of one document in both directions (what it points at and what points at it), with the related documents.',
      args: {
        ...arg.workspace, ...arg.document,
        resolve: { description: 'false returns only ids and predicates, without the related documents.' },
        summary: { description: 'true returns a short preview of each related document instead of the full document.' },
      },
    } },
    schema: {
      params: { type: 'object', required: ['id', 'docId'], properties: { id: { type: 'string' }, docId: { type: 'string' } } },
      querystring: {
        type: 'object',
        properties: {
          // Skip the per-edge document read when the caller only wants the shape
          // of the graph (ids + predicates).
          resolve: { type: 'boolean', default: true },
          offset: { type: 'integer', minimum: 0, default: 0 },
          limit: { type: 'integer', minimum: 1, maximum: RELATION_RESOLVE_CAP },
          summary: { type: 'boolean', default: false },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;

      let documentId;
      try { documentId = parseDocumentId(request.params.docId, 'Document ID parameter'); }
      catch (e) { const r = new ResponseObject().badRequest(e.message); return reply.code(r.statusCode).send(r.getResponse()); }

      const doc = await workspace.get(documentId);
      if (!doc) { const r = new ResponseObject().notFound('Document not found'); return reply.code(r.statusCode).send(r.getResponse()); }

      await workspace.refreshContactRelations(doc);
      const { outgoing, incoming } = workspace.listDocumentRelations(documentId);
      const { offset, limit, summary } = request.query;
      const outPage = limit ? outgoing.slice(offset, offset + limit) : outgoing;
      const inPage = limit ? incoming.slice(offset, offset + limit) : incoming;
      const payload = {
        documentId,
        predicates: RELATION_PREDICATES,
        outgoingCount: outgoing.length,
        incomingCount: incoming.length,
        outgoing: request.query.resolve === false ? outPage : await resolveRelationTargets(workspace, outPage, 'to', summary),
        incoming: request.query.resolve === false ? inPage : await resolveRelationTargets(workspace, inPage, 'from', summary),
      };

      const r = new ResponseObject().found(payload, 'Document relations retrieved');
      return reply.code(r.statusCode).send(r.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const r = new ResponseObject().serverError('Failed to list document relations');
      return reply.code(r.statusCode).send(r.getResponse());
    }
  });

  fastify.post('/:docId/relations', {
    onRequest: [fastify.authenticate],
    config: { mcp: {
      name: 'document_relation_add',
      description: 'Connect one document to others with a relation predicate, e.g. an e-mail includes its attachment, a note references a link. Adding an existing relation is harmless.',
      args: { ...arg.workspace, ...arg.document, ...relationArgs },
    } },
    schema: {
      params: { type: 'object', required: ['id', 'docId'], properties: { id: { type: 'string' }, docId: { type: 'string' } } },
      body: relationBodySchema,
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;

      let documentId; let targets;
      try {
        documentId = parseDocumentId(request.params.docId, 'Document ID parameter');
        targets = parseDocumentIdArray(request.body.to, 'Relation target document ID');
      } catch (e) { const r = new ResponseObject().badRequest(e.message); return reply.code(r.statusCode).send(r.getResponse()); }

      const doc = await workspace.get(documentId);
      if (!doc) { const r = new ResponseObject().notFound('Document not found'); return reply.code(r.statusCode).send(r.getResponse()); }

      // A relation to a document that does not exist would be invisible anyway
      // (query-time candidate intersection drops it), so reject it up front
      // rather than storing a promise the graph cannot keep.
      const missing = [];
      for (const target of targets) {
        if (!(await workspace.get(target).catch(() => null))) missing.push(target);
      }
      if (missing.length) {
        const r = new ResponseObject().badRequest(`Relation target document(s) not found: ${missing.join(', ')}`);
        return reply.code(r.statusCode).send(r.getResponse());
      }

      // Write-through: the relation lands in the SUBJECT document's own
      // data.relations (for dir:'in' the subject is the far side), and synapsd
      // derives the edge from the row — so an L3 rebuild reconstructs it.
      const incoming = request.body.dir === 'in';
      for (const target of targets) {
        if (incoming) await workspace.assertRelation(target, request.body.p, documentId);
        else await workspace.assertRelation(documentId, request.body.p, target);
      }

      const r = new ResponseObject().success({ documentId, p: request.body.p, to: targets, dir: incoming ? 'in' : 'out' }, 'Relations created');
      return reply.code(r.statusCode).send(r.getResponse());
    } catch (error) {
      fastify.log.error(error);
      // Predicate errors from synapsd are caller mistakes, not server faults.
      const message = String(error?.message || '');
      const r = /predicate/i.test(message)
        ? new ResponseObject().badRequest(message)
        : new ResponseObject().serverError('Failed to create document relations');
      return reply.code(r.statusCode).send(r.getResponse());
    }
  });

  fastify.delete('/:docId/relations', {
    onRequest: [fastify.authenticate],
    config: { mcp: {
      name: 'document_relation_remove',
      description: 'Remove a relation between one document and others. The documents themselves are kept.',
      args: { ...arg.workspace, ...arg.document, ...relationArgs },
    } },
    schema: {
      params: { type: 'object', required: ['id', 'docId'], properties: { id: { type: 'string' }, docId: { type: 'string' } } },
      body: relationBodySchema,
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;

      let documentId; let targets;
      try {
        documentId = parseDocumentId(request.params.docId, 'Document ID parameter');
        targets = parseDocumentIdArray(request.body.to, 'Relation target document ID');
      } catch (e) { const r = new ResponseObject().badRequest(e.message); return reply.code(r.statusCode).send(r.getResponse()); }

      // No existence check on the far side here: retracting a relation whose
      // TARGET was deleted must keep working (the subject row still declares
      // it). A deleted SUBJECT returns false — its edges died with it.
      const incoming = request.body.dir === 'in';
      let removed = 0;
      for (const target of targets) {
        const ok = incoming
          ? await workspace.retractRelation(target, request.body.p, documentId)
          : await workspace.retractRelation(documentId, request.body.p, target);
        if (ok) removed += 1;
      }

      const r = new ResponseObject().success({ documentId, p: request.body.p, to: targets, dir: incoming ? 'in' : 'out', removed }, 'Relations removed');
      return reply.code(r.statusCode).send(r.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const message = String(error?.message || '');
      const r = /predicate/i.test(message)
        ? new ResponseObject().badRequest(message)
        : new ResponseObject().serverError('Failed to remove document relations');
      return reply.code(r.statusCode).send(r.getResponse());
    }
  });

  // ── Get document by hash ────────────────────────────────────────────────

  fastify.get('/by-hash/:algo/:hash', {
    onRequest: [fastify.authenticate],
    config: { mcp: {
      name: 'document_get_by_hash',
      description: 'Read the document whose content has a given checksum. Use it to check whether a file is already in the workspace before adding it.',
      args: {
        ...arg.workspace,
        ':algo': { name: 'algorithm', description: 'Checksum algorithm: sha1 or sha256.' },
        ':hash': { description: 'Hex checksum of the content.' },
      },
      only: [],
    } },
    schema: {
      params: { type: 'object', required: ['id', 'algo', 'hash'], properties: { id: { type: 'string' }, algo: { type: 'string' }, hash: { type: 'string' } } },
      querystring: { type: 'object', properties: { ...contextQueryProps, ...attributesQueryProps } },
    },
  }, async (request, reply) => {
    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;
      const { context: ctxSel, directory: dirSel } = resolveReadScope(workspace, request.query);

      const checksumString = `${request.params.algo}/${request.params.hash}`;
      const document = await workspace.getByChecksumString(checksumString);
      if (!document) {
        const responseObject = new ResponseObject().notFound(`Document with checksum ${checksumString} not found`);
        return reply.code(responseObject.statusCode).send(responseObject.getResponse());
      }

      const matchesScope = await workspace.hasByChecksumString(checksumString, {
        context: ctxSel,
        directory: dirSel,
        attributes: buildAttributes(request.query),
      });
      if (!matchesScope) {
        const responseObject = new ResponseObject().notFound(`Document with checksum ${checksumString} not found in the selected tree/path scope`);
        return reply.code(responseObject.statusCode).send(responseObject.getResponse());
      }

      const result = await withAttachmentIds(workspace, request, document);
      const responseObject = new ResponseObject().found(result, 'Document retrieved successfully');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const responseObject = new ResponseObject().serverError('Failed to get document by hash');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    }
  });

  // ── Clear workspace database (DEVELOPMENT ONLY) ─────────────────────────

  fastify.delete('/clear-database', {
    onRequest: [fastify.authenticate],
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    },
  }, async (request, reply) => {
    if (process.env.NODE_ENV !== 'development') {
      const responseObject = new ResponseObject().forbidden('Database clear operation only available in development mode');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    }

    try {
      const workspace = await getWorkspaceInstance(request, reply);
      if (!workspace) return reply;

      if (!workspace.isActive) {
        fastify.log.info(`Workspace ${request.params.id} is not active, attempting to start...`);
        try {
          workspace.assertActive();
          fastify.log.info(`Workspace ${request.params.id} started successfully`);
        } catch (startError) {
          fastify.log.error(`Failed to start workspace ${request.params.id}: ${startError.message}`);
          const responseObject = new ResponseObject().serverError(`Failed to start workspace: ${startError.message}`);
          return reply.code(responseObject.statusCode).send(responseObject.getResponse());
        }
      }

      const result = workspace.clearDatabaseSync();
      const responseObject = new ResponseObject().success(result, 'Workspace database cleared successfully');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    } catch (error) {
      fastify.log.error(error);
      const responseObject = new ResponseObject().serverError('Failed to clear workspace database');
      return reply.code(responseObject.statusCode).send(responseObject.getResponse());
    }
  });
}
