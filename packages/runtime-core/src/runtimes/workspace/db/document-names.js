'use strict';

/**
 * What a document is called when it is shown or written out as a file: the
 * WebDAV and FUSE mounts, a download, and the workspace manifest all name a
 * document through docName(), so the same document has one name everywhere.
 */

// ── Schema ↔ extension mapping (writable abstractions) ──────────────────────

export const NOTE_SCHEMA = 'data/schema/note';
export const TODO_SCHEMA = 'data/schema/task';
export const TAB_SCHEMA  = 'data/schema/tab';
export const FILE_SCHEMA = 'data/schema/file';
export const EMAIL_SCHEMA = 'data/schema/message/email';

/**
 * What a note is called.
 *
 * Markdown is a general format, so a plain `.md` is a FILE — which left notes
 * and markdown files sharing an extension and no way to tell them apart, and
 * made "what does a new .md mean here" unanswerable. A compound suffix settles
 * it the same way `.todo.json` does: `.note.md` only ever comes from this
 * renderer, so it can carry a canvas meaning without claiming markdown itself.
 *
 * It still ENDS in `.md` deliberately. The consumer of a flat context mount is
 * a notes app pointed at it, and Obsidian only treats `.md` as a note —
 * anything else is an attachment it will not render, edit or link.
 */
export const NOTE_EXT = '.note.md';
// A link is one address you can open, the same as a tab — it just names its
// target `uri` and itself `label`, where a tab uses `url`/`title`.
export const LINK_SCHEMA = 'data/schema/link';

/**
 * The name a consumer should display for a document.
 *
 * The same bytes may be called something different at every location, and
 * `locations` is append-ordered and rebuilt per backend scan — so position must
 * never decide. (Before this resolver a file could rename itself to a content
 * hash simply because a mirror was added and landed at index 0.) The order is:
 *
 *   1. the document's own name (`metadata.filename`) — set by a rename;
 *   2. `data.filename` — the same idea for JSON abstractions (note/todo/tab);
 *   3. the name on the canvas-owned copy (`stored://workspace:*`), which we set
 *      at ingest;
 *   4. any location name, by a STABLE sort (url), never array order;
 *   5. the URL basename, but only where the path really is a name — a
 *      `stored://` key qualifies only when it looks like a filename, since a
 *      content-addressed key is a hash;
 *   6. a schema-derived fallback.
 *
 * Mirrored in the web UI (`src/lib/document-display.ts`); keep them in step.
 */
export function displayFilename(doc) {
    if (!doc) return null;

    if (doc.metadata?.filename) return sanitize(doc.metadata.filename);
    if (doc.data?.filename) return sanitize(doc.data.filename);

    const locations = Array.isArray(doc.locations) ? doc.locations.filter(Boolean) : [];
    const owned = locations.find((location) => /^stored:\/\/workspace:/i.test(location.url || ''));
    if (owned?.metadata?.filename) return sanitize(owned.metadata.filename);

    const stable = [...locations].sort((a, b) => String(a.url || '').localeCompare(String(b.url || '')));
    const named = stable.find((location) => location.metadata?.filename);
    if (named) return sanitize(named.metadata.filename);

    for (const location of stable) {
        const base = nameBearingBasename(location.url);
        if (base) return base;
    }
    return null;
}

export function docName(doc) {
    const resolved = displayFilename(doc);
    if (resolved) return resolved;
    if (doc.schema === EMAIL_SCHEMA) return emailName(doc);
    if (doc.schema === NOTE_SCHEMA) return `${sanitize(doc.data?.title || `note-${doc.id}`)}${NOTE_EXT}`;
    if (doc.schema === TODO_SCHEMA) return `${sanitize(doc.data?.title || `todo-${doc.id}`)}.todo.json`;
    if (doc.schema === TAB_SCHEMA)  return `${sanitize(doc.data?.title || doc.data?.url || `tab-${doc.id}`)}.url`;
    if (doc.schema === LINK_SCHEMA) return `${sanitize(doc.data?.label || doc.data?.title || doc.data?.uri || `link-${doc.id}`)}.url`;
    const schema = (doc.schema || 'doc').split('/').pop();
    return `${schema}_${doc.id}.json`;
}

