'use strict';

import { A2UI_MAX_COMPONENTS, a2uiGuide, a2uiProblems } from './a2ui.js';

/**
 * The widget catalog: every widget type a canvas can hold. One entry is what
 * a client needs to place the widget (title, size on the grid) and what a
 * writer needs to configure it (a JSON Schema for `config`). Servers validate
 * against it, clients register a renderer per type, agents read it to learn
 * what they can put on a canvas.
 *
 * A canvas is a 12-column grid; sizes are in grid cells.
 */
export const GRID_COLUMNS = 12;

const integer = (description, { minimum = 1, maximum, defaultValue } = {}) =>
    ({ type: 'integer', minimum, ...(maximum ? { maximum } : {}), ...(defaultValue !== undefined ? { default: defaultValue } : {}), description });
const boolean = (description, defaultValue) => ({ type: 'boolean', default: defaultValue, description });
const config = (properties = {}) => ({ type: 'object', additionalProperties: false, properties });

const documentIds = what => ({
    type: 'array',
    maxItems: 200,
    items: { type: 'integer', minimum: 1 },
    description: `Document ids to ${what} instead of the documents filed under the canvas: any document of the workspace, in this order.`,
});

export const WIDGETS = Object.freeze({
    'documents-table': {
        title: 'Documents',
        description: 'The documents of the canvas as a table, cards or tiles, with paging and sorting.',
        size: { w: 8, h: 6, minW: 4, minH: 3 },
        mobileHeight: 0.9,
        config: config({
            pageSize: integer('Documents per page.', { maximum: 500, defaultValue: 50 }),
            viewMode: { type: 'string', enum: ['table', 'card', 'tile'], default: 'table', description: 'How the documents are laid out.' },
        }),
    },
    collection: {
        title: 'Collection',
        description: 'Documents from the canvas parent or selected folders below it. A tag links chosen documents without moving them.',
        size: { w: 8, h: 6, minW: 4, minH: 3 },
        mobileHeight: 0.9,
        config: config({
            title: { type: 'string', maxLength: 100, default: 'Collection', description: 'Display name, independent of the membership tag.' },
            tag: { type: 'string', maxLength: 100, description: 'Tag without tag/ prefix. Omit for all matches.' },
            documentType: { type: 'string', maxLength: 200, description: 'Required bitmap such as data/schema/file or data/mime/image.' },
            folders: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 1024 }, description: 'Relative subfolders, e.g. ["2025/01","2026"]. Empty selects the parent.' },
            recursive: boolean('Include directory descendants. Context paths already include descendants.', false),
            pageSize: integer('Documents per page.', { maximum: 200, defaultValue: 50 }),
            viewMode: { type: 'string', enum: ['table', 'card', 'tile'], default: 'tile', description: 'Document layout.' },
        }),
    },
    'recent-documents': {
        title: 'Recent documents',
        description: 'The most recently changed documents of the canvas.',
        size: { w: 4, h: 4, minW: 3, minH: 2 },
        mobileHeight: 0.5,
        config: config({ limit: integer('How many documents to list.', { maximum: 200, defaultValue: 10 }) }),
    },
    todos: {
        title: 'Todos',
        description: 'The tasks of the canvas as a checklist the user can tick off.',
        size: { w: 4, h: 6, minW: 3, minH: 3 },
        mobileHeight: 0.6,
        config: config({
            pageSize: integer('Tasks per page.', { maximum: 500, defaultValue: 50 }),
            hideDone: boolean('Hide completed tasks.', false),
        }),
    },
    gallery: {
        title: 'Gallery',
        description: 'The images of the canvas as a thumbnail grid.',
        size: { w: 8, h: 6, minW: 3, minH: 3 },
        mobileHeight: 0.9,
        config: config({
            pageSize: integer('Images per page.', { maximum: 500, defaultValue: 60 }),
            showComments: boolean('Show the comment of each image.', true),
        }),
    },
    mosaic: {
        title: 'Mosaic',
        description: 'The images of the canvas as a justified mosaic.',
        size: { w: 8, h: 7, minW: 4, minH: 4 },
        mobileHeight: 0.9,
        config: config({
            pageSize: integer('Images per page.', { maximum: 500, defaultValue: 60 }),
            showComments: boolean('Show the comment of each image.', true),
        }),
    },
    note: {
        title: 'Note',
        description: 'Free text kept on the canvas itself, not a document.',
        size: { w: 3, h: 3, minW: 2, minH: 2 },
        config: config({ text: { type: 'string', maxLength: 100000, default: '', description: 'The text.' } }),
    },
    clock: {
        title: 'Clock',
        description: 'The current time.',
        size: { w: 3, h: 2, minW: 2, minH: 2 },
        config: config({ format: { type: 'string', enum: ['24', '12'], default: '24', description: '24-hour or 12-hour clock.' } }),
    },
    emails: {
        title: 'E-mails',
        description: 'E-mails as a list (sender, subject, date, preview); a click opens the message. Shows the newest e-mails filed under the canvas, or exactly the ones in documentIds.',
        size: { w: 5, h: 6, minW: 3, minH: 3 },
        mobileHeight: 0.7,
        config: config({
            limit: integer('How many e-mails to list.', { maximum: 200, defaultValue: 20 }),
            documentIds: documentIds('show'),
        }),
    },
    'media-player': {
        title: 'Media player',
        description: 'Plays audio and video files and YouTube videos saved as links or browser tabs, and resumes files where the user stopped. The playlist is the playable documents filed under the canvas, or exactly the ones in documentIds.',
        size: { w: 5, h: 5, minW: 3, minH: 2 },
        mobileHeight: 0.5,
        config: config({
            documentIds: documentIds('play'),
            documentId: integer('The playlist entry to play. Default: the first.'),
            autoplay: boolean('Start playing without a click. A browser may still wait for the user to press play.', false),
        }),
    },
    a2ui: {
        title: 'A2UI surface',
        description: 'An interface the agent composes: text, rows and columns, cards, tabs, images, charts, live queries, weather, maps, media controls, editable email replies and approvals, as one A2UI v1.0 surface. Use it to show data the other widgets cannot, such as a summary table. The a2ui field of this entry lists the components and how to write them.',
        size: { w: 6, h: 6, minW: 2, minH: 2 },
        mobileHeight: 0.8,
        config: config({
            components: {
                type: 'array',
                maxItems: A2UI_MAX_COMPONENTS,
                items: { type: 'object' },
                description: 'The components of an A2UI updateComponents message: a flat list, one with id "root".',
            },
            dataModel: { type: 'object', description: 'The data model the components bind to with {"@path": "/..."}.' },
        }),
    },
    'workspace-pins': {
        title: 'Workspace pins',
        description: 'The pinned paths and documents of the workspace.',
        size: { w: 4, h: 6, minW: 3, minH: 2 },
        mobileHeight: 0.6,
        config: config(),
    },
});

