import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';

/*
 * Automation tools: the transaction log, and the workspace's hooks, rules and
 * scripts as far as the workspace grants them to agents (`hooks.agentAccess`:
 * none, read, propose, write). The workspace enforces the level; the tool set
 * only follows it so an agent is not offered tools that would be refused.
 * Pending actions can be listed but never decided: confirmation is a user's.
 */

const LEVELS = ['none', 'read', 'propose', 'write'];

const RULE_GRAMMAR = `Rule file (hooks/rules.json or hooks/rules/<name>.json): { "rules": [ rule, ... ] }.
rule = { "id": "unique-id", "description": "...", "enabled": true, "when": { ... }, "then": [ action, ... ], "approval"?: true, "cascade"?: true }
when (all keys must match; an array value means any of):
  event      required: document.inserted | document.updated | document.linked | document.unlinked | document.moved
  schema     email, note, tab, file, message, ... (canvas_hook_list shows the schemas present)
  path       tree path prefix the document landed in: /a (a directory-tree folder, same as dir:/a), ctx:/a/b, backends:/imap/account/INBOX
  from, subject, to   text = case-insensitive substring; or { equals | contains | startsWith | regex }
  url        substring, or { host, prefix, contains, regex }
  mime       application/pdf or image/*
  attachment true, a mime pattern, or { mime, filename }
then:
  { "action": "link", "paths": ["/Archive/2026" | "ctx:/projects/x"], "tags"?: ["custom/tag/x"] }   a path without a tree prefix is a directory-tree folder
  { "action": "unlink", "paths": [...] }      { "action": "tag", "tags": [...] }
  { "action": "notify", "message": "… {{doc.data.subject}}" }
  { "action": "agent", "slug": "...", "prompt": "...", "output"?: { "note": { "path": "/x" } } }
  { "action": "extractAttachments", "to": "workspace:home", "mime": "application/pdf", "filename": { "include": "invoice|receipt", "exclude": "draft" }, "folder": "Invoices", "subfolder": "{{YYYY}}/{{MM}}" }
  { "action": "download", "kind": "video", "to": "workspace:home", "folder": "Videos" }   keeps and relates the link, files beside it, and stores bytes flat. Set recursive:true to mirror subfolders on disk. Video requires yt-dlp on the workspace host.
  { "action": "script", "path": "scripts/x.sh", "args": ["{{doc.id}}"] }   { "action": "delete" }   { "action": "destroy" }
"approval": true on a rule (or on one action) holds it for the user to confirm on every match. Every matching rule fires.
For extractAttachments, filename is a literal substring or an object with include and/or exclude case-insensitive regular expressions. Exclude wins.
Check a rule against a real document with canvas_hook_explain and against existing documents with canvas_hook_backfill (dryRun) before saving.`;

const LEVEL_HELP = {
    read: 'Your access is "read": you can inspect automation, not change it.',
    propose: 'Your access is "propose": rules you add are saved with "enabled": false and the user is told to review them. You cannot change rules that are already active, nor JS hooks or scripts.',
    write: 'Your access is "write": rules, JS hooks and scripts you save take effect at once. Dry-run first. You cannot remove "approval" from a rule or decide pending actions.',
};

const clock = (ts) => String(ts || '').replace('T', ' ').replace(/\.\d+Z$/, 'Z');

/** One transaction as a line of text. */
export function renderTransaction(entry) {
    const subject = entry.id != null
        ? `${entry.schema || 'document'} #${entry.id}${entry.title ? ` "${entry.title}"` : ''}`
        : entry.title ? `"${entry.title}"` : '';
    const bits = [
        entry.from ? `from=${entry.from}` : null,
        entry.url ? `url=${entry.url}` : null,
        entry.mime ? `mime=${entry.mime}` : null,
        entry.moved ? `moved ${[entry.moved.from].flat().join(',')} -> ${[entry.moved.to].flat().join(',')}` : entry.paths?.length ? `@ ${entry.paths.join(', ')}` : null,
        entry.features?.length ? `tags=${entry.features.join(',')}` : null,
        `by ${entry.by}${entry.via ? ` via ${entry.via}` : ''}`,
        entry.causedBy ? `causedBy=${entry.causedBy}` : null,
    ].filter(Boolean);
    return `${clock(entry.ts)}  ${String(entry.op).padEnd(7)} ${subject}  ${bits.join('  ')}`.replace(/\s+$/, '');
}

