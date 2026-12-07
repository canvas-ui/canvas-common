import { normalizeRemovalPolicy } from './removal-policy.js';
import { DATA_BLOB_BACKEND } from './index/contracts.js';

/**
 * The address of a backend added under `label`: a case- and unicode-preserving
 * slug, so "Fotky" shows as "Fotky" in the tree, not "fotky". Whitespace and
 * separators collapse to '-'. The slug is the immutable backend address, the
 * label stays the display name. Throws when `taken` already holds the address
 * in any letter case.
 */
export function backendSlug(label, taken = []) {
    const name = String(label).normalize('NFC')
        .replace(/[\s\\/]+/g, '-')
        .replace(/[^\p{L}\p{N}._@-]+/gu, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '');
    if (!name) throw new Error(`Backend name "${label}" has no usable characters`);
    const collision = taken.find((existing) => existing.toLowerCase() === name.toLowerCase());
    if (collision) throw new Error(`Backend "${collision}" already exists`);
    return name;
}

/**
 * `credentialsFrom` of an S3 backend whose key pair is kept by the server that
 * created the workspace. Its config holds no `accessKeyId` or
 * `secretAccessKey`: the server hands the pair to the workspace when it starts
 * it (the `serverCredentials` start option), for that one bucket, prefix and
 * endpoint, and the workspace keeps it in memory.
 */
export const SERVER_CREDENTIALS = 'server';

const SCOPE = ['bucket', 'prefix', 'endpoint'];

/** What a key pair kept by a server is for: `{ bucket, prefix, endpoint }` of the backend it created. */
export function bucketScope(config = {}) {
    return Object.fromEntries(SCOPE.map((key) => [key, String(config[key] ?? '')]));
}

/** Whether `held` (`{ bucket, prefix, endpoint, accessKeyId, secretAccessKey }`) is the key pair of this backend. */
export function serverCredentialsCover(config = {}, held = null) {
    return Boolean(held?.accessKeyId && held.secretAccessKey) && SCOPE.every((key) => String(config[key] ?? '') === String(held[key] ?? ''));
}

/**
 * `config` as the S3 driver takes it. A backend with `credentialsFrom: 'server'`
 * gets the key pair in `held`; one whose key pair this workspace was not given
 * (no server started it, it is a copy, or the server no longer has the key)
 * throws, and the message says how to connect the bucket without that server.
 */
export function withServerCredentials(config = {}, held = null) {
    if (config.credentialsFrom !== SERVER_CREDENTIALS) return config;
    if (!serverCredentialsCover(config, held)) {
        throw Object.assign(new Error(`The key of bucket "${config.bucket}" is kept by the server that created this workspace, and this workspace was started without it. `
            + 'To use the bucket here, connect it with keys of your own: PATCH this backend with accessKeyId and secretAccessKey.'), { code: 'SERVER_CREDENTIALS_MISSING', statusCode: 409 });
    }
    return { ...config, accessKeyId: held.accessKeyId, secretAccessKey: held.secretAccessKey };
}

/**
 * What an add or edit of an S3 backend changes in its stored config. A secret
 * that is left out, blank or the redaction marker (`true`) keeps the one in
 * `previous`. Throws when the result would lack a bucket or credentials.
 *
 * `credentialsFrom` cannot be asked for: only the server that creates a
 * workspace sets it. An edit that gives `accessKeyId` and `secretAccessKey` to
 * a backend that has it replaces the server's key pair: the patch then carries
 * `credentialsFrom: undefined`, which removes the field.
 */
