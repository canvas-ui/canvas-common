'use strict';

/**
 * A2UI on canvases: an `a2ui` widget holds one A2UI v1.0 surface, drawn with
 * the Canvas catalog (the A2UI basic catalog plus Canvas components that show
 * workspace documents). The widget config is the surface's state:
 *
 *   components  the `components` of an A2UI `updateComponents` message
 *   dataModel   the `value` of an `updateDataModel` message at path "/"
 *
 * This module is what servers validate a surface with and what agents read to
 * learn the catalog (listWidgets puts `a2uiGuide()` on the a2ui entry).
 * canvas-web implements the same components; their names and properties here
 * are the contract.
 */
import basicCatalog from './a2ui/basic-catalog.js';

export const A2UI_VERSION = '1.0';
export const CANVAS_A2UI_CATALOG_ID = 'urn:augmentd:canvas:a2ui:catalog:v1';
export const A2UI_MAX_COMPONENTS = 300;
export const A2UI_MAX_CONFIG_BYTES = 256 * 1024;

const documentIdsProperty = what => ({
    description: `Document ids to ${what}, newest first is not implied: they are shown in this order. A literal array of integers or {"@path": "/ids"}. Left out: the documents filed under the canvas.`,
    oneOf: [
        { type: 'array', maxItems: 200, items: { type: 'integer', minimum: 1 } },
        { $ref: 'common_types.json#/$defs/DataBinding' },
    ],
});
const limitProperty = (what, defaultValue) => ({ type: 'integer', minimum: 1, maximum: 200, default: defaultValue, description: `How many ${what} to show at most.` });

/** Canvas components, in the catalog's JSON Schema form. */
function component(name, description, properties, required = []) {
    return {
        type: 'object', description,
        properties: { component: { const: name }, ...properties, weight: { $ref: '#/$defs/Weight' } },
        required: ['component', ...required],
    };
}