/** The catalog as a list, each entry with its `type`. */
export function listWidgets() {
    return Object.entries(WIDGETS).map(([type, widget]) => ({ type, ...widget, ...(type === 'a2ui' ? { a2ui: a2uiGuide() } : {}) }));
}

/** The config a new widget of this type starts with: the schema defaults. */
export function defaultWidgetConfig(type) {
    const properties = WIDGETS[type]?.config.properties || {};
    return Object.fromEntries(Object.entries(properties).filter(([, schema]) => schema.default !== undefined).map(([key, schema]) => [key, schema.default]));
}

function valueProblem(value, schema) {
    if (schema.type === 'array') {
        if (!Array.isArray(value)) return 'must be an array';
        if (schema.maxItems && value.length > schema.maxItems) return `takes at most ${schema.maxItems} items`;
        const index = value.findIndex(item => valueProblem(item, schema.items));
        return index < 0 ? null : `[${index}] ${valueProblem(value[index], schema.items)}`;
    }
    if (schema.type === 'integer' || schema.type === 'number') {
        if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value))) return `must be ${schema.type === 'integer' ? 'an integer' : 'a number'}`;
        if (schema.minimum !== undefined && value < schema.minimum) return `must be at least ${schema.minimum}`;
        if (schema.maximum !== undefined && value > schema.maximum) return `must be at most ${schema.maximum}`;
        return null;
    }
    if (schema.type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value) ? null : 'must be an object';
    if (typeof value !== schema.type) return `must be a ${schema.type}`;
    if (schema.enum && !schema.enum.includes(value)) return `must be one of: ${schema.enum.join(', ')}`;
    if (schema.maxLength && value.length > schema.maxLength) return `is longer than ${schema.maxLength} characters`;
    return null;
}

/**
 * What is wrong with a widget of this type and config, as sentences a writer
 * can act on; empty when it is valid. Covers the schema keywords the catalog uses.
 */
export function widgetProblems(type, widgetConfig = {}) {
    const widget = Object.hasOwn(WIDGETS, type) ? WIDGETS[type] : null;
    if (!widget) return [`"${type}" is not a widget type. Use one of: ${Object.keys(WIDGETS).join(', ')}`];
    if (typeof widgetConfig !== 'object' || widgetConfig === null || Array.isArray(widgetConfig)) return ['config must be an object'];
    const { properties } = widget.config;
    const fields = Object.keys(properties);
    const problems = [];
    for (const [key, value] of Object.entries(widgetConfig)) {
        if (!Object.hasOwn(properties, key)) {
            problems.push(`config.${key} is not a field of ${type}. ${fields.length ? `It takes: ${fields.join(', ')}` : 'It takes no config'}`);
            continue;
        }
        const problem = valueProblem(value, properties[key]);
        if (problem) problems.push(`config.${key} ${problem}`);
    }
    if (type === 'collection' && !problems.length) {
        const { folders = [], documentType, tag } = widgetConfig;
        if (folders.some(path => /[\\\x00-\x1f]/.test(path) || path.split('/').some(part => !part.trim() || part === '.' || part === '..'))) {
            problems.push('config.folders must contain relative subfolder paths without empty, . or .. segments');
        }
        if (documentType !== undefined && !/^data\/(schema|mime)\/[\w.+/-]+$/.test(documentType)) problems.push('config.documentType must be a data/schema/ or data/mime/ bitmap');
        if (tag !== undefined && (!tag.trim() || tag.startsWith('tag/'))) problems.push('config.tag must be a non-empty tag without the tag/ prefix');
    }
    if (type === 'a2ui' && !problems.length) problems.push(...a2uiProblems(widgetConfig));
    return problems;
}
