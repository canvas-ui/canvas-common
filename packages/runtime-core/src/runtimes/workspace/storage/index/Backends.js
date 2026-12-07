import { assertLocalRoot } from '../local-roots.js';
import path from 'path';
import { randomUUID } from 'node:crypto';
import getFolderSize from 'get-folder-size';
import { parseLocationUrl, deviceFileUrl } from '@augmentd-labs/canvas-synapsd/src/utils/path-helpers.js';
import { getBackendCapabilities } from 'canvas-stored/src/backends/BackendManager.js';
import { normalizeSegment } from '../../../../utils/backend-documents.js';
import { DEFAULT_SYNC_EXCLUSIONS, WORKSPACE_INTERNAL_EXCLUSIONS } from '../../config/constants.js';
import { HOME_STORED_BACKEND, DATA_BLOB_BACKEND, STORED_DRIVERS, LOCAL_DRIVERS, CONTAINER_DRIVERS, REMOTE_RESTART_KEYS, STORE_CHECK_WAIT_MS, STORE_RECHECK_MS, objectsError } from './contracts.js';
import { withServerCredentials } from '../s3-backend-config.js';

export default class Backends {
    #index;
    #runtime;
    // Remote size measurements in flight, by backend name.
    #measuring = new Map();
    constructor(index, runtime) { this.#index = index; this.#runtime = runtime; }


    assertResyncable(backendName) {
        if (!this.#runtime.state.stored) throw new Error('WorkspaceStoredIndex is not running');
        const config = this.#runtime.state.dataBackends[backendName];
        if (!config?.enabled) throw new Error(`Data backend "${backendName}" is disabled`);
        if (!config?.resync) throw new Error(`Data backend "${backendName}" does not support resync`);
        if (!this.#runtime.state.stored.getBackend(backendName)) throw new Error(`Data backend "${backendName}" is not registered`);
    }

    // ── Container (folder) mutation on a writable file backend ────────────────
    // The backend does the fs op; the Workspace facade updates the tree mirror.
    // The mirror tree root for a backend (/<driver>/<address> in the backends tree).
    getBackendTreeRoot(backendName) {
        return this.getBackendRootPath(backendName);
    }

    #mutableFileBackend(backendName) {
        const config = this.#runtime.state.dataBackends[backendName];
        if (!config) throw new Error(`Unknown data backend: ${backendName}`);
        if (!CONTAINER_DRIVERS.has(config.driver)) throw new Error(`Backend "${backendName}" has no mutable folders`);
        if (config.readOnly === true) throw new Error(`Backend "${backendName}" is read-only`);
        if (!this.#runtime.state.stored) throw new Error('WorkspaceStoredIndex is not running');
        const backend = this.#runtime.state.stored.getBackend(backendName);
        if (!backend) throw new Error(`Data backend "${backendName}" is not registered`);
        return backend;
    }

    async createBackendContainer(backendName, key) {
        const backend = this.#mutableFileBackend(backendName);
        const normalized = this.#runtime.objects.objectKey(backend, this.#runtime.objects.objectsBackend(backendName, { write: true }).root, key);
        const coordinated = await this.#runtime.state.policyDirectoryMove?.('create', { backend: backendName, key: normalized });
        if (coordinated) return coordinated;
        return typeof this.#runtime.state.stored.ensureDirectory === 'function' ? this.#runtime.state.stored.ensureDirectory(backendName, normalized) : backend.createContainer(normalized);
    }

    async deleteBackendContainer(backendName, key) {
        const backend = this.#mutableFileBackend(backendName);
        const root = this.#runtime.objects.objectsBackend(backendName, { write: true }).root;
        const normalized = this.#runtime.objects.objectKey(backend, root, key);
        if (this.#runtime.state.stored.supportsScopedFolderDeletion !== true) throw objectsError('Upgrade canvas-stored to 1.12.1 or newer for deletion limited to this backend folder', 'STORED_TOO_OLD', 501);
        const remote = this.#runtime.state.dataBackends[backendName].driver === 'gdrive';
        if (remote && typeof this.#runtime.state.stored.removeDirectory !== 'function') throw objectsError('Upgrade canvas-stored for native Drive folder deletion', 'STORED_TOO_OLD', 501);
        return this.#index.withKeyLock(backendName, normalized, async () => {
            if (!remote && !await backend.statContainer?.(normalized)) return { ok: true, key: normalized, type: 'directory' };
            const release = await this.#runtime.scans.acquireBackendNamespace(backendName);
            try {
                const method = remote ? 'removeDirectory' : 'trashDirectory';
                const result = await this.#runtime.state.stored[method](backendName, normalized, { origin: `backend-delete:${randomUUID()}` });
                await this.#runtime.state.documentMutations;
                return result;
            } finally { release(); }
        });
    }

    async renameBackendContainer(backendName, fromKey, toKey) {
        this.#mutableFileBackend(backendName);
        const result = await this.#index.renameObject(backendName, fromKey, toKey, { directory: true, operationId: randomUUID() });
        if (!result?.ok) {
            const status = { 'not-found': 404, 'target-exists': 409, 'read-only-target': 403, 'invalid-key': 400 }[result?.reason] || 409;
            throw objectsError(`Folder move refused: ${result?.reason || 'unknown error'}`, result?.reason || 'MOVE_FAILED', status);
        }
        return result;
    }

    /**
     * On-demand size of a backend, cached on the backend status so list/status
     * reads show the last measured value. Only runs when explicitly requested.
     *
     * A local backend (file, cacache) is walked with get-folder-size (cross-
     * platform, hardlink/inode-aware: stored's commit() hardlinks, so a naive
     * walk double-counts; `loose` skips unreadable entries).
     *
     * A remote backend that can measure itself (S3: one LIST request per 1000
     * objects under its prefix) runs once in the background however many
     * callers ask. A caller waits up to `wait` ms for it; after that it gets
     * the running totals with `measuring: true` and asks again.
     */
    async getBackendDiskUsage(backendName, { wait = 20_000 } = {}) {
        const config = this.#runtime.state.dataBackends[backendName];
        if (!config) throw Object.assign(new Error(`Unknown data backend: ${backendName}`), { statusCode: 404 });
        const record = (measured) => {
            const usage = { backend: backendName, ...measured, computedAt: new Date().toISOString() };
            this.#runtime.state.backendStatus.set(backendName, {
                ...(this.#runtime.state.backendStatus.get(backendName) || {}),
                diskUsage: usage,
            });
            return usage;
        };
        if (LOCAL_DRIVERS.has(config.driver)) {
            return record({ bytes: await getFolderSize.loose(this.resolveBackendRoot(backendName, config)) });
        }

        let run = this.#measuring.get(backendName);
        if (!run) {
            const live = this.#runtime.state.stored?.getBackend(backendName);
            if (typeof live?.usage !== 'function') {
                const reason = live ? `"${config.driver}" backends cannot measure their size` : `Backend "${backendName}" is not connected; enable it to measure its size`;
                throw Object.assign(new Error(reason), { statusCode: live ? 400 : 409 });
            }
            run = { bytes: 0, objects: 0 };
            run.done = live.usage({ onProgress: (totals) => Object.assign(run, totals) })
                .then(record)
                .finally(() => this.#measuring.delete(backendName));
            this.#measuring.set(backendName, run);
        }
        let timer;
        const pending = new Promise((resolve) => { timer = setTimeout(resolve, wait, null); });
        try {
            return await Promise.race([run.done, pending])
                || { backend: backendName, bytes: run.bytes, objects: run.objects, measuring: true };
        } finally { clearTimeout(timer); }
    }

    /**
     * Apply a data-backend config change to the running stored runtime. Lets
     * the UI flip `enabled` / `watch` without a workspace restart.
     *   - enabled: register & start (and resync if supported) / unregister
     *   - watch: start/stop chokidar on the live backend
     * Other fields just update the cached config (read by #getBackendRootPath
     * et al.) and take effect on the next event.
     */
    async applyBackendConfig(name, fullConfig = {}, patch = {}) {
        if (!this.#runtime.state.stored) return;
        this.#runtime.state.dataBackends = { ...this.#runtime.state.dataBackends, [name]: fullConfig };
        const configured = this.#runtime.state.stored.getBackend(name);
        if (configured && 'removalPolicy' in patch) configured.config.removalPolicy = fullConfig.removalPolicy;

        const isLocal = STORED_DRIVERS.has(fullConfig.driver) && fullConfig.supported !== false;

        if ('enabled' in patch) {
            const live = this.#runtime.state.stored.getBackend(name);
            if (patch.enabled && !live && isLocal) {
                await this.#enable(name, fullConfig);
            } else if (!patch.enabled && live) {
                await live.stop?.().catch(() => {});
                // removeBackend is async (awaits watcher stop before dropping
                // the registry entry) — must be awaited or a re-add races it.
                await this.#runtime.state.stored.removeBackend?.(name);
                this.#runtime.state.backendStatus.delete(name);
                await this.#applyBackendNodeLock(name, false);
            }
        }

        // Remote drivers: credentials/root live on the instance — swap it out
        // when they change (stop → remove → add, watcher restored from config).
        if (!LOCAL_DRIVERS.has(fullConfig.driver) && REMOTE_RESTART_KEYS.some((k) => k in patch) && !('enabled' in patch) && fullConfig.enabled && isLocal) {
            const live = this.#runtime.state.stored.getBackend(name);
            if (live) {
                await live.stop?.().catch(() => {});
                await this.#runtime.state.stored.removeBackend?.(name);
                await this.#registerBackend(name, fullConfig);
                await this.#checkContentStore(name);
            } else {
                // Its registration failed (credentials missing or refused): the
                // edit is the next attempt.
                await this.#enable(name, fullConfig);
            }
        }

        if ('label' in patch && !('enabled' in patch) && fullConfig.enabled !== false && this.#runtime.state.stored.getBackend(name)) {
            await this.#applyBackendNodeLock(name, true);
        }

        // A share has no watcher to start or stop: the setting only decides
        // whether it tails its source's change log.
        if ('watch' in patch && fullConfig.driver === 'share') {
            const live = this.#runtime.state.stored.getBackend(name);
            if (live) live.config.watch = fullConfig.watch === true;
        } else if ('watch' in patch) {
            const live = this.#runtime.state.stored.getBackend(name);
            if (live) {
                if (patch.watch && !live.watching) {
                    await live.watch?.();
                    // Catch up on anything that landed while watch was off —
                    // in the background, the toggle must not block on a scan.
                    if (fullConfig.resync) {
                        try { this.#index.resyncInBackground(name); } catch (err) { this.setBackendError(name, err); }
                    }
                } else if (!patch.watch && live.watching) {
                    await live.stop?.();
                }
            }
        }

        // New exclusion patterns require rebuilding the backend's matcher
        // (chokidar + list/scan share it): re-register the live backend. A
        // follow-up resync applies exclusions retroactively (unlink-only).
        // Skip when 'enabled' just (re)registered the backend above — the fresh
        // registration already carries the full config, exclusions included.
        if ('exclude' in patch && !('enabled' in patch && patch.enabled)) {
            const live = this.#runtime.state.stored.getBackend(name);
            if (live && isLocal && fullConfig.enabled) {
                await live.stop?.().catch(() => {});
                // Async remove must complete before the re-add or it collides.
                await this.#runtime.state.stored.removeBackend?.(name);
                await this.#registerBackend(name, fullConfig);
            }
        }
    }

    async #registerBackend(name, config) {
        await this.#runtime.state.operations.run(`backend.initialize:${name}`, async () => {
            const backend = this.#runtime.state.stored.addBackend(name, this.#backendRegistrationConfig(name, config));
            await backend.ready?.();
        });
    }

    // Register a configured backend with Stored: status, mirror node, and for
    // a content store the question whether its bucket answers. A failure is
    // recorded on the backend, which then shows as an error, and thrown.
    async #connect(name, config) {
        try {
            await this.#registerBackend(name, config);
            this.#runtime.state.backendStatus.set(name, { lastScanAt: null, lastError: null });
            await this.#applyBackendNodeLock(name, true);
            await this.#checkContentStore(name);
        } catch (error) {
            this.setBackendError(name, error);
            // A blob is queued for the content stores connected when it is
            // stored, so one that is not connected misses it.
            if (getBackendCapabilities(config).blobs === true) await this.#setBackfillPending(name, true).catch(() => {});
            throw error;
        }
    }

    // Connect a backend while the index runs and list it in the background.
    async #enable(name, config) {
        await this.#connect(name, config);
        this.uploadMissedBlobs(name);
        // A share is listed when its machine connects, not when it is added.
        if (config.resync && config.driver !== 'share') {
            // Initial/catch-up scan can be slow (a whole external
            // folder) — never block the enable/add call on it.
            try { this.#index.resyncInBackground(name); } catch (err) { this.setBackendError(name, err); }
        }
    }

    // `backfillPending` in a content store's config: blobs were stored while
    // it could not be connected. Kept in workspace.json so that it outlives a
    // restart; uploadMissedBlobs acts on it.
    async #setBackfillPending(name, pending) {
        const config = this.#runtime.state.dataBackends?.[name];
        if (!config || (config.backfillPending === true) === pending) return;
        const backfillPending = pending ? true : undefined;
        this.#runtime.state.dataBackends = { ...this.#runtime.state.dataBackends, [name]: { ...config, backfillPending } };
        await this.#runtime.state.persistBackendConfig?.(name, { backfillPending });
    }