const dynamic = { $ref: 'common_types.json#/$defs/DynamicValue' };
const text = { $ref: 'common_types.json#/$defs/DynamicString' };
const coordinates = { latitude: { type: 'number', minimum: -90, maximum: 90 }, longitude: { type: 'number', minimum: -180, maximum: 180 } };
const CANVAS_COMPONENTS = {
    Drawing: component('Drawing', 'Open a saved Canvas drawing for editing. While the editor is open use drawing_suggest with the same documentId to offer editable shapes.', { documentId: { type: 'integer', minimum: 1 } }, ['documentId']),
    McpApp: component('McpApp', 'Open a self-contained MCP Apps HTML resource stored as a workspace document. Pass a JSON object as input. The app receives tool input only, with no tool access. Use native Canvas components for privileged actions.', {
        documentId: { type: 'integer', minimum: 1 }, input: dynamic,
    }, ['documentId']),
    Chart: component('Chart', 'Interactive chart with tooltips. points is an array of {label: string, value: number}, up to 1000 points. Use a binding for live updates. For graph edges add group (target node, label is the source); for heatmap cells add group (row, label is the column).', {
        kind: { enum: ['line', 'bar', 'pie', 'scatter', 'graph', 'heatmap'] }, points: dynamic, title: text,
    }, ['kind', 'points']),
    Metric: component('Metric', 'A labelled value with optional trend text and sparkline history (array of {label, value}).', { label: text, value: dynamic, trend: text, history: dynamic }, ['label', 'value']),
    Weather: component('Weather', 'Current temperature and wind, refreshed every 15 minutes from Open-Meteo. Coordinates are sent to Open-Meteo.', {
        ...coordinates, label: text,
    }, ['latitude', 'longitude', 'label']),
    Map: component('Map', 'Pan and zoom an OpenStreetMap location. The label opens on tap.', {
        ...coordinates, label: text,
    }, ['latitude', 'longitude', 'label']),
    ImageGallery: component('ImageGallery', 'Workspace image document ids in display order. Tap to open or browse.', {
        documentIds: documentIdsProperty('display'),
    }, ['documentIds']),
    MediaPlayer: component('MediaPlayer', 'Play, pause, skip and select workspace tracks. For a virtual folder, look up playable documents first and pass their ids in playlist order. Omit documentIds for this canvas.', {
        documentIds: documentIdsProperty('play'), documentId: { type: 'integer', minimum: 1 }, autoplay: { type: 'boolean' },
    }),
    EmailReply: component('EmailReply', 'User-editable plain text reply to an email document with To, Cc, Bcc and Send. The user must press Send. Never include sensitive draft text on a shared canvas.', {
        documentId: { type: 'integer', minimum: 1 }, text,
    }, ['documentId', 'text']),
    Approval: component('Approval', 'Approve or reject one real pending action. Use the actionId from approval_request or an existing pending action. The server supplies the question and details.', {
        actionId: text,
    }, ['actionId']),
    DataSource: component('DataSource', 'Refresh a canvas document query every minute and on demand. Set name to a simple identifier, e.g. tracks. Bind to /tracks/ids, /tracks/rows (id, title) or /tracks/count. Reserve this key for the source.', {
        name: { type: 'string' }, query: { type: 'string' }, limit: limitProperty('documents', 20),
    }, ['name']),
    DataTable: {
        type: 'object',
        description: 'A table of rows the agent provides, e.g. a summary it worked out. Each row is an object; columns pick and label its fields. A row whose documentKey field holds a document id opens that document when tapped.',
        properties: {
            component: { const: 'DataTable' },
            columns: {
                type: 'array',
                minItems: 1,
                maxItems: 20,
                description: 'The columns, left to right.',
                items: {
                    type: 'object',
                    properties: {
                        key: { type: 'string', description: 'The row field shown in this column.' },
                        label: { type: 'string', description: 'The column heading. Default: the key.' },
                        align: { type: 'string', enum: ['start', 'end'], default: 'start', description: 'end for numbers and dates.' },
                    },
                    required: ['key'],
                    additionalProperties: false,
                },
            },
            rows: {
                description: 'The rows: a literal array of objects, or {"@path": "/rows"} to read them from the data model.',
                oneOf: [
                    { type: 'array', maxItems: 500, items: { type: 'object' } },
                    { $ref: 'common_types.json#/$defs/DataBinding' },
                ],
            },
            documentKey: { type: 'string', description: 'The row field holding a document id; tapping the row opens that document.' },
            weight: { $ref: '#/$defs/Weight' },
        },
        required: ['component', 'columns', 'rows'],
    },
    EmailList: {
        type: 'object',
        description: 'E-mails as a list (sender, subject, date, preview), newest first; a tap opens the message.',
        properties: {
            component: { const: 'EmailList' },
            documentIds: documentIdsProperty('list instead of the newest e-mails of the canvas'),
            limit: limitProperty('e-mails', 20),
            weight: { $ref: '#/$defs/Weight' },
        },
        required: ['component'],
    },
    DocumentList: {
        type: 'object',
        description: 'Documents of any type as a list with title and type, most recently changed first; a tap opens the document.',
        properties: {
            component: { const: 'DocumentList' },
            documentIds: documentIdsProperty('list instead of the most recently changed documents of the canvas'),
            limit: limitProperty('documents', 10),
            weight: { $ref: '#/$defs/Weight' },
        },
        required: ['component'],
    },
};

/** Fields every component may carry besides its own properties. */
const COMMON_FIELDS = new Set(['id', 'component', '@accessibility', '@metadata', '@checks', '@catalogId']);
const ID_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A component schema with its `allOf` parts folded into one properties/required pair. */
function flatten(schema) {
    const parts = [schema, ...(schema.allOf || [])].filter(part => part.properties);
    return {
        description: schema.description || parts.find(part => part.description)?.description || '',
        properties: Object.assign({}, ...parts.map(part => part.properties)),
        required: [...new Set(parts.flatMap(part => part.required || []))].filter(name => name !== 'component'),
    };
}

