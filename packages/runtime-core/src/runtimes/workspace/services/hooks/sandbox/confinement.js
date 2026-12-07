'use strict';

/**
 * Confinement of user-authored code: hook scripts and rule scripts.
 *
 * Such code runs in its own process, never in the workspace process, and by
 * default inside a bubblewrap sandbox that shows it:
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
 * Settings (process environment):
 *   CANVAS_HOOK_SANDBOX          `bwrap` (default) or `none`. `none` runs the
 *                                code unconfined under the server's account;
 *                                it is for a server with a single user.
 *   CANVAS_HOOK_SANDBOX_NETWORK  `host` (default) or `none`.
 *   CANVAS_HOOK_SANDBOX_PATHS    extra read-only folders, separated like PATH
 *                                (tools installed outside /usr).
 */

import { execFile } from 'node:child_process';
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
const SYSTEM_FILES = [
    '/etc/resolv.conf', '/etc/hosts', '/etc/host.conf', '/etc/gai.conf', '/etc/nsswitch.conf',
    '/etc/passwd', '/etc/group', '/etc/localtime', '/etc/mime.types', '/etc/protocols', '/etc/services',
    '/etc/ssl', '/etc/ca-certificates', '/etc/pki', '/etc/alternatives',
    '/etc/ld.so.cache', '/etc/ld.so.conf', '/etc/ld.so.conf.d',
];
const MODES = ['bwrap', 'none'];
const NETWORKS = ['host', 'none'];
const PROBE_RETRY_MS = 30_000;

function setting(name, allowed) {
    const value = String(process.env[name] || allowed[0]).trim().toLowerCase();
    if (!allowed.includes(value)) {
        throw Object.assign(new Error(`${name} is "${process.env[name]}"; it is one of: ${allowed.join(', ')}`), { code: 'HOOK_SANDBOX_CONFIG' });
    }
    return value;
}

/** `bwrap` or `none`. */
export function sandboxMode() { return setting('CANVAS_HOOK_SANDBOX', MODES); }

const inside = (parent, child) => child === parent || child.startsWith(parent + path.sep);
const exists = (target) => { try { fs.lstatSync(target); return true; } catch { return false; } };

/**
 * The folders of a workspace that confined code works with.
 * @returns {{ home: string, tmp: string, scriptHome: string, readOnly: string[], hidden: string[] }}
 */
export function sandboxFolders(workspace) {
    const home = path.resolve(workspace.homePath);
    // The workspace's own runtime folders, where they lie inside its files;
    // a folder inside another one of them is hidden with it.
    const internal = (workspace.internalPaths || []).map(p => path.resolve(p)).filter(p => p !== home && inside(home, p));
    return {
        home,
        tmp: path.resolve(workspace.tmpPath),
        scriptHome: path.join(path.resolve(workspace.varPath), 'sandbox-home'),
        readOnly: [...new Set([workspace.gitInternalPath, workspace.hooksPath, workspace.scriptsPath].map(p => path.resolve(p)))],
        hidden: [...new Set(internal)].filter(p => !internal.some(other => other !== p && inside(other, p))),
    };
}

/** Environment of confined code: nothing of the server's except PATH and locale. */
export function sandboxEnv(workspace, extra = {}) {
    const { tmp, scriptHome } = sandboxFolders(workspace);
    return {
        PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
        ...(process.env.TZ ? { TZ: process.env.TZ } : {}),
        HOME: scriptHome,
        TMPDIR: tmp,
        CANVAS_WORKSPACE: String(workspace.id || ''),
        ...extra,
    };
}

