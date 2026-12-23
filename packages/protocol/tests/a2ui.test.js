import test from 'node:test';
import assert from 'node:assert/strict';
import { A2UI_COMPONENT_NAMES, a2uiGuide, a2uiProblems, listWidgets, widgetProblems } from '../src/index.js';

test('the guide example is a valid surface', () => {
    const { example } = a2uiGuide();
    assert.deepEqual(widgetProblems('a2ui', example), []);
});

test('the catalog is the basic catalog plus Canvas components', () => {
    for (const name of ['Text', 'Column', 'Row', 'Card', 'Tabs', 'Button', 'DataTable', 'EmailList', 'DocumentList']) assert.ok(A2UI_COMPONENT_NAMES.includes(name), name);
    const guide = listWidgets().find(widget => widget.type === 'a2ui').a2ui;
    assert.equal(guide.version, '1.0');
    assert.equal(guide.components.Text.properties.text, 'DynamicString, required');
    assert.match(guide.components.Row.properties.children, /array of component ids/);
    assert.match(guide.components.Button.properties.action, /^Action, required/);
    assert.match(guide.functions.formatDate, /^formatDate\(value, format\) -> string/);
    // Mixin parts (allOf) contribute their properties.
    assert.ok('value' in guide.components.TextField.properties);
});

test('an empty surface and data-only updates pass', () => {
    assert.deepEqual(a2uiProblems({}), []);
    assert.deepEqual(a2uiProblems({ dataModel: { rows: [] } }), []);
    assert.deepEqual(a2uiProblems({ components: [] }), []);
});

test('problems name what to write instead', () => {
    const problems = (components, dataModel) => a2uiProblems({ components, ...(dataModel !== undefined ? { dataModel } : {}) });
    assert.match(problems([{ id: 'title', component: 'Text', text: 'x' }])[0], /needs a component with id "root"/);
    assert.match(problems([{ id: 'root', component: 'Unknown' }])[0], /"Unknown" is not a component\. Use one of: .*DataTable/);
    assert.match(problems([{ id: 'root', component: 'Text', label: 'x', text: 'y' }])[0], /Text has no property "label"\. It takes: text, variant, weight/);
    assert.match(problems([{ id: 'root', component: 'Text' }])[0], /Text needs "text"/);
    assert.match(problems([{ id: 'root', component: 'Text', text: 'x', variant: 'h1' }])[0], /Text\.variant must be one of: caption, body/);
    assert.match(problems([{ id: 'root', component: 'Column', children: ['a'] }])[0], /refers to "a", which is not a component id here/);
    assert.match(problems([{ id: 'root', component: 'List', children: { path: '/rows', componentId: 'row' } }])[0], /refers to "row"/);
    assert.match(problems([{ id: 'root', component: 'Tabs', tabs: [{ title: 'A', child: 'missing' }] }])[0], /refers to "missing"/);
    assert.match(problems([{ id: 'root', component: 'DataTable', columns: [], rows: [] }])[0], /columns needs at least 1 item/);
    assert.match(problems([{ id: 'root', component: 'DataTable', columns: [{ label: 'x' }], rows: [] }])[0], /columns \[0\] needs key/);
    assert.match(problems([{ id: '1st', component: 'Text', text: 'x' }])[0], /id must be letters, digits and _/);
    assert.match(problems([{ id: 'root', component: 'Text', text: 'a' }, { id: 'root', component: 'Text', text: 'b' }])[0], /id "root" is used twice/);
    assert.match(problems([], [])[0], /dataModel must be an object/);
    assert.match(a2uiProblems({ components: {} })[0], /components must be an array/);
});

test('bindings and calls are not checked as literals', () => {
    assert.deepEqual(a2uiProblems({ components: [
        { id: 'root', component: 'Column', children: ['t', 'table'] },
        { id: 't', component: 'Text', text: { '@path': '/title' }, variant: { '@path': '/variant' } },
        { id: 'table', component: 'DataTable', columns: [{ key: 'a' }], rows: { '@path': '/rows' } },
    ] }), []);
});

test('the widget validator rejects a surface too large to store', () => {
    const rows = Array.from({ length: 500 }, (_, index) => ({ id: index, text: 'x'.repeat(600) }));
    assert.match(widgetProblems('a2ui', { dataModel: { rows } })[0], /a surface takes at most 256 KB/);
});

test('interactive surfaces, chart data and action targets', () => {
    const check = component => widgetProblems('a2ui', { components: [{ id: 'root', ...component }] });
    for (const component of [
        { component: 'Approval', actionId: 'pa_123' },
        { component: 'Drawing', documentId: 7 },
        { component: 'EmailReply', documentId: 5, text: 'Ready' },
        { component: 'Chart', kind: 'bar', points: [{ label: 'May', value: 10 }] },
        { component: 'MediaPlayer', documentIds: { '@path': '/music/ids' } },
        { component: 'DataSource', name: 'music' },
    ]) assert.deepEqual(check(component), []);
    assert.match(check({ component: 'Approval', url: '/send' })[0], /no property/);
    assert.match(check({ component: 'Chart', kind: 'line', points: [1] })[0], /Chart.points/);
    assert.match(check({ component: 'DataSource', name: '__proto__' })[0], /identifier/);
    assert.match(check({ component: 'EmailReply', documentId: 1.5, text: '' })[0], /integer/);
});
