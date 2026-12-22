'use strict';

/**
 * Confinement of user-authored code: hook scripts and rule scripts.
 *
 * Such code runs in its own process, never in the workspace process, inside
 * a bubblewrap sandbox that shows it:
 *   - the workspace's files (read-write), with the workspace's own runtime
 *     folders (database, config, keys, logs) hidden,
 *   - the hooks and scripts folders (read-only),
 *   - the workspace's temp folder and a private home folder (read-write),
 *   - the system's programs and libraries (read-only), a private /tmp, /proc
 *     and /dev.
 * Nothing else of the machine exists for it: no other workspace, no server
 * home, no account home, no other process. Its environment is built here and
 * carries nothing of the server's.
 *
 * Only built-in download tools share the network, with a private staging folder.
 */

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_RUNTIME = path.resolve(HERE, '../../..');
const PACKAGE_JSON = path.resolve(WORKSPACE_RUNTIME, '../../../package.json');

/** Entry of the process that loads and runs hook files. */
export const RUNNER = path.join(HERE, 'runner.js');

// What the runner imports besides node builtins: this folder, the document
// classifier and the module it imports, and the package file that marks them
// as ES modules.
const RUNNER_FILES = [
    HERE,
    path.join(WORKSPACE_RUNTIME, 'db/classifier.js'),
    path.join(WORKSPACE_RUNTIME, 'db/placements.js'),
    PACKAGE_JSON,
];

const SYSTEM_DIRS = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32'];
const SYSTEM_FILES = ['/etc/localtime', '/etc/ld.so.cache', '/etc/alternatives'];
const NETWORK_FILES = ['/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/ssl/certs'];
const PROBE_RETRY_MS = 30_000;

const inside = (parent, child) => child === parent || child.startsWith(parent + path.sep);
const exists = (target) => { try { fs.lstatSync(target); return true; } catch { return false; } };

/**
 * The folders of a workspace that confined code works with.
 * @returns {{ home: string, tmp: string, scriptHome: string, readOnly: string[], hidden: string[] }}
 */
function sandboxFolders(workspace) {
    const home = path.resolve(workspace.homePath);
    // The workspace's own runtime folders, where they lie inside its files;
    // a folder inside another one of them is hidden with it.
    const internal = (workspace.internalPaths || []).map(p => path.resolve(p)).filter(p => p !== home && inside(home, p));
    return {
        home,
        tmp: path.resolve(workspace.tmpPath),
        scriptHome: path.join(path.resolve(workspace.varPath), 'sandbox-home'),
        readOnly: [...new Set([workspace.hooksPath, workspace.scriptsPath].map(p => path.resolve(p)))],
        hidden: [...new Set(internal)].filter(p => !internal.some(other => other !== p && inside(other, p))),
    };
}

/** Environment of confined code: nothing of the server's except PATH and locale. */
export function sandboxEnv(workspace, extra = {}) {
    const { tmp, scriptHome } = sandboxFolders(workspace);
    return {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
        ...(process.env.TZ ? { TZ: process.env.TZ } : {}),
        HOME: scriptHome,
        TMPDIR: tmp,
        CANVAS_WORKSPACE: String(workspace.id || ''),
        ...extra,
    };
}