function systemArgs() {
    const args = ['--unshare-all', '--new-session', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'];
    if (setting('CANVAS_HOOK_SANDBOX_NETWORK', NETWORKS) === 'host') args.push('--share-net');
    for (const dir of SYSTEM_DIRS) {
        let stat;
        try { stat = fs.lstatSync(dir); } catch { continue; }
        if (stat.isSymbolicLink()) args.push('--symlink', fs.readlinkSync(dir), dir);
        else args.push('--ro-bind', dir, dir);
    }
    for (const file of SYSTEM_FILES) {
        // A link (resolv.conf under systemd) is bound by what it points to.
        try { args.push('--ro-bind', fs.realpathSync(file), file); } catch { /* not on this system */ }
    }
    const extra = String(process.env.CANVAS_HOOK_SANDBOX_PATHS || '').split(path.delimiter).map(p => p.trim()).filter(Boolean);
    for (const target of [process.execPath, ...extra]) {
        if (!path.isAbsolute(target) || !exists(target)) continue;
        if (SYSTEM_DIRS.some(dir => inside(dir, target))) continue;
        args.push('--ro-bind', target, target);
    }
    return args;
}

function workspaceArgs({ home, tmp, scriptHome, readOnly, hidden }) {
    const args = ['--bind', home, home];
    // Mounts apply in order: the files first, then empty folders over the
    // workspace's own runtime folders, then the few of those a script needs.
    for (const dir of hidden) args.push('--tmpfs', dir);
    for (const dir of readOnly) if (exists(dir)) args.push('--ro-bind', dir, dir);
    args.push('--bind', tmp, tmp, '--bind', scriptHome, scriptHome);
    return args;
}

/**
 * The command that runs `command` confined to `workspace`.
 * @param {Object} workspace
 * @param {Object} spec
 * @param {string} spec.command
 * @param {string[]} [spec.args]
 * @param {string} [spec.cwd] - working folder, inside the workspace
 * @param {boolean} [spec.runner] - the command is the hook runner: its own files are shown to it
 * @returns {{ command: string, args: string[] }} unchanged when CANVAS_HOOK_SANDBOX is `none`
 */
export function confine(workspace, { command, args = [], cwd, runner = false }) {
    const folders = sandboxFolders(workspace);
    // The working folder, TMPDIR and HOME of the code exist in either mode.
    for (const dir of [folders.home, folders.tmp, folders.scriptHome]) fs.mkdirSync(dir, { recursive: true });
    if (sandboxMode() === 'none') return { command, args };
    const wrapped = [...systemArgs(), ...workspaceArgs(folders), '--die-with-parent'];
    if (runner) for (const file of RUNNER_FILES) wrapped.push('--ro-bind', file, file);
    if (cwd) wrapped.push('--chdir', cwd);
    return { command: 'bwrap', args: [...wrapped, '--', command, ...args] };
}

let probe = null;
// When a failed probe may run again; 0 while none has failed.
let retryAt = 0;

function probeBubblewrap() {
    return new Promise((resolve, reject) => {
        execFile('bwrap', [...systemArgs(), '--die-with-parent', '--', process.execPath, '-e', ''], { timeout: 15_000, env: { PATH: process.env.PATH || '' } }, (err, _stdout, stderr) => {
            if (!err) return resolve();
            const why = err.code === 'ENOENT' ? 'bubblewrap (bwrap) is not installed' : String(stderr || err.message).trim().split('\n').pop();
            reject(Object.assign(new Error(
                'Scripts run confined to their workspace, and this server cannot confine them: '
                + `${why}. Install bubblewrap and allow unprivileged user namespaces, `
                + 'or set CANVAS_HOOK_SANDBOX=none on a server with a single user.',
            ), { code: 'HOOK_SANDBOX_UNAVAILABLE' }));
        });
    });
}

/**
 * Resolves when confined code can run on this machine; rejects with
 * `HOOK_SANDBOX_UNAVAILABLE` and the reason when it cannot.
 */
export async function assertSandbox() {
    if (sandboxMode() === 'none') return;
    if (!probe || (retryAt && Date.now() >= retryAt)) {
        retryAt = 0;
        probe = probeBubblewrap();
        probe.catch(() => { retryAt = Date.now() + PROBE_RETRY_MS; });
    }
    return probe;
}