export function s3ConfigPatch(input = {}, previous = {}) {
    const patch = {};
    const held = previous.credentialsFrom === SERVER_CREDENTIALS;
    if ('credentialsFrom' in input && (input.credentialsFrom ?? null) !== (previous.credentialsFrom ?? null)) {
        throw new Error('credentialsFrom is set by the server that creates a workspace and cannot be changed; give accessKeyId and secretAccessKey to connect the bucket with keys of your own');
    }
    if ('removalPolicy' in input) patch.removalPolicy = normalizeRemovalPolicy(input.removalPolicy);
    for (const key of ['bucket', 'region', 'endpoint', 'prefix', 'label']) {
        if (key in input) patch[key] = String(input[key] ?? '').trim();
    }
    for (const key of ['accessKeyId', 'secretAccessKey', 'sessionToken']) {
        if (key in input && input[key] !== true && input[key] != null && input[key] !== '') patch[key] = String(input[key]).trim();
    }
    // An empty token explicitly clears temporary credentials; omitted keeps it.
    if (input.sessionToken === '') patch.sessionToken = '';
    if ('mode' in input) {
        if (!['cas', 'path'].includes(input.mode)) throw new Error("mode must be 'cas' or 'path'");
        patch.mode = input.mode;
    }
    for (const key of ['forcePathStyle', 'scanOnStart', 'watch', 'readOnly', 'permanentDelete', 'enabled', 'createBucket']) {
        if (!(key in input)) continue;
        if (typeof input[key] !== 'boolean') throw new Error(`${key} must be a boolean`);
        patch[key] = input[key];
    }
    if ('pollInterval' in input) {
        const ms = Number(input.pollInterval);
        if (!Number.isFinite(ms) || ms < 5000) throw new Error('pollInterval must be at least 5000 ms');
        patch.pollInterval = ms;
    }
    if (held && ['accessKeyId', 'secretAccessKey', 'sessionToken'].some((key) => patch[key])) {
        if (!patch.accessKeyId || !patch.secretAccessKey) throw new Error('The key of this bucket is kept by the server; to replace it with keys of your own give accessKeyId and secretAccessKey together');
        patch.credentialsFrom = undefined;
    }
    const merged = { ...previous, ...patch };
    if (!merged.bucket || !(merged.credentialsFrom === SERVER_CREDENTIALS || (merged.accessKeyId && merged.secretAccessKey))) {
        throw new Error('S3 bucket, accessKeyId and secretAccessKey are required');
    }
    if (merged.mode === 'cas') {
        // Nothing to list in a CAS bucket: no scans, no polling.
        if (patch.scanOnStart === true || patch.watch === true) throw new Error('A CAS-mode bucket holds blobs only; it is not scanned or watched');
    }
    return patch;
}

/**
 * A new S3 backend as `services.stored.backends` holds it: `{ address, config }`
 * for the request an add carries (`name` or `label`, bucket, credentials, mode, …).
 * `taken` are the addresses the workspace already uses. With `serverCredentials`
 * the backend takes no key pair and is recorded with `credentialsFrom: 'server'`.
 */
export function newS3Backend(input = {}, taken = [], { serverCredentials = false } = {}) {
    const label = String(input.label || input.name || input.address || '').trim();
    if (!label) throw new Error('Backend name is required');
    const address = backendSlug(label, taken);
    const held = serverCredentials ? { credentialsFrom: SERVER_CREDENTIALS } : {};
    if (serverCredentials && ['accessKeyId', 'secretAccessKey', 'sessionToken'].some((key) => input[key])) {
        throw new Error("A bucket with credentialsFrom 'server' takes no accessKeyId, secretAccessKey or sessionToken: the server keeps its key");
    }
    const patch = s3ConfigPatch(input, held);
    return {
        address,
        config: {
            enabled: true, supported: true, driver: 's3', label, remote: true, transport: 's3',
            mode: 'path', resync: patch.mode !== 'cas', scanOnStart: patch.mode !== 'cas', watch: false, readOnly: false, ...held, ...patch,
        },
    };
}

/**
 * `services.stored` for a workspace that keeps its data in an S3 bucket from
 * its first start: the bucket is recorded as a CAS-mode backend, exactly as
 * adding it to a running workspace records it, and named as the primary data
 * store. `keepCopy` keeps a local copy of every blob in `workspace:data`.
 *
 * Nothing is sent to the endpoint here. The workspace checks the bucket when
 * it starts, and a bucket that does not answer is reported on the backend.
 *
 * The bucket comes with `credentialsFrom: 'server'` when the server that
 * creates the workspace keeps its key pair, and then with no key pair at all;
 * otherwise with `accessKeyId` and `secretAccessKey`, which are stored like
 * those of any backend: in workspace.json, sealed once the workspace is
 * protected.
 *
 * @param {Object} stored - the `services.stored` to extend
 * @param {Object} bucket - `{ label, bucket, prefix, endpoint, region, forcePathStyle?, createBucket?, keepCopy? }`
 *   with either `credentialsFrom: 'server'` or `accessKeyId` and `secretAccessKey`
 */
export function storedWithPrimaryBucket(stored, { keepCopy = false, credentialsFrom, ...bucket } = {}) {
    if (credentialsFrom !== undefined && credentialsFrom !== SERVER_CREDENTIALS) throw new Error("credentialsFrom is 'server' or left out");
    const { address, config } = newS3Backend({ ...bucket, mode: 'cas' }, Object.keys(stored.backends), { serverCredentials: credentialsFrom === SERVER_CREDENTIALS });
    return {
        ...stored,
        primary: address,
        backends: {
            ...stored.backends,
            ...(keepCopy ? { [DATA_BLOB_BACKEND]: { ...stored.backends[DATA_BLOB_BACKEND], keepCopy: true } } : {}),
            [address]: config,
        },
    };
}
