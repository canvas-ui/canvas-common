import test from 'node:test';
import assert from 'node:assert/strict';
import { GRID_COLUMNS, WIDGETS, listWidgets, defaultWidgetConfig, widgetProblems } from '../src/index.js';

test('every catalog entry can be placed and configured', () => {
    for (const widget of listWidgets()) {
        assert.ok(widget.title && widget.description, widget.type);
        assert.ok(widget.size.w >= (widget.size.minW || 1) && widget.size.w <= GRID_COLUMNS, widget.type);
        assert.equal(widget.config.type, 'object');
        assert.deepEqual(widgetProblems(widget.type, defaultWidgetConfig(widget.type)), [], widget.type);
    }
    assert.deepEqual(defaultWidgetConfig('documents-table'), { pageSize: 50, viewMode: 'table' });
    assert.deepEqual(defaultWidgetConfig('workspace-pins'), {});
    assert.ok(Object.isFrozen(WIDGETS));
});

test('problems name the valid types, fields and values', () => {
    assert.match(widgetProblems('chart')[0], /not a widget type\. Use one of: documents-table/);
    assert.match(widgetProblems('constructor')[0], /not a widget type/);
    assert.match(widgetProblems('emails', { ids: [1] })[0], /config\.ids is not a field of emails\. It takes: limit, documentIds/);
    assert.match(widgetProblems('workspace-pins', { a: 1 })[0], /takes no config/);
    assert.deepEqual(widgetProblems('emails', { documentIds: [3, '4'] }), ['config.documentIds [1] must be an integer']);
    assert.deepEqual(widgetProblems('clock', { format: 'am' }), ['config.format must be one of: 24, 12']);
    assert.deepEqual(widgetProblems('recent-documents', { limit: 0 }), ['config.limit must be at least 1']);
    assert.deepEqual(widgetProblems('note', []), ['config must be an object']);
    assert.deepEqual(widgetProblems('media-player', { documentIds: [5], documentId: 5, autoplay: true }), []);
});

test('collections accept relative sources and typed tag filters only', () => {
    assert.deepEqual(widgetProblems('collection', { folders: ['2026/01'], tag: 'wallpapers', documentType: 'data/mime/image' }), []);
    for (const folders of [['/private'], ['../private'], ['a/./b'], ['a//b'], ['a\\b']]) {
        assert.ok(widgetProblems('collection', { folders }).length);
    }
    for (const config of [{ documentIds: [1] }, { tag: ' ' }, { documentType: 'tag/foo' }]) {
        assert.ok(widgetProblems('collection', config).length);
    }
});