const COMPONENTS = Object.freeze(Object.fromEntries(
    Object.entries({ ...basicCatalog.components, ...CANVAS_COMPONENTS }).map(([name, schema]) => [name, flatten(schema)]),
));

/** The names of the components a Canvas surface can use. */
export const A2UI_COMPONENT_NAMES = Object.freeze(Object.keys(COMPONENTS));

const refName = schema => (typeof schema?.$ref === 'string' ? schema.$ref.split('/').pop() : null);

/** A one-line type of a property, as an agent reads it. */
function typeOf(schema) {
    const ref = refName(schema);
    if (ref === 'Child' || ref === 'ComponentId') return 'component id';
    if (ref === 'ChildList') return 'array of component ids, or {"path": "/list", "componentId": "template"}';
    if (ref === 'Weight') return 'number (flex weight inside a Row or Column)';
    if (ref) return ref;
    if (schema.enum) return schema.enum.join(' | ');
    if (schema.oneOf) return schema.oneOf.map(typeOf).join(' or ');
    if (schema.type === 'array' && schema.items?.properties) {
        return `array of { ${Object.entries(schema.items.properties).map(([key, item]) => `${key}${schema.items.required?.includes(key) ? '' : '?'}: ${typeOf(item)}`).join(', ')} }`;
    }
    if (schema.type === 'array') return `array of ${schema.items ? typeOf(schema.items) : 'values'}`;
    return schema.type || 'value';
}

function describeProperty(name, schema, required) {
    const parts = [typeOf(schema)];
    if (required) parts.push('required');
    if (schema.default !== undefined) parts.push(`default ${JSON.stringify(schema.default)}`);
    return parts.join(', ');
}

const GUIDE_TEXT = [
    'An a2ui widget is one A2UI v1.0 surface. config.components is the components array of an updateComponents message; config.dataModel is the data model (the value of updateDataModel at "/"). Do not send createSurface or other messages: the widget is the surface.',
    'Components form a flat list. Exactly one has id "root". A component names its children by id ("child": "title", "children": ["a", "b"]); children are never nested inline. Ids are letters, digits and _, not starting with a digit.',
    'Properties typed DynamicString, DynamicNumber, DynamicBoolean, DynamicStringList or DynamicValue take a literal, a data binding {"@path": "/project/name"} (JSON Pointer into dataModel) or a function call {"@call": "formatDate", "args": {"value": {"@path": "/due"}, "format": "d MMM"}}.',
    'Repeat a template over a list: "children": {"path": "/threads", "componentId": "threadRow"}; inside the template, relative paths ({"@path": "subject"}) read the current item.',
    'On public shares, surfaces containing Approval, EmailReply or McpApp are private. Put public charts in a separate widget.',
    'Use Approval, EmailReply and MediaPlayer for user actions. A Button needs an action. Only {"functionCall": {"@call": "openUrl", "args": {"url": "https://..."}}} does something on a canvas today; event actions reach no agent yet.',
    'To change only the data, call canvas_widget_update with config.dataModel; the components stay. Sending config.components replaces the whole component list.',
].join('\n');

const EXAMPLE = {
    components: [
        { id: 'root', component: 'Column', children: ['title', 'summary', 'mail'] },
        { id: 'title', component: 'Text', text: { '@call': 'formatString', args: { value: 'Project ${/project}: open threads' } } },
        { id: 'summary', component: 'DataTable', columns: [{ key: 'subject', label: 'Thread' }, { key: 'last', label: 'Last reply', align: 'end' }, { key: 'status' }], rows: { '@path': '/threads' }, documentKey: 'id' },
        { id: 'mail', component: 'EmailList', documentIds: { '@path': '/recent' }, limit: 5 },
    ],
    dataModel: {
        project: 'Atlas',
        threads: [{ id: 101, subject: 'Kickoff dates', last: '9 Dec', status: 'waiting on client' }],
        recent: [101, 117, 120],
    },
};

