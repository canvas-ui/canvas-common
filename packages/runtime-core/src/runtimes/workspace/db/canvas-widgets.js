'use strict';

import crypto from 'node:crypto';

/**
 * The widgets a canvas can hold, as clients render them (canvas-web
 * src/components/canvas/widgets). A canvas layer stores them in
 * `metadata.ui = { layout: [{ i, x, y, w, h }], widgets: { [i]: { type, config } } }`
 * on a 12-column grid; the API speaks the flat form `[{ id, type, config, x, y, w, h }]`.
 */
export const GRID_COLUMNS = 12;

export const WIDGET_CATALOG = Object.freeze({
    'documents-table': {
        description: 'The documents of the canvas as a table, cards or tiles, with paging and sorting.',
        size: { w: 8, h: 6 },
        config: { pageSize: 'number, default 50', viewMode: 'table | card | tile, default table' },
    },
    'recent-documents': {
        description: 'The most recently changed documents of the canvas.',
        size: { w: 4, h: 4 },
        config: { limit: 'number, default 10' },
    },
    todos: {
        description: 'The tasks of the canvas as a checklist the user can tick off.',
        size: { w: 4, h: 6 },
        config: { pageSize: 'number, default 50', hideDone: 'boolean, default false' },
    },
    gallery: {
        description: 'The images of the canvas as a thumbnail grid.',
        size: { w: 8, h: 6 },
        config: { pageSize: 'number, default 60', showComments: 'boolean, default true' },
    },
    mosaic: {
        description: 'The images of the canvas as a justified mosaic.',
        size: { w: 8, h: 7 },
        config: { pageSize: 'number, default 60', showComments: 'boolean, default true' },
    },
    note: {
        description: 'Free text kept on the canvas itself, not a document.',
        size: { w: 3, h: 3 },
        config: { text: 'string' },
    },
    clock: {
        description: 'The current time.',
        size: { w: 3, h: 2 },
        config: { format: '24 | 12, default 24' },
    },
    emails: {
        description: 'E-mails as a list (sender, subject, date, preview); a click opens the message. Shows the newest e-mails filed under the canvas, or exactly the ones in documentIds.',
        size: { w: 5, h: 6 },
        config: { limit: 'number, default 20', documentIds: 'document ids to show instead, any e-mail of the workspace, in this order' },
    },
    'media-player': {
        description: 'Plays audio and video files and YouTube links (link documents). The playlist is the playable documents filed under the canvas, or exactly the ones in documentIds.',
        size: { w: 5, h: 5 },
        config: {
            documentIds: 'document ids to play instead, any file or link of the workspace, in this order',
            documentId: 'the playlist entry to start with, default the first',
            autoplay: 'boolean, default false; a browser may still wait for the user to press play',
        },
    },
    'workspace-pins': {
        description: 'The pinned paths and documents of the workspace.',
        size: { w: 4, h: 6 },
        config: {},
    },
});

export function listWidgetTypes() {
    return Object.entries(WIDGET_CATALOG).map(([type, def]) => ({ type, ...def }));
}

function inputError(message) {
    return Object.assign(new Error(message), { statusCode: 400 });
}

/** `metadata.ui` as the flat widget list, in reading order. */
export function widgetsFromUi(ui) {
    const layout = Array.isArray(ui?.layout) ? ui.layout : [];
    const widgets = ui?.widgets && typeof ui.widgets === 'object' ? ui.widgets : {};
    return layout
        .filter(item => widgets[item.i])
        .map(item => ({ id: item.i, type: widgets[item.i].type, config: widgets[item.i].config || {}, x: item.x, y: item.y, w: item.w, h: item.h }))
        .sort((a, b) => a.y - b.y || a.x - b.x);
}

/**
 * The flat widget list as `metadata.ui`. A widget without a position is placed
 * left to right, wrapping at the grid width, below everything positioned.
 * `previous` keeps the per-item layout flags of widgets that stay.
 */
export function uiFromWidgets(list, previous = null) {
    if (!Array.isArray(list)) throw inputError('widgets must be an array of { type, config?, id?, x?, y?, w?, h? }');
    const kept = new Map((Array.isArray(previous?.layout) ? previous.layout : []).map(item => [item.i, item]));
    const layout = [];
    const widgets = {};
    const pending = [];
    for (const [index, widget] of list.entries()) {
        const def = WIDGET_CATALOG[widget?.type];
        if (!def) throw inputError(`widgets[${index}].type "${widget?.type}" is not a widget type. Use one of: ${Object.keys(WIDGET_CATALOG).join(', ')}`);
        if (widget.config !== undefined && (typeof widget.config !== 'object' || widget.config === null || Array.isArray(widget.config))) {
            throw inputError(`widgets[${index}].config must be an object`);
        }
        const id = String(widget.id || crypto.randomUUID());
        if (widgets[id]) throw inputError(`widgets[${index}].id "${id}" is used twice`);
        widgets[id] = { type: widget.type, config: widget.config || {} };
        const w = clamp(widget.w ?? def.size.w, 1, GRID_COLUMNS);
        const h = clamp(widget.h ?? def.size.h, 1, 100);
        const flags = kept.has(id) ? { ...(kept.get(id).fillW ? { fillW: true } : {}), ...(kept.get(id).fillH ? { fillH: true } : {}) } : {};
        if (Number.isFinite(widget.x) && Number.isFinite(widget.y)) {
            layout.push({ i: id, x: clamp(widget.x, 0, GRID_COLUMNS - w), y: Math.max(0, Math.floor(widget.y)), w, h, ...flags });
        } else {
            pending.push({ i: id, w, h, ...flags });
        }
    }
    let y = layout.reduce((bottom, item) => Math.max(bottom, item.y + item.h), 0);
    let x = 0;
    let rowHeight = 0;
    for (const item of pending) {
        if (x + item.w > GRID_COLUMNS) { x = 0; y += rowHeight; rowHeight = 0; }
        layout.push({ ...item, x, y });
        x += item.w;
        rowHeight = Math.max(rowHeight, item.h);
    }
    return { layout, widgets };
}

function clamp(value, min, max) {
    const number = Math.floor(Number(value));
    return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : min;
}