    /**
     * Queue, for every connected content store marked `backfillPending` (or
     * the one named), the blobs the local store holds that it lacks. Runs in
     * the background; a run that queued them all clears the mark.
     */
    uploadMissedBlobs(only = null) {
        const stored = this.#runtime.state.stored;
        for (const [name, config] of Object.entries(this.#runtime.state.dataBackends || {})) {
            if ((only && name !== only) || config?.backfillPending !== true || !stored?.getBackend(name)) continue;
            this.#index.backfillCasStore(name)
                // A stop ends the run early: the mark stays for the next start.
                .then(({ failed }) => (failed || this.#runtime.state.stored !== stored ? null : this.#setBackfillPending(name, false)))
                .catch((error) => this.#runtime.state.logger.warn({ workspaceId: this.#runtime.state.workspaceId, backend: name, error: error.message }, 'Content store backfill failed'));
        }
    }

    async registerConfiguredBackends() {
        for (const [backendName, config] of Object.entries(this.#runtime.state.dataBackends || {})) {
            if (!config?.enabled || config.supported === false || !STORED_DRIVERS.has(config.driver)) continue;
            await this.#connect(backendName, config).catch(() => {});
        }
    }

    /**
     * A content store is never scanned, so its registration is where its
     * bucket is asked whether it answers. A backend connected with
     * `createBucket` gets a missing bucket made by that question. A store that
     * does not answer carries the reason as its `lastError` and is asked again
     * until it does. Its uploads wait in the storage operations meanwhile:
     * those that could not connect are retried on the executor's schedule,
     * those the endpoint refused are blocked and are queued again when the
     * store answers. Resolves with the first answer, or after
     * STORE_CHECK_WAIT_MS.
     */
    async #checkContentStore(name) {
        const state = this.#runtime.state;
        const stored = state.stored;
        const backend = stored?.getBackend(name);
        if (backend?.capabilities?.blobs !== true || typeof backend.verifyRoot !== 'function') return;
        const registered = () => state.stored === stored && stored.getBackend(name) === backend;
        let late = false;
        const ask = async (attempt) => {
            const live = await backend.verifyRoot().catch((error) => ({ ok: false, reason: error.code || error.name, error: error.message }));
            if (!registered()) return;
            // A network failure has no name of its own, only a message.
            const why = [live.reason === 'Error' ? null : live.reason, live.error === live.reason ? null : live.error].filter(Boolean).join(': ');
            state.backendStatus.set(name, { ...state.backendStatus.get(name), lastError: live.ok ? null : `Bucket is not reachable: ${why || 'no answer'}` });
            if (live.ok) {
                if (attempt || late) stored.replicas?.retryBlocked();
                return;
            }
            const timer = setTimeout(() => {
                state.storeChecks.delete(timer);
                if (registered()) ask(attempt + 1).catch(() => {});
            }, STORE_RECHECK_MS[Math.min(attempt, STORE_RECHECK_MS.length - 1)]);
            timer.unref?.();
            state.storeChecks.add(timer);
        };
        let wait;
        await Promise.race([ask(0).catch(() => {}), new Promise((resolve) => { wait = setTimeout(() => { late = true; resolve(); }, STORE_CHECK_WAIT_MS); })]);
        clearTimeout(wait);
    }

    // Shared registration config: resolved root + effective exclusions (defaults
    // ∪ per-backend user patterns) wired into the driver's shared ignore matcher.
    #backendRegistrationConfig(backendName, config = {}) {
        if (!LOCAL_DRIVERS.has(config.driver)) return this.#remoteRegistrationConfig(backendName, config);
        const root = this.resolveBackendRoot(backendName, config);
        // Also for a root that came in with an imported or edited workspace.json.
        assertLocalRoot(root, this.#runtime.state.rootPath);
        return {
            ...config,
            root,
            // A workspace can roam between machines/filesystems. Old resyncs
            // persisted host-specific dev/ino values even for its own stores.
            // Ignore those there; external mounts retain their identity gate.
            fsid: this.isWorkspaceOwnedRoot(backendName, config) ? null : config.fsid,
            ignored: this.#effectiveExclusions(config, root),
            // External (device-anchored) mounts must never auto-create their
            // mountpoint: a created-empty dir at an unmounted path would make
            // "absent" scan as "empty". Managed workspace stores may create.
            createRoot: config.device?.id ? false : config.createRoot !== false,
            provider: config.provider || 'fs',
            account: config.account || 'workspace',
            container: config.container || (backendName === HOME_STORED_BACKEND ? 'home' : 'data'),
        };
    }

    isWorkspaceOwnedRoot(backendName, config) {
        if (![HOME_STORED_BACKEND, DATA_BLOB_BACKEND].includes(backendName)
            || config.device?.id || config.createRoot === false) return false;
        const relative = path.relative(this.#runtime.state.rootPath, this.resolveBackendRoot(backendName, config));
        return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
    }

    // Remote drivers have no on-disk root and no exclusion matcher: the config
    // goes to the driver as-is (credentials included — the driver is the only
    // consumer), plus the source descriptor stored stamps on every location.
    // The key pair of a bucket whose credentials the server keeps is added
    // here, so that it exists in the driver and in no config map.
    #remoteRegistrationConfig(backendName, config = {}) {
        const connection = config.driver === 's3' ? withServerCredentials(config, this.#runtime.state.getServerCredentials?.()) : config;
        const { root: _root, exclude: _exclude, ...rest } = connection;
        return {
            ...rest,
            provider: config.provider || config.driver,
            account: config.account || backendName,
            container: config.container || config.folderId || 'root',
            algorithms: ['sha256'],
            // A share's name is the authority of its file:// URLs.
            ...(config.driver === 'share' ? { share: backendName } : {}),
        };
    }

    #effectiveExclusions(config = {}, backendRoot = null) {
        if (config.driver !== 'file') return undefined;
        const user = Array.isArray(config.exclude) ? config.exclude.filter((p) => typeof p === 'string' && p.trim()) : [];
        return [...this.#structuralExclusions(backendRoot), ...DEFAULT_SYNC_EXCLUSIONS, ...user];
    }

    /**
     * Root-anchored patterns for the workspace's own runtime dirs that live
     * inside this backend's root. The `home` layout puts the home backend's
     * root AT the workspace root, so `.workspace/` (and anything a config
     * remapped out of it) has to be pruned explicitly — dotfiles are excluded
     * by default too, but that rule is user-facing policy while this one is
     * structural: without it the workspace indexes its own database.
     */
    #structuralExclusions(backendRoot) {
        const patterns = [...WORKSPACE_INTERNAL_EXCLUSIONS];
        if (!backendRoot) return patterns;
        const root = path.resolve(backendRoot);
        for (const internal of this.#runtime.state.internalPaths) {
            if (internal === root || !internal.startsWith(root + path.sep)) continue;
            const rel = path.relative(root, internal).split(path.sep).join('/');
            if (!rel || rel.startsWith('..')) continue;
            patterns.push(rel, `${rel}/**`);
        }
        return [...new Set(patterns)];
    }

    /** Effective exclusion patterns for a backend (structural + defaults + user), for the API. */
    getEffectiveExclusions(backendName) {
        const config = this.#runtime.state.dataBackends[backendName];
        if (!config) return [];
        return this.#effectiveExclusions(config, this.resolveBackendRoot(backendName, config)) ?? [];
    }

    isConfiguredLocalBackend(backendName) {
        const config = this.#runtime.state.dataBackends[backendName];
        return !!config && config.supported !== false && STORED_DRIVERS.has(config.driver);
    }

    /**
     * Resolve a backend for byte-level ops (delete). A disabled-but-configured
     * LOCAL backend is registered transiently: the enable-lock forbids
     * destroying an active backend's whole subtree, so "disable, then destroy"
     * is the designed flow — the bytes must still be reachable afterwards.
     */
    ensureByteOpsBackend(backendName) {
        const live = this.#runtime.state.stored.getBackend(backendName);
        if (live) return { backend: live, transient: false };
        if (!this.isConfiguredLocalBackend(backendName)) return { backend: null, transient: false };
        const config = this.#runtime.state.dataBackends[backendName];
        this.#runtime.state.stored.addBackend(backendName, {
            ...this.#backendRegistrationConfig(backendName, config),
            // Byte-ops only — never start a watcher on a transiently-registered
            // (disabled) backend.
            watch: false,
        });
        return { backend: this.#runtime.state.stored.getBackend(backendName), transient: true };
    }

    /**
     * Delete the bytes behind a single stored:// URL (blob-cascade seam for
     * plain index-deletes of managed-store-only documents). Refuses read-only
     * and unknown backends; registers a disabled local backend transiently.
     */
    async deleteStoredUrl(url) {
        if (!this.#runtime.state.stored) throw new Error('WorkspaceStoredIndex is not running');
        const parsed = parseLocationUrl(url);
        if (parsed?.scheme !== 'stored') throw new Error(`Not a stored:// URL: ${url}`);
        const { backend, transient } = this.ensureByteOpsBackend(parsed.backend);
        try {
            if (!backend || !backend.canDelete || this.#runtime.state.dataBackends[parsed.backend]?.readOnly === true) {
                return { ok: false, reason: 'backend is read-only or not configured' };
            }
            return await this.#runtime.state.stored.deleteByUrl(url);
        } finally {
            if (transient) await this.#runtime.state.stored.removeBackend?.(parsed.backend);
        }
    }

    // Enable-lock: while a backend is enabled its /<driver>/<address> mirror
    // node in the backends tree is structurally locked (can't be removed/
    // renamed). Released on disable/remove — NOT on stop() (the config still
    // says enabled).
    async #applyBackendNodeLock(backendName, enabled) {
        const root = this.getBackendRootPath(backendName);
        if (!root) return;
        // The node shows the backend's label when it has one ("1TB WD" for
        // wd1t.home, "Financial Reports" for a mount). A locked node takes no
        // label, so it is released, named and locked again.
        const label = this.#runtime.state.dataBackends[backendName]?.label;
        if (enabled && label && this.#runtime.state.labelBackendNode) {
            await Promise.resolve(this.#runtime.state.unlockBackendNode?.(root, backendName)).catch(() => {});
            await Promise.resolve(this.#runtime.state.labelBackendNode(root, String(label))).catch((err) =>
                this.#runtime.state.logger.warn({ workspaceId: this.#runtime.state.workspaceId, backend: backendName, error: err.message }, 'Backend node label update failed'));
        }
        const hook = enabled ? this.#runtime.state.lockBackendNode : this.#runtime.state.unlockBackendNode;
        if (!hook) return;
        await Promise.resolve(hook(root, backendName)).catch((err) =>
            this.#runtime.state.logger.warn({ workspaceId: this.#runtime.state.workspaceId, backend: backendName, error: err.message }, 'Backend node lock update failed'));
    }

    /**
     * A backend's config was deleted. Its tree node is unlocked, the engine
     * stops tracking replicas on it, documents lose the locations that pointed
     * at it (the last-location policy applies). Returns its tree root, if any.
     */
    // A mirrored backend's documents are the ones under its tree root; one
    // without a mirror is found by sweeping every file document.
    async forgetBackend(backendName, { purge = false } = {}) {
        const root = this.getBackendRootPath(backendName);
        await this.#applyBackendNodeLock(backendName, false);
        const documents = root ? await this.#runtime.projection.forgetBackendLocations(backendName, root, { purge }) : null;
        const { [backendName]: removed, ...rest } = this.#runtime.state.dataBackends;
        this.#runtime.state.dataBackends = rest;
        await this.#runtime.state.stored?.replicas.forgetBackend(backendName);
        if (!root) await this.#runtime.projection.purgeDeadBackendLocations();
        return removed ? { root, documents } : null;
    }

    /**
     * Ids of a mirrored backend's documents by whether they live only there
     * (`exclusive: true`) or elsewhere too (`false`). Null for a backend without a tree root.
     */
    async backendDocumentIds(backendName, { exclusive }) {
        const root = this.getBackendRootPath(backendName);
        return root ? this.#runtime.projection.backendDocumentIds(backendName, root, { exclusive }) : null;
    }

    resolveBackendRoot(backendName, config = {}) {
        const configuredRoot = config.root || '';
        if (configuredRoot.includes('{WORKSPACE_ROOT}')) {
            return configuredRoot.replaceAll('{WORKSPACE_ROOT}', this.#runtime.state.rootPath);
        }
        if (backendName === HOME_STORED_BACKEND) return this.#runtime.state.homePath;
        if (backendName === DATA_BLOB_BACKEND) return this.#runtime.state.dataPath;
        return configuredRoot || this.#runtime.state.dataPath;
    }

    /**
     * Stable tree node for a backend under the strict mirror schema:
     *   /<driver>/<resource-address> (in the dedicated backends tree)
     * The resource address is the backend name (e.g. 'workspace:home'); remote
     * drivers (s3, …) may extend this with container/bucket segments later.
     *
     * Mirrored backends are the enumerable, non-managed ones: managed blob
     * stores (workspace:data) are opaque by design — their
     * documents are filed by the connector that persisted them (e.g. mail under
     * /imap/...). Config presence, not `enabled`, gates the path so the
     * disable-then-destroy flow can still resolve a disabled backend's subtree.
     */
    getBackendRootPath(backendName) {
        const config = this.#runtime.state.dataBackends[backendName];
        if (!config || config.supported === false) return null;
        if (config.managed === true) return null;
        const driver = String(config.driver || 'file').toLowerCase();
        const live = this.#runtime.state.stored?.getBackend(backendName);
        // Offline/disabled backends fall back to the driver's static answer so
        // the disable-then-destroy flow still resolves the mirror subtree.
        const canEnumerate = live ? live.capabilities?.canEnumerate === true : getBackendCapabilities({ ...config, driver }).canEnumerate === true;
        if (!canEnumerate) return null;
        // Case/unicode-preserving: the mount slug is user-facing ("Fotky" must
        // not become "fotky" in the tree). Only path-hostile chars are squashed.
        const address = String(backendName || '').replace(/[^\p{L}\p{N}._:@-]+/gu, '-');
        // Anchor-first mirror grammar — the first segment names what the data is
        // anchored to, not the driver (driver stays a config/API concept):
        //   /workspace/<store>        workspace-anchored (workspace:home → /workspace/home)
        //   /device/<device>/<mount>  device-anchored fs mounts (device segment is
        //                             the config snapshot — stable across renames)
        //   /device/<site>/<share>    shares: a folder on another machine, named
        //                             <share>.<site> (wd1t.home → /device/home/wd1t)
        //   /<driver>/<address>       connectors/remotes (imap, s3, …)
        if (driver === 'share') {
            const [share, site] = backendName.split('.');
            return `/device/${site}/${share}`;
        }
        const deviceSegment = config.device?.name
            ? String(config.device.name).replace(/[^\p{L}\p{N}._@-]+/gu, '-')
            : null;
        if (deviceSegment) return `/device/${deviceSegment}/${address}`;
        if (backendName.startsWith('workspace:')) {
            const store = normalizeSegment(backendName.slice('workspace:'.length)).replace(/\//g, '-');
            return `/workspace/${store}`;
        }
        return `/${driver}/${address}`;
    }

    /**
     * External (device-scoped) mount info for a backend: a user-added file
     * backend rooted outside the workspace (config.device snapshot present).
     * These get a portable file://<deviceId>/<abs-path> location alongside the
     * server-local stored:// one. Returns { deviceId, root } or null.
     */
    externalMountInfo(backendName) {
        const config = this.#runtime.state.dataBackends[backendName];
        if (!config || config.driver !== 'file' || !config.device?.id) return null;
        const root = config.root || '';
        if (!root || root.includes('{WORKSPACE_ROOT}')) return null;
        return { deviceId: config.device.id, root };
    }

    /** file://<deviceId>/<abs-path> twin URL for a key on an external mount (or null). */
    deviceFileLocationUrl(backendName, key) {
        const mount = this.externalMountInfo(backendName);
        if (!mount || !key) return null;
        return deviceFileUrl(mount.deviceId, path.join(mount.root, key));
    }

    /**
     * Map a file://<deviceId>/<path> location to a local absolute path — only
     * when the authority is this server's device and the path lies under a
     * configured external mount root (a crafted location must never read
     * arbitrary server files). Returns { abs, backendName } or null.
     */
    resolveLocalDevicePath(deviceId, key) {
        if (!this.#runtime.state.device?.deviceId || deviceId !== this.#runtime.state.device.deviceId) return null;
        const abs = path.resolve('/', String(key || ''));
        for (const backendName of Object.keys(this.#runtime.state.dataBackends || {})) {
            const mount = this.externalMountInfo(backendName);
            if (!mount) continue;
            const root = path.resolve(mount.root);
            if (abs === root || abs.startsWith(root + path.sep)) return { abs, backendName };
        }
        return null;
    }

    /**
     * Inverse of #getBackendRootPath: map a backends-tree path back to the
     * configured backend it mirrors (prefix match). Returns the backend name or
     * null when no configured backend owns the path (e.g. imap subtrees — those
     * are the mail service's, resolved separately).
     */
    resolveBackendForTreePath(treePath) {
        const normalized = String(treePath || '').replace(/\/+/g, '/').replace(/\/$/, '');
        for (const backendName of Object.keys(this.#runtime.state.dataBackends || {})) {
            const root = this.getBackendRootPath(backendName);
            if (root && (normalized === root || normalized.startsWith(`${root}/`))) return backendName;
        }
        return null;
    }

    /** Public accessor for the mirror node of a backend (Workspace lock wiring). */


    setBackendError(backendName, error) {
        this.#runtime.state.backendStatus.set(backendName, {
            ...(this.#runtime.state.backendStatus.get(backendName) || {}),
            lastError: error?.message || String(error),
        });
    }
}