function systemArgs(network = false) {
    const args = ['--unshare-all', '--new-session', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'];
    args.push('--cap-drop', 'ALL', '--die-with-parent');
    if (network) args.push('--share-net');
    for (const dir of SYSTEM_DIRS) {
        let stat;
        try { stat = fs.lstatSync(dir); } catch { continue; }
        if (stat.isSymbolicLink()) args.push('--symlink', fs.readlinkSync(dir), dir);
        else args.push('--ro-bind', dir, dir);
    }
    for (const file of network ? [...SYSTEM_FILES, ...NETWORK_FILES] : SYSTEM_FILES) {
        // A link (resolv.conf under systemd) is bound by what it points to.
        try { args.push('--ro-bind', fs.realpathSync(file), file); } catch { /* not on this system */ }
    }
    if (!network && !SYSTEM_DIRS.some(dir => inside(dir, process.execPath))) {
        args.push('--ro-bind', process.execPath, process.execPath);
    }
    return args;
}

// Pin each mount before validating it. A symlink swap must never expose a
// different directory between validation and bubblewrap startup.
function launch(args, options, configure) {
    const stdio = [...options.stdio];
    const mount = (dir, readOnly = false, fileTarget) => {
        const fd = fs.openSync(dir, fs.constants.O_RDONLY | (fileTarget ? 0 : fs.constants.O_DIRECTORY) | fs.constants.O_NOFOLLOW);
        const index = stdio.push(fd) - 1;
        if (fs.readlinkSync('/proc/self/fd/' + fd) !== dir) throw new Error('Unsafe sandbox mount: ' + dir);
        if (fileTarget) {
            if (!fs.fstatSync(fd).isFile()) throw new Error('Expected a regular file: ' + dir);
            args.push('--ro-bind-data', String(index), fileTarget);
            return;
        }
        args.push(readOnly ? '--ro-bind-fd' : '--bind-fd', String(index), dir);
    };
    try {
        configure(mount);
        return spawn('bwrap', args, { ...options, stdio });
    } finally {
        for (const fd of stdio.slice(options.stdio.length)) fs.closeSync(fd);
    }
}

// Event and rule IDs are caller input. Never use them as filesystem paths.
export function scratchDirectory(workspace, prefix) {
    const tmp = path.resolve(workspace.tmpPath, 'automation');
    if (!inside(path.resolve(workspace.rootPath), tmp)) throw new Error('Outside workspace: ' + tmp);
    fs.mkdirSync(tmp, { recursive: true });
    if (fs.realpathSync(tmp) !== tmp) throw new Error('Unsafe workspace tmp directory');
    return fs.mkdtempSync(path.join(tmp, prefix));
}

export function spawnConfined(workspace, { command, args, runner = false }, options) {
    const { home, tmp, scriptHome, readOnly, hidden } = sandboxFolders(workspace);
    const root = path.resolve(workspace.rootPath);
    for (const dir of [home, tmp, scriptHome, ...readOnly]) {
        if (!inside(root, dir)) throw new Error('Outside workspace: ' + dir);
    }
    for (const dir of [home, tmp, scriptHome]) fs.mkdirSync(dir, { recursive: true });
    const wrapped = systemArgs();
    return launch(wrapped, options, mount => {
        mount(home);
        for (const dir of hidden) wrapped.push('--tmpfs', dir);
        for (const dir of readOnly) if (exists(dir)) mount(dir, true);
        mount(tmp);
        mount(scriptHome);
        if (runner) for (const file of RUNNER_FILES) wrapped.push('--ro-bind', file, file);
        wrapped.push('--chdir', options.cwd, '--', command, ...args);
    });
}

export const videoToolPath = path.resolve(path.dirname(PACKAGE_JSON), 'runtimes/yt-dlp');

export function spawnDownloadTool(command, args, cwd) {
    if (!['yt-dlp', 'wget', 'ffmpeg'].includes(command)) throw new Error('Unknown download tool');
    const wrapped = systemArgs(true);
    return launch(wrapped, {
        stdio: ['ignore', 'pipe', 'pipe'], detached: true,
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp', LANG: 'C.UTF-8' },
    }, mount => {
        if (cwd) mount(cwd);
        const bundled = command === 'yt-dlp' && exists(videoToolPath);
        if (bundled) mount(videoToolPath, true, '/canvas/yt-dlp');
        const executable = bundled ? ['python3', '-I', '/canvas/yt-dlp'] : [command];
        wrapped.push('--chdir', cwd || '/tmp', '--', ...executable, ...args);
    });
}

let probe = null;
// When a failed probe may run again; 0 while none has failed.
let retryAt = 0;

function probeBubblewrap() {
    return new Promise((resolve, reject) => {
        execFile('bwrap', [...systemArgs(), '--', process.execPath, '-e', ''], { timeout: 15_000, env: { PATH: process.env.PATH || '' } }, (err, _stdout, stderr) => {
            if (!err) return resolve();
            const why = err.code === 'ENOENT' ? 'bubblewrap (bwrap) is not installed' : String(stderr || err.message).trim().split('\n').pop();
            reject(Object.assign(new Error(
                'Scripts run confined to their workspace, and this server cannot confine them: '
                + `${why}. Install bubblewrap and allow unprivileged user namespaces.`,
            ), { code: 'HOOK_SANDBOX_UNAVAILABLE' }));
        });
    });
}

/**
 * Resolves when confined code can run on this machine; rejects with
 * `HOOK_SANDBOX_UNAVAILABLE` and the reason when it cannot.
 */
export async function assertSandbox() {
    if (!probe || (retryAt && Date.now() >= retryAt)) {
        retryAt = 0;
        probe = probeBubblewrap();
        probe.catch(() => { retryAt = Date.now() + PROBE_RETRY_MS; });
    }
    return probe;
}