/**
 * What an agent needs to write a surface: how the config maps to A2UI, every
 * component with its properties, the functions, and an example.
 */
export function a2uiGuide() {
    return {
        version: A2UI_VERSION,
        catalogId: CANVAS_A2UI_CATALOG_ID,
        howTo: GUIDE_TEXT,
        guidelines: basicCatalog.instructions.split('## Examples')[0].trim(),
        components: Object.fromEntries(Object.entries(COMPONENTS).map(([name, { description, properties, required }]) => [name, {
            description,
            properties: Object.fromEntries(Object.entries(properties)
                .filter(([key]) => key !== 'component')
                .map(([key, schema]) => [key, describeProperty(key, schema, required.includes(key))])),
        }])),
        functions: Object.fromEntries(Object.entries(basicCatalog.functions).map(([name, fn]) => {
            const args = fn.properties?.args?.properties || {};
            const requiredArgs = fn.properties?.args?.required || [];
            const signature = Object.keys(args).map(arg => (requiredArgs.includes(arg) ? arg : `${arg}?`)).join(', ');
            return [name, `${name}(${signature}) -> ${fn.returnType}. ${fn.description || ''}`.trim()];
        })),
        example: EXAMPLE,
    };
}

/** The component ids a property value refers to, by the property's schema. */
function childRefs(value, schema) {
    const ref = refName(schema);
    if (ref === 'Child' || ref === 'ComponentId') return typeof value === 'string' ? [value] : [];
    if (ref === 'ChildList') {
        if (Array.isArray(value)) return value.filter(item => typeof item === 'string');
        return typeof value?.componentId === 'string' ? [value.componentId] : [];
    }
    if (schema?.type === 'array' && Array.isArray(value) && schema.items?.properties) {
        return value.flatMap(item => Object.entries(schema.items.properties).flatMap(([key, itemSchema]) => childRefs(item?.[key], itemSchema)));
    }
    return [];
}

const isBinding = value => value !== null && typeof value === 'object' && !Array.isArray(value) && ('@path' in value || '@call' in value);

