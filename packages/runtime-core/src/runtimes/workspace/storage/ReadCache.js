import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';

const MAX_ENTRIES = 8192;
const WINDOW_TTL = 5 * 60_000;
const digest = value => createHash('sha256').update(value).digest('hex');

// Only completed whole files survive a restart. A byte window can't be
// verified against the file digest, so it stays scoped to one source/version.
export default class ReadCache {
    #root;
    #budget;
    #entries = new Map();
    #used = 0;
    #reserved = 0;
    #ready;
    #writing = new Set();

    constructor(root, budget) {
        this.#root = path.join(root, 'reads');
        this.setBudget(budget);
    }

    setBudget(budget) {
        this.#budget = Number.isSafeInteger(budget) && budget > 0 ? budget : 0;
        this.#evict();
    }

    async #load() {
        await fs.mkdir(this.#root, { recursive: true, mode: 0o700 });
        const files = [];
        for (const key of await fs.readdir(this.#root)) {
            const file = path.join(this.#root, key);
            if (/^(window-[a-f0-9]{64}|partial-[a-f0-9-]{36})$/.test(key)) await fs.unlink(file).catch(() => {});
            if (!/^[a-f0-9]{64}$/.test(key)) continue;
            const stat = await fs.lstat(file).catch(() => null);
            if (stat?.isFile()) files.push({ key, file, size: stat.size, time: stat.mtimeMs });
        }
        for (const entry of files.sort((a, b) => a.time - b.time)) this.#remember(entry);
    }

    #remember(entry) {
        this.#entries.set(entry.key, entry);
        this.#used += entry.size;
        this.#evict();
    }

    #evict() {
        while (this.#entries.size && (this.#used + this.#reserved > this.#budget || this.#entries.size > MAX_ENTRIES)) {
            const oldest = this.#entries.values().next().value;
            this.#entries.delete(oldest.key);
            this.#used -= oldest.size;
            void fs.unlink(oldest.file).catch(() => {});
        }
    }

    async #hit(key, size, range, stream) {
        const entry = this.#entries.get(key);
        if (!entry || entry.size !== size) return null;
        let handle, valid = false;
        try {
            if (entry.expires <= Date.now()) return null;
            handle = await fs.open(entry.file, 'r');
            if ((await handle.stat()).size !== size) return null;
            valid = true;
            if (this.#entries.get(key) === entry) {
                this.#entries.delete(key);
                this.#entries.set(key, entry);
            }
            if (stream) {
                const data = handle.createReadStream(range || {});
                handle = null;
                return data;
            }
            return await handle.readFile();
        } catch {
            return null;
        } finally {
            await handle?.close().catch(() => {});
            if (this.#entries.get(key) === entry && !valid) {
                this.#entries.delete(key);
                this.#used -= size;
                await fs.unlink(entry.file).catch(() => {});
            }
        }
    }

    async resolve(url, sha, size, options, fetch) {
        if (!this.#budget || !/^[a-f0-9]{64}$/.test(sha) || !Number.isSafeInteger(size) || size <= 0) return fetch();
        this.#ready ??= this.#load();
        try { await this.#ready; } catch { return fetch(); }
        const range = options.stream && options.range;
        if (range && (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end)
            || range.start < 0 || range.end < range.start || range.end >= size)) return fetch();
        const full = await this.#hit(sha, size, range, options.stream);
        if (full) return { data: full, ranged: !!range };
        const partial = range && (range.start !== 0 || range.end !== size - 1);
        const length = partial ? range.end - range.start + 1 : size;
        if (length > this.#budget) return fetch();
        const key = partial ? 'window-' + digest(JSON.stringify([url, sha, size, range.start, range.end])) : sha;
        if (partial) {
            const hit = await this.#hit(key, length, null, true);
            if (hit) return { data: hit, ranged: true };
        }
        const result = await fetch();
        if (!result?.data || (partial && !result.ranged) || this.#writing.has(key) || this.#entries.has(key)) return result;
        const source = result.data;
        if (!options.stream) {
            for await (const _chunk of this.#fill([source], key, length, partial)) { /* drain the single buffer */ }
            return result;
        }
        const data = Readable.from(this.#fill(source, key, length, partial), { objectMode: false });
        source.once('error', error => data.destroy(error));
        data.once('close', () => source.destroy());
        return { ...result, data };
    }

    async *#fill(source, key, size, partial) {
        const tmp = path.join(this.#root, 'partial-' + randomUUID());
        const file = path.join(this.#root, key);
        const hash = partial ? null : createHash('sha256');
        let handle, count = 0;
        if (this.#writing.has(key) || this.#entries.has(key) || this.#reserved + size > this.#budget) {
            yield* source;
            return;
        }
        this.#writing.add(key);
        this.#reserved += size;
        this.#evict();
        let published = false;
        try {
            for await (const chunk of source) {
                if (!chunk.length) continue;
                if (!count) handle = await fs.open(tmp, 'wx', 0o600).catch(() => null);
                count += chunk.length;
                if (handle && count <= size) {
                    hash?.update(chunk);
                    try { await handle.writeFile(chunk); }
                    catch {
                        await handle.close().catch(() => {});
                        handle = null;
                    }
                }
                yield chunk;
            }
            if (!handle || count !== size || (hash && hash.digest('hex') !== key)) return;
            try {
                await handle.close();
                handle = null;
                await fs.rename(tmp, file);
                published = true;
                this.#reserved -= size;
                this.#remember({ key, file, size, expires: partial ? Date.now() + WINDOW_TTL : Infinity });
            } catch { /* The source read succeeds even on a full cache disk. */ }
        } finally {
            await handle?.close().catch(() => {});
            if (!published) {
                this.#reserved -= size;
                await fs.unlink(tmp).catch(() => {});
            }
            this.#writing.delete(key);
        }
    }
}
