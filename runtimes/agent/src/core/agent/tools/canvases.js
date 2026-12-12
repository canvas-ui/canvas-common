import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';

// Canvases are workspace content (read / write permission, path binding);
// devices, screens and placement are the user's and need the "screens"
// permission on the connection. The server enforces both.
export function createCanvasSurfaceTools({ client, workspaceParams, resolveWorkspace, basePath, permissions, scopedPath, toolResult, toolError }) {
    const writable = permissions?.includes('write');
    const screens = permissions?.includes('screens');
    const string = description => Type.String({ minLength: 1, description });
    const optional = description => Type.Optional(string(description));
    const pick = (p, keys) => Object.fromEntries(keys.filter(key => p[key] !== undefined).map(key => [key, p[key]]));
    const canvas = { canvas: string('Canvas name or id from canvas_canvas_list.'), tree: optional('Tree name or id. Only needed when two trees hold a canvas of the same name.') };
    const screen = { screen: string('Screen address device/screen, e.g. workstation/screen0, or a screen id from canvas_screen_list.') };
    const id = { id: optional('Your own id for this call. Repeating a call with the same id has no second effect.') };
    const widget = Type.Object({
        id: Type.Optional(Type.String({ description: 'Keep the id of a widget you only reconfigure.' })),
        type: string('Widget type from canvas_canvas_widget_list.'),
        config: Type.Optional(Type.Object({}, { additionalProperties: true })),
        x: Type.Optional(Type.Integer({ minimum: 0 })), y: Type.Optional(Type.Integer({ minimum: 0 })),
        w: Type.Optional(Type.Integer({ minimum: 1 })), h: Type.Optional(Type.Integer({ minimum: 1 })),
    }, { additionalProperties: false });
    const content = {
        label: Type.Optional(Type.String({ description: 'Display label.' })),
        description: Type.Optional(Type.String()),
        color: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: 'Hex colour, e.g. #3b82f6.' })),
        querySpec: Type.Optional(Type.Object({}, { additionalProperties: true, description: 'Saved query narrowing the documents of the canvas within its path: { features: ["data/schema/task"], query: "text", sort: { sortBy, order } }.' })),
        widgets: Type.Optional(Type.Array(widget, { maxItems: 64, description: 'The complete widget list; widgets left out are removed. The grid is 12 columns wide, w and h are in cells, and a widget without x and y is laid out left to right.' })),
    };
    const commandNote = 'Returns a command with a state: requested (the screen is offline and gets it when it reconnects), delivered, executed, failed (with a reason) or expired. Check it with canvas_command_get.';
    const canvasesUrl = p => `/workspaces/${encodeURIComponent(resolveWorkspace(p))}/canvases`;
    const canvasUrl = p => `${canvasesUrl(p)}/${encodeURIComponent(p.canvas)}`;
    const screenUrl = p => `/screens/${encodeURIComponent(p.screen)}`;
    const tools = [];
    function add(enabled, name, description, parameters, method, url, options = () => ({})) {
        if (!enabled) return;
        tools.push(defineTool({
            name: `canvas_${name}`, label: `Canvas ${name.replaceAll('_', ' ')}`,
            description, parameters: Type.Object(parameters, { additionalProperties: false }),
            async execute(_id, params, signal) {
                try { return toolResult((await client.request(method, url(params), { ...options(params), signal })).payload); }
                catch (error) { return toolError(error); }
            },
        }));
    }

    add(true, 'canvas_list', 'List the canvases you can use. A canvas is a named view the user keeps open beside their work: a saved query over a tree path, presented by widgets. Each entry has its name, its workspace-absolute paths and shownOn: the screens showing it right now.',
        {}, 'GET', () => '/canvases');
    add(true, 'canvas_get', 'Get one canvas: its paths, saved query and widgets with their position and config. Read it before canvas_canvas_update, which replaces the whole widget list.',
        { ...workspaceParams, ...canvas }, 'GET', canvasUrl, p => ({ query: pick(p, ['tree']) }));
    add(true, 'canvas_widget_list', 'List the widget types a canvas can hold, with what each shows, its default size in grid cells and the JSON Schema of its config.',
        { ...workspaceParams }, 'GET', p => `${canvasesUrl(p)}/widgets`);
    add(writable, 'canvas_create', 'Create a canvas at a tree path. It shows the documents filed under that path (narrowed by querySpec) through its widgets; without widgets it starts with a documents table. The last path segment is the canvas name. Show it to the user with canvas_canvas_place.',
        { ...workspaceParams, path: string('Path of the new canvas relative to your binding, e.g. /todays-todos.'), tree: optional('Tree name or id; omitted selects the default context tree.'), ...content },
        'POST', canvasesUrl, p => ({ body: { ...pick(p, ['tree', ...Object.keys(content)]), path: scopedPath(basePath, p.path) } }));
    add(writable, 'canvas_update', 'Change what a canvas shows: its widgets, saved query, label, description or colour, or rename it. Every screen showing the canvas updates live. Only the fields given change; to change one widget use canvas_canvas_widget_update. A canvas that is also used outside your binding cannot be changed.',
        { ...workspaceParams, ...canvas, name: optional('New name: the path segment of the canvas.'), ...content },
        'PATCH', canvasUrl, p => ({ query: pick(p, ['tree']), body: pick(p, ['name', ...Object.keys(content)]) }));
    add(writable, 'canvas_widget_update', 'Change one widget of a canvas and leave the others as they are: its config (what it shows or plays), its position or its size. Screens showing the canvas update in place, so other widgets keep their state. The widget id comes from canvas_canvas_get.',
        { ...workspaceParams, ...canvas, widget: string('Widget id, as canvas_canvas_get returns it.'),
            config: Type.Optional(Type.Object({}, { additionalProperties: true, description: 'Config fields to set, as canvas_canvas_widget_list describes them for the widget type. Fields left out keep their value; a field set to null is removed.' })),
            type: optional('Turn the widget into another type; its config starts empty.'),
            x: Type.Optional(Type.Integer({ minimum: 0, maximum: 11 })), y: Type.Optional(Type.Integer({ minimum: 0 })),
            w: Type.Optional(Type.Integer({ minimum: 1, maximum: 12 })), h: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) },
        'PATCH', p => `${canvasUrl(p)}/widgets/${encodeURIComponent(p.widget)}`, p => ({ query: pick(p, ['tree']), body: pick(p, ['config', 'type', 'x', 'y', 'w', 'h']) }));

    add(screens, 'device_list', 'List the devices of your user with name, platform, when each was last seen, whether it is online and its screens.', {}, 'GET', () => '/auth/devices');
    add(screens, 'screen_list', 'List the screens of your user\'s devices: every browser tab, app window or phone with Canvas open. Each has its address device/screen, whether it is online, its viewArea (size, orientation, input kinds, audio, foreground or hidden) and the canvas placed on it.',
        { device: optional('Only the screens of this device: name or id.') }, 'GET', () => '/screens', p => ({ query: pick(p, ['device']) }));
    add(screens, 'screen_rename', 'Give a screen a name of the user\'s choice. A named screen keeps its address while it is offline.',
        { ...screen, name: string('New screen name, without "/".') }, 'PATCH', screenUrl, p => ({ body: { name: p.name } }));
    add(screens, 'canvas_place', `Show a canvas on a screen and keep it there while the user navigates elsewhere. One canvas per screen: it replaces the one shown there, and a canvas shown on another screen moves. An offline screen shows it when it comes back. ${commandNote}`,
        { ...workspaceParams, ...screen, ...canvas, path: optional('Which of the canvas\'s workspace-absolute paths to show it through, when it has several.'),
            region: Type.Optional(Type.Union([Type.Literal('side'), Type.Literal('full')], { description: 'side (default): a pane beside the user\'s current view. full: the whole screen.' })), ...id },
        'PUT', p => `${screenUrl(p)}/canvas`, p => ({ body: { ...pick(p, ['canvas', 'tree', 'path', 'region', 'id']), workspace: resolveWorkspace(p) } }));
    add(screens, 'canvas_release', `Take the placed canvas off a screen; the canvas itself is kept. ${commandNote}`,
        { ...screen, ...id }, 'DELETE', p => `${screenUrl(p)}/canvas`, p => ({ query: pick(p, ['id']) }));
    add(screens, 'screen_command', `Send a typed command to a screen. canvas.openDocuments opens a document in the screen's main view for the user to read, and a second one beside it (needs documentIds). canvas.setContext shows the placed canvas through another of its paths (needs path). ${commandNote}`,
        { ...workspaceParams, ...screen, type: Type.Union([Type.Literal('canvas.openDocuments'), Type.Literal('canvas.setContext')]),
            documentIds: Type.Optional(Type.Array(Type.Integer(), { minItems: 1, maxItems: 2, description: 'canvas.openDocuments: id of the document to open, and optionally of a second one to open beside it.' })),
            path: optional('canvas.setContext: one of the workspace-absolute paths of the placed canvas.'),
            expiresIn: Type.Optional(Type.Integer({ minimum: 1, maximum: 604800, description: 'canvas.openDocuments: seconds an offline screen may take to come back. Default 900.' })), ...id },
        'POST', p => `${screenUrl(p)}/commands`, p => ({ body: { ...pick(p, ['type', 'documentIds', 'path', 'expiresIn', 'id']), ...(p.type === 'canvas.openDocuments' ? { workspace: resolveWorkspace(p) } : {}) } }));
    add(screens, 'command_get', 'Get the state of a command returned by canvas_canvas_place, canvas_canvas_release or canvas_screen_command: requested, delivered, executed, prepared (waiting for the user), failed with a reason, or expired.',
        { id: string('Command id.') }, 'GET', p => `/screens/commands/${encodeURIComponent(p.id)}`);
    return tools;
}