/** A literal value that breaks a string enum or a simple type; bindings and calls pass. */
function literalProblem(value, schema) {
    if (isBinding(value) || refName(schema)) return null;
    if (schema.enum && !schema.enum.includes(value)) return `must be one of: ${schema.enum.join(', ')}`;
    if (schema.type === 'integer' && !Number.isSafeInteger(value)) return 'must be an integer';
    if (schema.minimum !== undefined && value < schema.minimum) return `must be at least ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `must be at most ${schema.maximum}`;
    if (schema.oneOf) {
        const array = schema.oneOf.find(option => option.type === 'array');
        if (array && array.items?.type === 'integer' && (!Array.isArray(value) || value.length > array.maxItems || value.some(id => !Number.isSafeInteger(id) || id < 1))) {
            return `needs up to ${array.maxItems} positive document ids or a binding`;
        }
    }
    if (schema.type === 'array' && !Array.isArray(value)) return 'must be an array';
    if (schema.type === 'array' && schema.minItems && value.length < schema.minItems) return `needs at least ${schema.minItems} item${schema.minItems === 1 ? '' : 's'}`;
    if (schema.type === 'array' && schema.maxItems && value.length > schema.maxItems) return `takes at most ${schema.maxItems} items`;
    if (schema.type === 'array' && schema.items?.required) {
        const index = value.findIndex(item => !item || typeof item !== 'object' || schema.items.required.some(key => item[key] === undefined));
        if (index >= 0) return `[${index}] needs ${schema.items.required.join(', ')}`;
    }
    if (schema.type === 'string' && typeof value !== 'string') return 'must be a string';
    if ((schema.type === 'integer' || schema.type === 'number') && typeof value !== 'number') return `must be ${schema.type === 'integer' ? 'an integer' : 'a number'}`;
    if (schema.type === 'boolean' && typeof value !== 'boolean') return 'must be true or false';
    return null;
}

/**
 * What is wrong with an a2ui widget config, as sentences an agent can act on;
 * empty when it is valid. Checks the structure, component names, required and
 * unknown properties, literal enum values and that every child id exists.
 */
export function a2uiProblems(config = {}) {
    const problems = [];
    let size = 0;
    try { size = JSON.stringify(config).length; } catch { return ['config must be plain JSON']; }
    if (size > A2UI_MAX_CONFIG_BYTES) problems.push(`config is ${Math.round(size / 1024)} KB; a surface takes at most ${A2UI_MAX_CONFIG_BYTES / 1024} KB. Show fewer rows or pass document ids instead of documents.`);
    const { components, dataModel } = config;
    if (dataModel !== undefined && (dataModel === null || typeof dataModel !== 'object' || Array.isArray(dataModel))) problems.push('config.dataModel must be an object');
    if (components === undefined) return problems;
    if (!Array.isArray(components)) return [...problems, 'config.components must be an array of A2UI components'];
    if (components.length > A2UI_MAX_COMPONENTS) problems.push(`config.components holds ${components.length} components; at most ${A2UI_MAX_COMPONENTS}`);

    const ids = new Set();
    const refs = [];
    for (const [index, component] of components.entries()) {
        const at = `config.components[${index}]`;
        if (!component || typeof component !== 'object' || Array.isArray(component)) { problems.push(`${at} must be an object { id, component, ... }`); continue; }
        const { id, component: name } = component;
        if (typeof id !== 'string' || !ID_PATTERN.test(id)) { problems.push(`${at}.id must be letters, digits and _, not starting with a digit`); continue; }
        if (ids.has(id)) problems.push(`${at}: id "${id}" is used twice`);
        ids.add(id);
        const def = typeof name === 'string' && Object.hasOwn(COMPONENTS, name) ? COMPONENTS[name] : null;
        if (!def) { problems.push(`${at} (${id}): "${name}" is not a component. Use one of: ${A2UI_COMPONENT_NAMES.join(', ')}`); continue; }
        if (name === 'DataSource' && (typeof component.name !== 'string' || !ID_PATTERN.test(component.name || '') || Object.hasOwn(Object.prototype, component.name))) problems.push(`${at}: DataSource.name must be a simple identifier`);
        if (name === 'Chart' && !isBinding(component.points) && component.points !== undefined &&
            (!Array.isArray(component.points) || component.points.length > 1000 || component.points.some(p => typeof p?.label !== 'string' || !Number.isFinite(p.value)))) {
            problems.push(`${at}: Chart.points needs up to 1000 {label: string, value: number} entries or a data binding`);
        }
        if (name === 'Chart' && ['graph', 'heatmap'].includes(component.kind) && Array.isArray(component.points) &&
            component.points.some(p => typeof p?.group !== 'string' || !p.group)) problems.push(`${at}: each ${component.kind} point needs a group`);
        for (const key of Object.keys(component)) {
            if (COMMON_FIELDS.has(key)) continue;
            if (!Object.hasOwn(def.properties, key)) { problems.push(`${at} (${id}): ${name} has no property "${key}". It takes: ${Object.keys(def.properties).filter(prop => prop !== 'component').join(', ')}`); continue; }
            const problem = literalProblem(component[key], def.properties[key]);
            if (problem) problems.push(`${at} (${id}): ${name}.${key} ${problem}`);
            refs.push(...childRefs(component[key], def.properties[key]).map(child => ({ at, id, child })));
        }
        for (const key of def.required) if (component[key] === undefined) problems.push(`${at} (${id}): ${name} needs "${key}"`);
    }
    if (components.length && !ids.has('root')) problems.push('config.components needs a component with id "root": the top of the surface');
    for (const { at, id, child } of refs) if (!ids.has(child)) problems.push(`${at} (${id}) refers to "${child}", which is not a component id here`);
    return problems;
}