export async function createAutomationTools({ client, workspaceParams, resolveWorkspace, basePath, isGlobal, toolResult, toolError }) {
    // Both surfaces span the whole workspace; a path-bound agent is refused by the server.
    if (!isGlobal && basePath !== '/') return [];
    const base = (params) => `/workspaces/${encodeURIComponent(resolveWorkspace(params))}`;
    const tools = [];
    const add = (name, description, parameters, execute) => tools.push(defineTool({
        name: `canvas_${name}`, label: `Canvas ${name.replaceAll('_', ' ')}`, description,
        parameters: Type.Object({ ...parameters, ...workspaceParams }, { additionalProperties: false }),
        async execute(_id, params, signal) {
            try { return toolResult(await execute(params, signal)); } catch (error) { return toolError(error); }
        },
    }));

    add('transaction_list',
        'Review what happened in the workspace, newest first: every document that was inserted (ingested mail, tabs, messages, files, notes), updated, moved, linked to a path, unlinked or deleted, and every tree change. Each line says who did it (user:…, agent:…, rule, hook, system for connector sync) and where (ctx:/path, dir:/path, backends:/imap/account/INBOX). To learn how the user organises things, compare op=insert (what arrives, and from whom) with op=link by=user: (where the user files it); links by "rule" are already automated. Returns text lines; raw gives JSON. When more is available the answer ends with a "before" value for the next page.',
        {
            op: Type.Optional(Type.String({ description: 'insert, update, move, link, unlink, delete, or tree; several separated by commas.' })),
            schema: Type.Optional(Type.String({ description: 'Document type: email, note, tab, file, message, ...' })),
            by: Type.Optional(Type.String({ description: 'Exact (rule, hook, system) or a prefix ending in a colon (user:, agent:).' })),
            path: Type.Optional(Type.String({ description: 'Tree path prefix: ctx:/projects, dir:/Archive, backends:/imap. A bare /path matches any tree.' })),
            documentId: Type.Optional(Type.Integer({ minimum: 1, description: 'History of one document.' })),
            q: Type.Optional(Type.String({ description: 'Text anywhere in the entry: title, sender, url or path.' })),
            since: Type.Optional(Type.String({ description: 'ISO time, e.g. 2026-11-01T00:00:00Z.' })),
            until: Type.Optional(Type.String({ description: 'ISO time.' })),
            before: Type.Optional(Type.String({ description: 'The "before" value of the previous page.' })),
            limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, description: 'Entries per page (default 100).' })),
            raw: Type.Optional(Type.Boolean({ description: 'Return JSON entries instead of text lines.' })),
        },
        async ({ raw, workspace: _workspace, ...query }, signal) => {
            const { payload } = await client.get(`${base({ workspace: _workspace })}/transactions`, { signal, query });
            if (raw) return payload;
            if (!payload.entries.length) return 'No transactions match.';
            return `${payload.entries.map(renderTransaction).join('\n')}${payload.nextBefore ? `\n\nMore: before=${payload.nextBefore}` : ''}`;
        });

    let level = 'write';
    if (!isGlobal) {
        level = await client.get(`${base({})}/hooks/settings`, { signal: AbortSignal.timeout(10000) })
            .then((result) => result.payload?.yourAccess ?? 'write', () => 'none');
    }
    const can = (needed) => LEVELS.indexOf(level) >= LEVELS.indexOf(needed);
    if (!can('read')) return tools;

    // Paths are spelled as in the workspace's git repository: hooks/… and scripts/….
    const fileRoute = (params) => {
        const match = /^\/?(hooks|scripts)\/(.+)$/.exec(String(params.path || '').trim());
        if (!match) throw Object.assign(new Error('path must start with hooks/ or scripts/, e.g. hooks/rules.json, hooks/document.inserted/sort.js, scripts/fetch.sh'), { statusCode: 400 });
        return `${base(params)}/${match[1]}/${match[2].split('/').map(encodeURIComponent).join('/')}`;
    };
    const filePath = { path: Type.String({ description: 'hooks/rules.json, hooks/rules/<name>.json, hooks/<event>.js, hooks/<event>/<name>.js, hooks/lib/<name>.js or scripts/<name>.' }) };

    add('hook_list',
        `List this workspace's automation: rule files and JS hooks (hooks/…), scripts (scripts/…), your access level, and the document types present. Start here before reading or proposing rules. ${LEVEL_HELP[level] || ''}`,
        {},
        async (params, signal) => {
            const [hooks, scripts, settings, meta] = await Promise.all([
                client.get(`${base(params)}/hooks`, { signal }),
                client.get(`${base(params)}/scripts`, { signal }),
                client.get(`${base(params)}/hooks/settings`, { signal }),
                client.get(`${base(params)}/hooks/meta`, { signal }),
            ]);
            const row = (prefix) => (file) => `${prefix}/${file.path}  (${file.size} B, ${file.modifiedAt})`;
            return [
                `Your access: ${settings.payload.yourAccess ?? 'user'}. ${LEVEL_HELP[settings.payload.yourAccess] || ''}`,
                'Files named example-* or disabled-* are inactive.',
                '', ...hooks.payload.map(row('hooks')), ...scripts.payload.map(row('scripts')),
                '', `Document types here: ${meta.payload.schemas.map((schema) => `${schema.name} (${schema.count})`).join(', ') || 'none yet'}`,
                `Events: ${meta.payload.events.map((event) => event.name ?? event.id ?? event).join(', ')}`,
                '', RULE_GRAMMAR,
            ].join('\n');
        });

    add('hook_get', 'Read one hook, rule file or script as text.', filePath,
        async (params, signal) => (await client.get(fileRoute(params), { signal })).payload.content);

    add('hook_run_list',
        'Review automation runs, newest first: which rule or hook ran for which event and documents, how long it took, its status (ok, error, skipped) and per-action results. Pass runId for one run in full, with its execution trace, or eventId (the causedBy of a transaction) for the runs that made an automated write.',
        {
            runId: Type.Optional(Type.String({ description: 'Return this run in full.' })),
            handler: Type.Optional(Type.String({ description: 'Rule id or hook file (substring).' })),
            event: Type.Optional(Type.String({ description: 'Event name, such as document.inserted.' })),
            eventId: Type.Optional(Type.String({ description: 'Runs started by this event: the causedBy of a canvas_transaction_list entry.' })),
            failed: Type.Optional(Type.Boolean({ description: 'Only runs that ended in an error.' })),
            limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
        },
        async ({ runId, workspace, ...query }, signal) => {
            if (runId) return (await client.get(`${base({ workspace })}/hooks/runs/${encodeURIComponent(runId)}`, { signal })).payload;
            const runs = (await client.get(`${base({ workspace })}/hooks/runs`, { signal, query })).payload;
            return runs.map(({ replayEnvelope: _envelope, ...run }) => run);
        });

    add('hook_pending_list',
        'List actions that rules are holding for the user to approve. Read-only: only a user approves or declines them. Tell the user when something is waiting.',
        {
            status: Type.Optional(Type.Union(['pending', 'approved', 'declined', 'failed', 'expired'].map((value) => Type.Literal(value)))),
            handler: Type.Optional(Type.String()),
            limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
        },
        async ({ workspace, ...query }, signal) => {
            const result = await client.get(`${base({ workspace })}/hooks/pending`, { signal, query: { status: 'pending', ...query } });
            return { totalCount: result.totalCount, pending: result.payload };
        });

    add('hook_explain',
        'Evaluate every rule against one stored document, matcher by matcher: which rules would fire for it and why the others would not. Nothing is executed. Use it to check a rule you wrote, or to see why a document was not filed.',
        {
            documentId: Type.Integer({ minimum: 1 }),
            event: Type.Optional(Type.String({ description: 'Event to simulate (default document.inserted).' })),
            paths: Type.Optional(Type.Array(Type.String(), { description: 'Tree paths to simulate the document landing in, written as in a rule: /Inbox (directory tree), ctx:/inbox, backends:/imap/account/INBOX. Default is where it is filed now.' })),
        },
        async ({ workspace, ...body }, signal) => (await client.post(`${base({ workspace })}/hooks/explain`, { signal, body })).payload);

    add('hook_backfill',
        `Run one rule against existing documents as if each had just been inserted. dryRun (the default) executes nothing and returns the per-document matcher breakdown: use it to see what a rule would catch.${can('write') ? ' dryRun false executes the rule\'s actions on every match.' : ' Executing for real needs the "write" level.'}`,
        {
            ruleId: Type.String({ description: 'Rule id; a proposed (disabled) rule can be dry-run too.' }),
            dryRun: Type.Optional(Type.Boolean({ description: 'Default true.' })),
            schema: Type.Optional(Type.String({ description: 'Document type to scan; defaults to the rule\'s own when.schema.' })),
            filters: Type.Optional(Type.Array(Type.String(), { minItems: 1, description: 'document_find filters, e.g. ["t:content:2026-12-01..2026-12-31"]. Applied before paging.' })),
            ids: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { minItems: 1, description: 'Restrict to these document IDs.' })),
            path: Type.Optional(Type.String({ description: 'Restrict to a folder subtree, e.g. dir:/Upload/Doklady. Intersects the rule scope.' })),
            limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10000, description: 'Documents per call (default 100).' })),
            offset: Type.Optional(Type.Integer({ minimum: 0 })),
        },
        async ({ workspace, dryRun = true, ...body }, signal) => (await client.post(`${base({ workspace })}/hooks/backfill`, { signal, body: { ...body, dryRun } })).payload);

    if (!can('propose')) return tools;

    add('hook_set',
        `Save a rule file${can('write') ? ', JS hook or script' : ''}. Send the whole file: read it with canvas_hook_get, change it, send it back. ${LEVEL_HELP[level]}\n\n${RULE_GRAMMAR}`,
        { ...filePath, content: Type.String({ description: 'Complete file content.' }) },
        async (params, signal) => {
            const result = await client.request('PUT', fileRoute(params), { signal, body: { content: params.content } });
            return { ...result.payload, message: result.message };
        });

    add('hook_delete',
        `Delete a rule file${can('write') ? ', JS hook or script' : ' that holds only your open proposals'}. A file with rules that require approval cannot be deleted by an agent.`,
        filePath,
        async (params, signal) => (await client.request('DELETE', fileRoute(params), { signal })).payload);

    return tools;
}
