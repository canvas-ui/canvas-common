'use strict';

import ResponseObject from '../../ResponseObject.js';
import * as arg from '../../mcp/args.js';
import { requireWorkspaceRead, requireWorkspaceWrite } from '../../middleware/workspace-acl.js';
import { treeScopeBase } from '../../middleware/tree-scope.js';
import { normalizeBitmapKey } from '@augmentd-labs/canvas-synapsd/src/indexes/bitmaps/lib/keys.js';
import { parseSpec } from '@augmentd-labs/canvas-synapsd/src/utils/spec.js';
import { emailListPreview } from '../../../runtimes/workspace/connectors/imap/content.js';
import { listWidgets, widgetProblems } from '@augmentd-labs/canvas-protocol';
import { uiFromWidgets, uiWithWidget, widgetsFromUi } from '../../../runtimes/workspace/db/canvas-widgets.js';

/**
 * Canvases of one workspace. A canvas is a tree layer of type `canvas`: a
 * saved query (`querySpec`) plus the widgets that present it (`metadata.ui`).
 * In a context tree one canvas layer can sit under several paths; the paths
 * are listed with it.
 *
 *   GET    /                 -> canvases of the workspace (?tree= one tree)
 *   GET    /widgets          -> widget types a canvas can hold
 *   POST   /                 -> create a canvas at a path
 *   GET    /:canvas          -> one canvas by layer id or name (?tree=)
 *   PATCH  /:canvas          -> rename, relabel, set query or widgets (?tree=)
 *
 * Deleting a canvas is removing its path (DELETE …/trees/:tree/path/*).
 */
