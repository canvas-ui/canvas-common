#!/usr/bin/env node
// Restore the files of a Canvas workspace from its manifest and content store.
// Needs Node.js 18 or newer and nothing else: no Canvas software, no database.
// README.md next to this file describes the format it reads.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const USAGE = `Usage: node restore.mjs [options]

  --manifest <dir>   folder with the snapshot and journal files (default: where this script is)
  --store <dir>      content store with the blobs (default: the folder above the manifest)
  --out <dir>        where to write the restored files (default: ./restored)
  --snapshot <id>    restore from this snapshot instead of the newest complete one
  --tree <name>      restore only this tree; repeat for several (default: every directory tree)
  --copy             copy blobs instead of hard-linking them
  --verify           hash every blob and report those that do not match their name
  --list             print "sha256<TAB>size<TAB>path" for every document and write nothing;
                     needs the manifest only, not the store
  --help

Every document is written under <out>/<tree>/<its folder>/<its name>. A document
that is in no directory tree goes to <out>/_unfiled/<kind>/. Running it again
into the same folder continues where it stopped.`;

function parseArgs(argv) {
    const options = { trees: [], copy: false, verify: false, list: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const value = () => { if (argv[i + 1] === undefined) fail(`${arg} needs a value`); return argv[++i]; };
        if (arg === '--manifest') options.manifest = value();
        else if (arg === '--store') options.store = value();
        else if (arg === '--out') options.out = value();
        else if (arg === '--snapshot') options.snapshot = value();
        else if (arg === '--tree') options.trees.push(value());
        else if (arg === '--copy') options.copy = true;
        else if (arg === '--verify') options.verify = true;
        else if (arg === '--list') options.list = true;
        else if (arg === '--help' || arg === '-h') { console.log(USAGE); process.exit(0); }
        else fail(`Unknown option ${arg}\n\n${USAGE}`);
    }
    return options;
}

function fail(message) { console.error(message); process.exit(2); }

const SNAPSHOT_FILE = /^snapshot-([0-9TZ.]+)\.jsonl\.gz$/;
const JOURNAL_FILE = /^journal-([0-9TZ.]+)\.jsonl$/;

async function* lines(file, { gzip = false } = {}) {
    const source = fs.createReadStream(file);
    const input = gzip ? source.pipe(zlib.createGunzip()) : source;
    // A read error has to end the loop instead of leaving it waiting.
    let failure = null;
    input.on('error', (error) => { failure = error; source.destroy(); });
    const reader = readline.createInterface({ input, crlfDelay: Infinity });
    reader.on('error', () => {});
    for await (const text of reader) {
        if (failure) break;
        if (text) yield text;
    }
    if (failure) throw failure;
}

/** A snapshot is complete when it can be read to its `end` line. */
async function snapshotSummary(file) {
    let header = null, end = null;
    try {
        for await (const text of lines(file, { gzip: true })) {
            const line = JSON.parse(text);
            if (line.type === 'manifest') header = line;
            if (line.type === 'end') end = line;
        }
    } catch (error) { return { complete: false, reason: error.message }; }
    if (!header || !end) return { complete: false, reason: 'no end line: the file is cut short' };
    return { complete: true, header, end };
}

/** Where a blob is in the store: `<aa>/<bb>/<sha256>`. */
function blobPath(store, sha256) {
    const file = path.join(store, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
    return fs.existsSync(file) ? file : null;
}

async function sha256Of(file) {
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}

// A name from the manifest as one safe path segment on any filesystem.
function segment(name) {
    const cleaned = String(name ?? '').replace(/[/\\:*?"<>|]|\p{Cc}/gu, '_').replace(/^\.+$/, '_').trim();
    let out = cleaned || '_';
    while (Buffer.byteLength(out) > 200) out = [...out].slice(0, -1).join('');
    return out;
}

function withSuffix(name, suffix) {
    const extension = /(\.note\.md|\.todo\.json|\.[A-Za-z0-9]{1,12})$/.exec(name)?.[1] || '';
    return `${name.slice(0, name.length - extension.length)}_${suffix}${extension}`;
}

/** What a document without a blob is written as, by the same rules as the mounts. */
function rendered(line) {
    const doc = line.document || {};
    const data = doc.data || {};
    const kind = String(line.schema || '').replace(/^data\/schema\//, '');
    if (kind === 'note') return { name: line.name, text: String(data.content ?? '') };
    if (kind === 'tab') return { name: line.name, text: `[InternetShortcut]\nURL=${data.url ?? ''}\n` };
    if (kind === 'link') return { name: line.name, text: `[InternetShortcut]\nURL=${data.uri ?? data.url ?? ''}\n` };
    if (kind === 'task') return { name: line.name, text: `${JSON.stringify(data, null, 2)}\n` };
    const name = /\.json$/i.test(line.name) ? line.name : `${line.name}.json`;
    return { name, text: `${JSON.stringify(doc, null, 2)}\n` };
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const manifest = path.resolve(options.manifest || path.dirname(fileURLToPath(import.meta.url)));
    const store = path.resolve(options.store || path.dirname(manifest));
    const out = path.resolve(options.out || 'restored');
    const log = (...args) => { if (!options.list) console.log(...args); };

    const names = await fs.promises.readdir(manifest).catch(() => fail(`Cannot read the manifest folder ${manifest}`));
    const snapshots = names.filter((name) => SNAPSHOT_FILE.test(name)).sort().reverse();
    const journals = names.filter((name) => JOURNAL_FILE.test(name)).sort();

    // The newest snapshot that reads to its end. With none, the journals alone
    // still name every document that changed while they were written.
    let chosen = null;
    for (const name of snapshots) {
        const id = SNAPSHOT_FILE.exec(name)[1];
        if (options.snapshot && options.snapshot !== id) continue;
        const summary = await snapshotSummary(path.join(manifest, name));
        if (summary.complete) { chosen = { id, name, ...summary }; break; }
        log(`Skipping ${name}: ${summary.reason}`);
    }
    if (options.snapshot && !chosen) fail(`Snapshot ${options.snapshot} is missing or incomplete`);
    if (!chosen && !journals.length) fail(`No snapshot or journal in ${manifest}`);
    if (chosen) log(`Snapshot ${chosen.id}: ${chosen.end.documents} documents, ${chosen.end.folders} folders (workspace ${chosen.header.workspace?.name || chosen.header.workspace?.id})`);
    else log('No complete snapshot: restoring from the journals only');

    // Journals are small next to a snapshot: read them first, keep the last
    // state of each document, and let the snapshot fill in the rest.
    const latest = new Map();
    const folders = [];
    const stale = [];
    const trees = new Map();
    for (const name of journals) {
        if (chosen && JOURNAL_FILE.exec(name)[1] < chosen.id) continue;
        let count = 0;
        for await (const text of lines(path.join(manifest, name))) {
            let line;
            // The last line of a journal can be cut short by a crash.
            try { line = JSON.parse(text); } catch { continue; }
            if (line.type === 'document') latest.set(line.id, line);
            else if (line.type === 'deleted') latest.set(line.id, null);
            else if (line.type === 'folder') folders.push(line);
            else if (line.type === 'stale') stale.push(line);
            count++;
        }
        log(`Journal ${name}: ${count} lines`);
    }

    const report = { manifest, store, out, snapshot: chosen?.id || null, folders: 0, linked: 0, copied: 0, written: 0, existing: 0,
        unfiled: 0, deleted: [...latest.values()].filter((line) => line === null).length, corrupt: [], missing: [],
        reorganised: stale.filter((line) => line.reason !== 'manifest.resumed').length, gaps: stale.filter((line) => line.reason === 'manifest.resumed').length };
    const wanted = (tree) => !options.trees.length || options.trees.includes(tree);
    const made = new Set();
    const folder = async (dir) => {
        if (made.has(dir) || options.list) return;
        await fs.promises.mkdir(dir, { recursive: true });
        made.add(dir);
    };
    const treeDir = (tree, treePath) => path.join(out, segment(tree), ...String(treePath).split('/').filter(Boolean).map(segment));
    const addFolder = async (line) => {
        if (line.kind) trees.set(line.tree, line.kind);
        if ((line.kind || trees.get(line.tree)) !== 'directory' || !wanted(line.tree)) return;
        await folder(treeDir(line.tree, line.path));
        report.folders++;
    };

    // Put one file into `dir`. A name that is taken holds either this document,
    // from an earlier run, or another one, and then the document id is appended.
    const place = async (dir, name, id, put, same) => {
        await folder(dir);
        for (const candidate of [segment(name), segment(withSuffix(name, id))]) {
            const target = path.join(dir, candidate);
            try { await put(target); return target; }
            catch (error) { if (error.code !== 'EEXIST') throw error; }
            if (await same(target)) break;
        }
        report.existing++;
        return null;
    };

    const verified = new Map();
    const materialize = async (line) => {
        const dirs = [];
        for (const placement of line.placements || []) {
            if (placement.type !== 'directory' || !wanted(placement.tree)) continue;
            for (const treePath of placement.paths || []) dirs.push(treeDir(placement.tree, treePath));
        }
        if (!dirs.length) {
            if (options.trees.length) return;
            dirs.push(path.join(out, '_unfiled', segment(String(line.schema || 'document').replace(/^data\/schema\//, '').replace(/\//g, '-'))));
            report.unfiled++;
        }
        if (options.list) {
            const name = line.sha256 ? line.name : rendered(line).name;
            for (const dir of dirs) console.log(`${line.sha256 || ''}\t${line.size ?? ''}\t${path.join(dir, segment(name))}`);
            return;
        }
        if (line.sha256) {
            const blob = blobPath(store, line.sha256);
            if (!blob) {
                report.missing.push({ id: line.id, name: line.name, sha256: line.sha256, stores: line.stores || [],
                    locations: (line.document?.locations || []).map((location) => location.url) });
                return;
            }
            if (options.verify && !verified.has(line.sha256)) verified.set(line.sha256, await sha256Of(blob) === line.sha256);
            if (verified.get(line.sha256) === false) { report.corrupt.push({ id: line.id, name: line.name, sha256: line.sha256 }); return; }
            const modified = Date.parse(line.document?.metadata?.mtime || line.document?.updatedAt || '');
            const source = await fs.promises.stat(blob);
            const same = async (file) => {
                const found = await fs.promises.stat(file);
                if (found.ino === source.ino && found.dev === source.dev) return true;
                return found.size === source.size && await sha256Of(file) === line.sha256;
            };
            for (const dir of dirs) {
                let linked = !options.copy;
                const target = await place(dir, line.name, line.id, async (file) => {
                    if (linked) {
                        try { await fs.promises.link(blob, file); return; }
                        catch (error) { if (error.code === 'EEXIST') throw error; linked = false; }
                    }
                    await fs.promises.copyFile(blob, file, fs.constants.COPYFILE_EXCL);
                    // A copy is its own file, so it can carry the document's time; a link shares the blob's.
                    if (Number.isFinite(modified)) await fs.promises.utimes(file, new Date(), new Date(modified)).catch(() => {});
                }, same);
                if (!target) continue;
                if (linked) report.linked++; else report.copied++;
            }
            return;
        }
        const { name, text } = rendered(line);
        for (const dir of dirs) {
            const target = await place(dir, name, line.id, (file) => fs.promises.writeFile(file, text, { flag: 'wx' }),
                async (file) => await fs.promises.readFile(file, 'utf8') === text);
            if (target) report.written++;
        }
    };

    if (chosen) {
        for await (const text of lines(path.join(manifest, chosen.name), { gzip: true })) {
            const line = JSON.parse(text);
            if (line.type === 'tree') trees.set(line.name, line.kind);
            else if (line.type === 'folder') await addFolder(line);
            else if (line.type === 'document' && !latest.has(line.id)) await materialize(line);
        }
    }
    for (const line of folders) await addFolder(line);
    for (const line of latest.values()) if (line) await materialize(line);

    if (options.list) return;
    await fs.promises.mkdir(out, { recursive: true });
    await fs.promises.writeFile(path.join(out, 'restore-report.json'), `${JSON.stringify(report, null, 2)}\n`);
    const elsewhere = report.missing.filter((entry) => !entry.stores.length).length;
    log(`\nRestored into ${out}`);
    log(`  folders ${report.folders}, files linked ${report.linked}, copied ${report.copied}, documents written ${report.written}`);
    if (report.existing) log(`  ${report.existing} already there from an earlier run`);
    if (report.unfiled) log(`  ${report.unfiled} documents were in no directory tree: see _unfiled/`);
    if (report.reorganised) log(`  the tree was reorganised ${report.reorganised} time(s) after the snapshot: documents under a moved folder are at their earlier path`);
    if (report.gaps) log(`  the manifest was turned off ${report.gaps} time(s) after the snapshot: what changed in that time is missing`);
    if (report.corrupt.length) log(`  ${report.corrupt.length} blobs do not match their checksum and were not restored`);
    if (report.missing.length) {
        log(`  ${report.missing.length} documents have no blob in this store (${elsewhere} were never kept in a content store, ${report.missing.length - elsewhere} should be in one)`);
        log('  restore-report.json lists them with the places they were kept');
    }
    if (report.corrupt.length || report.missing.length > elsewhere) process.exitCode = 1;
}

await main();