/**
 * A message as a file: `<from address>-<subject>.eml`.
 *
 * The bytes behind an email document are the raw RFC 822 message, so `.eml` is
 * what it actually is — every mail client opens one. The name has to come from
 * the document because its locations are addresses, not names: left to those,
 * every message on the mount was called `INBOX;UID=56909`, which says nothing
 * and changes the moment the mailbox is renumbered. Sender and subject are what
 * a person recognises, and both are on the record.
 *
 * Same-name collisions (a repeated subject from one sender) are disambiguated
 * by docEntries(), which appends the document id.
 */
export function emailName(doc) {
    const from = emailAddress(doc?.data?.from) || 'unknown';
    const subject = slugify(doc?.data?.title ?? doc?.data?.subject ?? doc?.data?.name) || 'no-subject';
    return `${sanitize(from)}-${subject}.eml`;
}

// `from` is a string on some records and `{ address, name }` on others (the
// Email schema accepts both); a list shows up on the recipient fields.
function emailAddress(from) {
    if (!from) return '';
    if (Array.isArray(from)) return emailAddress(from[0]);
    if (typeof from === 'string') return from.trim().toLowerCase();
    return String(from.address || from.name || '').trim().toLowerCase();
}

/**
 * A subject as one filename token: accents folded, everything that is not a
 * letter or a digit collapsed to a single '-'. Letters are matched by Unicode
 * property, not `a-z` — a Cyrillic or Greek subject keeps its words instead of
 * slugging away to nothing. Capped at 80 characters so the whole name stays
 * well inside the 255-byte limit alongside the address.
 */
function slugify(value) {
    return String(value ?? '')
        .normalize('NFKD').replace(/\p{M}+/gu, '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '-')
        .slice(0, 80)
        .replace(/^-+|-+$/g, '');
}

/**
 * Basename of a location URL, for schemes where the path IS a name.
 *
 * A `stored://` key is only sometimes a name: file-backed keys are the real
 * workspace path (`stored://workspace:home/photos/OM_R2.png`), while content-store
 * and auto-generated keys are content hashes (`ab/cd/<hex>`). So a stored key
 * has to look like a filename — a plain extension, and not bare hex — before
 * it may speak for the document; everything else stays anonymous rather than
 * showing a hash to a human.
 *
 * Some schemes never name anything: `imap://<account>/INBOX;UID=56909` is a
 * slot in a mailbox, and it is renumbered by the next resync. Documents from
 * those carry their own naming rule instead (see docName).
 */
function nameBearingBasename(url) {
    if (!url) return null;
    if (ADDRESS_ONLY_SCHEME.test(url)) return null;
    const afterScheme = String(url).replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    const slash = afterScheme.indexOf('/');
    const key = slash >= 0 ? afterScheme.slice(slash + 1) : afterScheme;
    const base = key.split('/').filter(Boolean).pop();
    if (!base) return null;
    let decoded; try { decoded = decodeURIComponent(base); } catch { decoded = base; }
    if (/^stored:\/\//i.test(url) && !looksLikeFilename(decoded)) return null;
    return sanitize(decoded);
}

const ADDRESS_ONLY_SCHEME = /^(imaps?|pop3s?|mailto|graph|ews|news|nntp):/i;

// A name a person would recognise: anything but a content digest (all-hex,
// bare or with a suffix). An extension is not required — `README`, `Makefile`,
// `TeamStructure` are names.
function looksLikeFilename(base) {
    return base.length > 0 && !/^[a-f0-9]{12,}$/i.test(base) && !/^[a-f0-9]{16,}\.[A-Za-z0-9]{1,12}$/i.test(base);
}

function sanitize(s) {
    const cleaned = String(s)
        .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '') // drop lone surrogates
        .replace(/[/\\:*?"<>|]|\p{Cc}/gu, '_');
    return [...cleaned].slice(0, 120).join(''); // slice by code point, never split a pair
}