export default async function workspaceCanvasRoutes(fastify) {
  const send = (reply, response) => reply.code(response.statusCode).send(response.getResponse());
  const fail = (reply, error, fallback) => send(reply, new ResponseObject().error(error.message || fallback, null, error.statusCode || 500));
  const inputError = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
  const normalizePath = value => `/${String(value || '').replace(/^\/+/, '')}`.replace(/\/+/g, '/').replace(/(.)\/$/, '$1');
  const inside = (base, path) => !base || path === base || path.startsWith(`${base}/`);

  // Virtual trees a caller may address: all of them, or only the default
  // context tree for an agent bound to a path. The backends mirror holds no canvases.
  async function candidateTrees(request, treeNameOrId) {
    const workspace = request.workspace;
    const base = treeScopeBase(request);
    const defaultTree = workspace.getTree();
    if (treeNameOrId) {
      let tree;
      try { tree = workspace.getTree(treeNameOrId); }
      catch { throw inputError(`Tree not found: ${treeNameOrId}`, 404); }
      if (base && tree.id !== defaultTree.id) throw inputError('Agent binding permits only the default context tree', 403);
      return [tree];
    }
    if (base) return [defaultTree];
    const backendsId = (() => { try { return workspace.getBackendsTree()?.id; } catch { return null; } })();
    const listed = await workspace.listTrees();
    return listed.filter(entry => entry.id !== backendsId).map(entry => workspace.getTree(entry.id));
  }

  function canvasesOfTree(request, tree) {
    const workspace = request.workspace;
    const base = treeScopeBase(request);
    const found = new Map();
    const walk = (node, path) => {
      if (node.type === 'canvas') {
        const entry = found.get(node.id) || {
          id: node.id,
          name: node.name,
          label: node.label || node.name,
          description: node.description || '',
          color: node.color ?? null,
          workspaceId: workspace.id,
          workspaceName: workspace.name,
          tree: tree.name,
          treeId: tree.id,
          treeType: tree.type,
          paths: [],
          allPaths: [],
          locked: node.locked === true,
          querySpec: node.querySpec || null,
          metadata: node.metadata || {},
        };
        entry.allPaths.push(path);
        if (inside(base, path)) entry.paths.push(path);
        found.set(node.id, entry);
      }
      for (const child of node.children || []) walk(child, path === '/' ? `/${child.name}` : `${path}/${child.name}`);
    };
    walk(tree.buildJsonTree(), '/');
    return [...found.values()].filter(entry => entry.paths.length > 0);
  }

  const summary = ({ allPaths, metadata, querySpec, ...canvas }) => {
    void allPaths; void querySpec;
    return { ...canvas, widgetCount: widgetsFromUi(metadata.ui).length };
  };
  const detail = ({ allPaths, metadata, ...canvas }) => {
    void allPaths;
    return { ...canvas, widgets: widgetsFromUi(metadata.ui), playback: metadata.playback || {} };
  };

  // Resume positions of the media a canvas plays, kept beside metadata.ui as
  // { [documentId]: { position, duration, updatedAt } } in seconds.
  const PLAYBACK_ENTRIES = 50;
  const PLAYBACK_EDGE_SECONDS = 10;
  function playbackWith(previous, documentId, { position, duration }) {
    const playback = { ...(previous || {}) };
    const finished = duration > 0 && position >= duration - PLAYBACK_EDGE_SECONDS;
    if (position < PLAYBACK_EDGE_SECONDS || finished) delete playback[documentId];
    else playback[documentId] = { position: Math.round(position), duration: duration > 0 ? Math.round(duration) : null, updatedAt: new Date().toISOString() };
    const kept = Object.entries(playback).sort(([, a], [, b]) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, PLAYBACK_ENTRIES);
    return Object.fromEntries(kept);
  }

  async function findCanvas(request) {
    const wanted = String(request.params.canvas);
    const matches = [];
    for (const tree of await candidateTrees(request, request.query?.tree)) {
      const canvases = canvasesOfTree(request, tree);
      const byId = canvases.find(canvas => canvas.id === wanted);
      if (byId) return { tree, canvas: byId };
      matches.push(...canvases.filter(canvas => canvas.name === wanted || canvas.label === wanted).map(canvas => ({ tree, canvas })));
    }
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw inputError(`Several canvases are called "${wanted}": pass tree (${[...new Set(matches.map(match => match.tree.name))].join(', ')}) or the canvas id (${matches.map(match => match.canvas.id).join(', ')})`, 409);
    }
    throw inputError(`Canvas not found: ${wanted}. canvas_list shows the canvases of a workspace.`, 404);
  }

  // An agent bound to a path changes a canvas only when every path it sits under is inside the binding.
  function requireWholeCanvas(request, canvas) {
    const base = treeScopeBase(request);
    if (base && canvas.allPaths.some(path => !inside(base, path) || path === base)) {
      throw inputError(`This canvas is also used outside the agent's bound scope (${base}); changing it needs a workspace-wide binding`, 403);
    }
  }

  const canvasArgs = {
    ...arg.workspace,
    ':canvas': { name: 'canvas', description: 'Canvas name or id, as canvas_list returns it.' },
    tree: { description: 'Tree name or id. Only needed when two trees hold a canvas of the same name.' },
  };
  const widgetsSchema = {
    type: 'array',
    maxItems: 64,
    description: 'The complete widget list of the canvas; widgets left out are removed. Types and their config are listed by canvas_widget_list. The grid is 12 columns wide: w and h are in grid cells, x and y place a widget, and a widget without x and y is laid out left to right below the placed ones. Keep the id of a widget you only reconfigure.',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['type'],
      properties: {
        id: { type: 'string', maxLength: 64 },
        type: { type: 'string' },
        config: { type: 'object' },
        x: { type: 'integer', minimum: 0 }, y: { type: 'integer', minimum: 0 },
        w: { type: 'integer', minimum: 1 }, h: { type: 'integer', minimum: 1 },
      },
    },
  };
  const querySpecSchema = {
    type: 'object',
    description: 'Saved query that narrows the documents of the canvas within its path: { features: ["data/schema/task"], filters: [...], query: "text", sort: { sortBy, order } }.',
  };
  const presentation = {
    label: { type: 'string', maxLength: 200, description: 'Display label; the name stays the path segment.' },
    description: { type: 'string', maxLength: 2000 },
    color: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Hex colour, e.g. #3b82f6.' },
    querySpec: querySpecSchema,
    widgets: widgetsSchema,
  };

  fastify.get('/', {
    onRequest: [fastify.authenticate, requireWorkspaceRead()],
    schema: { querystring: { type: 'object', properties: { tree: { type: 'string' } } } },
  }, async (request, reply) => {
    try {
      const canvases = [];
      for (const tree of await candidateTrees(request, request.query.tree)) canvases.push(...canvasesOfTree(request, tree).map(summary));
      return send(reply, new ResponseObject().found(canvases, 'Canvases retrieved successfully', 200, canvases.length, canvases.length));
    } catch (error) {
      return fail(reply, error, 'Failed to list canvases');
    }
  });

  fastify.get('/widgets', {
    onRequest: [fastify.authenticate, requireWorkspaceRead()],
    config: { mcp: {
      name: 'canvas_widget_list',
      description: 'List the widget types a canvas can hold, with what each shows, its default size in grid cells and the JSON Schema of its config. Read it before setting widgets with canvas_create, canvas_update or canvas_widget_update. The a2ui type is an interface you compose (tables, text, cards, e-mail and document lists); its entry carries the A2UI catalog and how to write a surface.',
      args: { ...arg.workspace },
    } },
  }, async (request, reply) => {
    const types = listWidgets();
    return send(reply, new ResponseObject().found(types, 'Widget types retrieved successfully', 200, types.length, types.length));
  });

  fastify.post('/', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite()],
    config: { mcp: {
      name: 'canvas_create',
      description: 'Create a canvas: a named view the user can keep open beside their work. It sits at a tree path like a folder, shows the documents filed under that path (narrowed by querySpec) and presents them with widgets. The last path segment is the canvas name, e.g. /work/todays-todos. Without widgets it starts with a documents table. Show it on a screen with canvas_place.',
      args: { ...arg.workspace },
      only: ['path', 'tree', 'label', 'description', 'color', 'querySpec', 'widgets'],
    } },
    schema: {
      body: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', minLength: 2, description: 'Absolute path of the new canvas, e.g. /work/todays-todos. Parent paths are created when missing.' },
          tree: { type: 'string', description: 'Tree name or id. Omit for the default context tree.' },
          ...presentation,
        },
      },
    },
  }, async (request, reply) => {
    try {
      const body = request.body;
      const [tree] = await candidateTrees(request, body.tree || request.workspace.getTree().id);
      const path = normalizePath(body.path);
      const base = treeScopeBase(request);
      if (path === '/') throw inputError('path must name the canvas, e.g. /work/todays-todos');
      if (!inside(base, path) || path === base) throw inputError(`Path is outside the agent's bound scope (${base})`, 403);
      if (tree.getLayerForPath(path)) throw inputError(`Path already exists: ${path}. Use canvas_update to change a canvas.`, 409);
      const name = path.split('/').pop();
      const sameName = canvasesOfTree({ workspace: request.workspace }, tree).find(canvas => canvas.name === name);
      if (tree.type === 'context' && sameName) {
        throw inputError(`A canvas named "${name}" already exists in this tree at ${sameName.allPaths[0]}; canvases of one context tree share their name. Pick another name.`, 409);
      }
      const ui = uiFromWidgets(body.widgets || [{ type: 'documents-table' }]);
      const result = await tree.insertPath(path, { leafType: 'canvas', querySpec: body.querySpec, metadata: { ui } });
      if (result?.error) throw inputError(result.error);
      const layer = tree.getLayerForPath(path);
      const extra = Object.fromEntries(['label', 'description', 'color'].filter(key => body[key] !== undefined).map(key => [key, body[key]]));
      if (Object.keys(extra).length) await tree.updateLayer(layer.id, extra);
      const created = canvasesOfTree(request, tree).find(canvas => canvas.id === layer.id);
      return send(reply, new ResponseObject().created(detail(created), 'Canvas created'));
    } catch (error) {
      return fail(reply, error, 'Failed to create canvas');
    }
  });

  // Only a verified placement establishes a collection's root. A shared context
  // layer can have different parents on different screens.
  async function collectionSource(request) {
    const { tree, canvas } = await findCanvas(request);
    const { path, config = {} } = request.body || {};
    const problems = widgetProblems('collection', config);
    if (problems.length) throw inputError(problems.join('. '));
    if (!canvas.paths.includes(path)) throw inputError('Choose an accessible path of this canvas', 403);
    const parent = path.slice(0, path.lastIndexOf('/')) || '/';
    const base = treeScopeBase(request);
    if (!inside(base, parent)) throw inputError('Canvas parent is outside the bound path', 403);
    const options = base ? { scope: { context: request.workspace.getContextTreeSelector(base) } } : {};
    return { tree, parent, config, options, saved: canvas.querySpec || {} };
  }

  fastify.post('/:canvas/collection/sources', {
    onRequest: [fastify.authenticate, requireWorkspaceRead()],
  }, async (request, reply) => {
    try {
      const { tree, parent } = await collectionSource(request);
      let root = tree.buildJsonTree();
      for (const name of parent.split('/').filter(Boolean)) root = root?.children?.find(child => child.name === name);
      if (!root) throw inputError('Canvas parent no longer exists', 404);
      const folders = [];
      const visit = (node, prefix) => {
        for (const child of node.children || []) {
          const relative = prefix + child.name;
          if (child.type !== 'canvas') folders.push(relative);
          visit(child, relative + '/');
        }
      };
      visit(root, '');
      return send(reply, new ResponseObject().success({ parent, folders, treeType: tree.type }, 'Collection sources'));
    } catch (error) { return fail(reply, error, 'Cannot list collection sources'); }
  });

  async function collectionDocuments(request, ids) {
    const { tree, parent, config, options, saved } = await collectionSource(request);
    const { page = 1, browse = false } = request.body;
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000000 || typeof browse !== 'boolean') throw inputError('Use a positive integer page and boolean browse');
    const paths = (config.folders?.length ? config.folders : ['']).map(folder => {
      const path = folder ? (parent === '/' ? '/' : parent + '/') + folder : parent;
      if (folder) {
        const node = tree.getLayerForPath(path);
        if (!node || node.type === 'canvas') throw inputError('Subfolder unavailable: ' + folder, 404);
      }
      return { type: tree.type, tree: tree.id, path, recursive: tree.type === 'directory' && config.recursive === true };
    });
    const tag = config.tag && 'tag/' + config.tag.trim();
    const { features } = parseSpec({ features: saved.features });
    if (config.documentType) features.allOf.push(config.documentType);
    if (tag && !browse && !ids) features.allOf.push(tag);
    const limit = ids?.length || config.pageSize || 50;
    const documents = await request.workspace.list({
      paths, limit, offset: ids ? 0 : (page - 1) * limit,
      ...(ids ? { ids } : {}),
      features,
      filters: saved.filters || [],
      query: saved.query ?? saved.search ?? saved.q,
      ...(saved.sort?.sortBy ? { sortBy: saved.sort.sortBy, order: saved.sort.order || 'asc' } : {}),
    }, options);
    if (documents.error) throw inputError('Collection query failed', 500);
    return { documents, tag, parent };
  }

  fastify.post('/:canvas/collection', {
    onRequest: [fastify.authenticate, requireWorkspaceRead()],
  }, async (request, reply) => {
    try {
      const { documents, parent } = await collectionDocuments(request);
      return send(reply, new ResponseObject().success({
        parent, documents: documents.map(emailListPreview), totalCount: documents.totalCount ?? documents.length,
      }, 'Collection documents'));
    } catch (error) { return fail(reply, error, 'Cannot read collection'); }
  });

  fastify.post('/:canvas/collection/tag', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite()],
  }, async (request, reply) => {
    try {
      const { ids, action } = request.body || {};
      if (!Array.isArray(ids) || !ids.length || ids.length > 200 || ids.some(id => !Number.isSafeInteger(id) || id < 1)) throw inputError('Supply 1–200 positive document ids');
      if (!['add', 'remove'].includes(action)) throw inputError('Use action add or remove');
      const { documents, tag } = await collectionDocuments(request, ids);
      if (!tag) throw inputError('Bind a collection tag first');
      const allowed = new Map(documents.map(doc => [doc.id, doc]));
      if (!ids.every(id => allowed.has(id))) throw inputError('Selection outside the collection source', 403);
      // Persist asserted features so the tag editor and membership index agree.
      const key = normalizeBitmapKey(tag);
      const updates = [];
      for (const id of new Set(ids)) {
        const { schema, schemaVersion, features = [] } = allowed.get(id);
        const matches = feature => normalizeBitmapKey(feature) === key;
        if (features.some(matches) === (action === 'add')) continue;
        updates.push({ id, schema, schemaVersion, features: action === 'add' ? [...features, tag] : features.filter(feature => !matches(feature)) });
      }
      if (updates.length) await request.workspace.putMany(updates, { context: null, directory: null });
      return send(reply, new ResponseObject().success({ ids }, 'Collection tag updated'));
    } catch (error) { return fail(reply, error, 'Cannot change collection tags'); }
  });

  fastify.get('/:canvas', {
    onRequest: [fastify.authenticate, requireWorkspaceRead()],
    config: { mcp: {
      name: 'canvas_get',
      description: 'Get one canvas: its paths, saved query, widgets with their position and config, and playback (where the user stopped in each audio or video file played on it, in seconds). Read it before canvas_update, which replaces the whole widget list.',
      args: canvasArgs,
    } },
    schema: { querystring: { type: 'object', properties: { tree: { type: 'string' } } } },
  }, async (request, reply) => {
    try {
      const { canvas } = await findCanvas(request);
      return send(reply, new ResponseObject().found(detail(canvas), 'Canvas retrieved successfully'));
    } catch (error) {
      return fail(reply, error, 'Failed to get canvas');
    }
  });

  fastify.patch('/:canvas', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite()],
    config: { mcp: {
      name: 'canvas_update',
      description: 'Change what a canvas shows: its widgets, saved query, label, description or colour, or rename it. Every screen showing the canvas updates live. Only the fields given change; widgets, when given, is the complete new list. To change one widget and leave the others alone use canvas_widget_update.',
      args: canvasArgs,
    } },
    schema: {
      querystring: { type: 'object', properties: { tree: { type: 'string' } } },
      body: {
        type: 'object',
        minProperties: 1,
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 200, pattern: '^[^/]+$', description: 'New name: the path segment of the canvas.' },
          ...presentation,
        },
      },
    },
  }, async (request, reply) => {
    try {
      const { tree, canvas } = await findCanvas(request);
      requireWholeCanvas(request, canvas);
      const { name, widgets, ...fields } = request.body;
      const updates = Object.fromEntries(['label', 'description', 'color', 'querySpec'].filter(key => fields[key] !== undefined).map(key => [key, fields[key]]));
      if (widgets !== undefined) updates.metadata = { ...canvas.metadata, ui: uiFromWidgets(widgets, canvas.metadata.ui) };
      if (Object.keys(updates).length) await tree.updateLayer(canvas.id, updates);
      if (name !== undefined && name !== canvas.name) {
        if (tree.type === 'context') {
          await tree.renameLayer(canvas.id, name);
        } else {
          const from = canvas.allPaths[0];
          const result = await tree.movePath(from, `${from.split('/').slice(0, -1).join('/')}/${name}`);
          if (result?.error) throw inputError(result.error);
        }
      }
      const updated = canvasesOfTree(request, tree).find(entry => entry.id === canvas.id);
      return send(reply, new ResponseObject().success(detail(updated), 'Canvas updated'));
    } catch (error) {
      return fail(reply, error, 'Failed to update canvas');
    }
  });

  fastify.patch('/:canvas/widgets/:widget', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite()],
    config: { mcp: {
      name: 'canvas_widget_update',
      description: 'Change one widget of a canvas and leave the others as they are: its config (what it shows or plays), its position or its size. Screens showing the canvas update in place, so other widgets keep their state, e.g. a player keeps playing. The widget id comes from canvas_get.',
      args: { ...canvasArgs, ':widget': { name: 'widget', description: 'Widget id, as canvas_get returns it.' } },
    } },
    schema: {
      querystring: { type: 'object', properties: { tree: { type: 'string' } } },
      body: {
        type: 'object',
        minProperties: 1,
        additionalProperties: false,
        properties: {
          config: { type: 'object', description: 'Config fields to set, as canvas_widget_list describes them for the widget type. Fields left out keep their value; a field set to null is removed.' },
          type: { type: 'string', description: 'Turn the widget into another type; its config starts empty.' },
          x: { type: 'integer', minimum: 0, maximum: 11 },
          y: { type: 'integer', minimum: 0 },
          w: { type: 'integer', minimum: 1, maximum: 12 },
          h: { type: 'integer', minimum: 1, maximum: 100 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const { tree, canvas } = await findCanvas(request);
      requireWholeCanvas(request, canvas);
      const ui = uiWithWidget(canvas.metadata.ui, request.params.widget, request.body);
      await tree.updateLayer(canvas.id, { metadata: { ...canvas.metadata, ui } });
      const widget = widgetsFromUi(ui).find(entry => entry.id === request.params.widget);
      return send(reply, new ResponseObject().success(widget, 'Widget updated'));
    } catch (error) {
      return fail(reply, error, 'Failed to update widget');
    }
  });

  fastify.put('/:canvas/playback/:documentId', {
    onRequest: [fastify.authenticate, requireWorkspaceWrite()],
    schema: {
      params: { type: 'object', required: ['canvas', 'documentId'], properties: { id: { type: 'string' }, canvas: { type: 'string' }, documentId: { type: 'integer', minimum: 1 } } },
      querystring: { type: 'object', properties: { tree: { type: 'string' } } },
      body: {
        type: 'object',
        required: ['position'],
        additionalProperties: false,
        properties: {
          position: { type: 'number', minimum: 0, description: 'Seconds played. Near the start or the end forgets the position.' },
          duration: { type: 'number', minimum: 0, description: 'Length of the media in seconds, when known.' },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const { tree, canvas } = await findCanvas(request);
      requireWholeCanvas(request, canvas);
      const playback = playbackWith(canvas.metadata.playback, request.params.documentId, { position: request.body.position, duration: request.body.duration || 0 });
      await tree.updateLayer(canvas.id, { metadata: { ...canvas.metadata, playback } });
      return send(reply, new ResponseObject().success(playback, 'Playback position saved'));
    } catch (error) {
      return fail(reply, error, 'Failed to save playback position');
    }
  });
}
