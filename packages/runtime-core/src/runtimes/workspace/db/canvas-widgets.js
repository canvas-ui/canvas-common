'use strict';

import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { GRID_COLUMNS, WIDGETS, widgetProblems } from '@augmentd-labs/canvas-protocol';

/**
 * How a canvas layer stores its widgets, and the flat form the API speaks.
 * The layer keeps `metadata.ui = { layout: [{ i, x, y, w, h }], widgets: { [i]: { type, config } } }`
 * on the catalog's grid; the API lists `[{ id, type, config, x, y, w, h }]`.
 * Types and config are checked against the widget catalog of canvas-protocol.
 */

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
        // A widget sent back as it is stored passes: reading a canvas and
        // writing it again never fails on what the canvas already holds.
        const stored = widget?.id !== undefined ? previous?.widgets?.[String(widget.id)] : null;
        const unchanged = stored && stored.type === widget.type && isDeepStrictEqual(stored.config || {}, widget.config ?? {});
        const [problem] = unchanged ? [] : widgetProblems(widget?.type, widget?.config ?? {});
        if (problem) throw inputError(`widgets[${index}]: ${problem}`);
        const def = WIDGETS[widget.type] || { size: { w: 4, h: 4 } };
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

/**
 * `metadata.ui` with one widget changed. `config` fields replace the stored
 * ones and a null field is removed; x, y, w and h move or resize the widget.
 */
export function uiWithWidget(ui, id, { type, config, x, y, w, h } = {}) {
    const stored = ui?.widgets?.[id];
    const item = (Array.isArray(ui?.layout) ? ui.layout : []).find(entry => entry.i === id);
    if (!stored || !item) {
        const known = widgetsFromUi(ui).map(widget => `${widget.id} (${widget.type})`);
        throw Object.assign(new Error(`Widget not found: ${id}. This canvas holds: ${known.join(', ') || 'no widgets'}`), { statusCode: 404 });
    }
    const nextType = type ?? stored.type;
    const merged = { ...(type && type !== stored.type ? {} : stored.config), ...(config || {}) };
    const nextConfig = Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== null));
    const [problem] = widgetProblems(nextType, nextConfig);
    if (problem) throw inputError(problem);
    const width = clamp(w ?? item.w, 1, GRID_COLUMNS);
    const moved = {
        ...item,
        w: width,
        h: clamp(h ?? item.h, 1, 100),
        x: clamp(x ?? item.x, 0, GRID_COLUMNS - width),
        y: Math.max(0, Math.floor(y ?? item.y)),
    };
    return {
        ...ui,
        layout: ui.layout.map(entry => (entry.i === id ? moved : entry)),
        widgets: { ...ui.widgets, [id]: { type: nextType, config: nextConfig } },
    };
}
