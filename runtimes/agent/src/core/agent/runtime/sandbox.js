import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentPaths } from '../config/paths.js';
import { mountWorkerFiles, server } from './worker-files.js';

const worker = fileURLToPath(new URL('./sandbox-worker.js', import.meta.url));

// Pin workspace-controlled sources before validating them so replacing a
// path with a symlink during startup cannot change what gets mounted.
function mountSource(args, stdio, source, destination, directory, writable = false) {
    const fd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const index = stdio.push(fd) - 1;
    const stat = fs.fstatSync(fd);
    if (fs.readlinkSync('/proc/self/fd/' + fd) !== source ||
        (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
        throw new Error(`Unsafe agent sandbox source: ${source}`);
    }
    args.push(writable ? '--bind-fd' : '--ro-bind-fd', String(index), destination);
}

// A worker can request a command, never the mounts, environment or cwd.
export const shellOperations = {
    exec(command, _cwd, { signal, timeout, onData }) {
        return new Promise((resolve, reject) => {
            if (!process.connected || !process.send) throw new Error('Shell sandbox unavailable');
            signal?.throwIfAborted();
            const id = randomUUID();
            const finish = (error, exitCode) => {
                process.off('message', receive);
                process.off('disconnect', disconnected);
                signal?.removeEventListener('abort', abort);
                clearTimeout(timer);
                if (error) reject(new Error(error));
                else resolve({ exitCode });
            };
            const receive = message => {
                if (message?.shell !== id) return;
                if (message.data) onData(Buffer.from(message.data, 'base64'));
                else finish(message.error, message.exitCode);
            };
            const disconnected = () => finish('Shell supervisor disconnected');
            const cancel = error => {
                if (process.connected) process.send({ cancelShell: id }, () => {});
                finish(error);
            };
            const abort = () => cancel('aborted');
            const timer = timeout > 0 ? setTimeout(() => cancel('timeout:' + timeout), timeout * 1000) : null;
            process.on('message', receive);
            process.once('disconnect', disconnected);
            signal?.addEventListener('abort', abort, { once: true });
            process.send({ shell: id, command }, error => { if (error) finish(error.message); });
        });
    },
};

function serveShells(workerProcess, rootPath) {
    const running = new Map();
    workerProcess.once('disconnect', () => {
        for (const child of running.values()) child.kill('SIGKILL');
    });
    workerProcess.on('message', message => {
        if (message?.cancelShell) return running.get(message.cancelShell)?.kill('SIGKILL');
        const { shell, command } = message || {};
        if (typeof shell !== 'string' || typeof command !== 'string' || running.has(shell)) return;
        const send = payload => {
            if (workerProcess.connected) workerProcess.send({ shell, ...payload }, () => {});
        };
        try {
            const child = spawnSandbox(rootPath, { command });
            running.set(shell, child);
            const output = chunk => send({ data: chunk.toString('base64') });
            child.stdout.on('data', output);
            child.stderr.on('data', output);
            child.once('error', error => send({ error: error.message }));
            child.once('close', exitCode => {
                running.delete(shell);
                send({ exitCode });
            });
        } catch (error) { send({ error: error.message }); }
    });
}

export function spawnAgentWorker(rootPath, sessionFile, token) {
    const child = spawnSandbox(rootPath, { sessionFile, token });
    serveShells(child, rootPath);
    return child;
}

function spawnSandbox(rootPath, { sessionFile, token, command }) {
    const workerMode = command === undefined;
    if (process.platform !== 'linux') throw new Error('Local agents require Linux with Bubblewrap');
    if (fs.realpathSync(rootPath) !== rootPath) throw new Error('Unsafe agent sandbox root');
    const { state, runtime, pi } = agentPaths(rootPath);
    const args = [
        '--unshare-all', '--die-with-parent', '--new-session',
        '--cap-drop', 'ALL', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    ];
    // Model providers and the Canvas API need the host network and DNS.
    for (const dir of ['/usr/bin', '/usr/lib', '/usr/lib64', '/usr/share/nodejs', '/usr/share/zoneinfo', '/bin', '/lib', '/lib64']) {
        if (!fs.existsSync(dir)) continue;
        if (fs.lstatSync(dir).isSymbolicLink()) args.push('--symlink', fs.readlinkSync(dir), dir);
        else args.push('--ro-bind', dir, dir);
    }
    if (workerMode) args.push('--share-net');
    for (const file of ['/etc/hosts', '/etc/resolv.conf', '/etc/nsswitch.conf', '/etc/ssl/certs/ca-certificates.crt', '/etc/ld.so.cache']) {
        if ((workerMode || file === '/etc/ld.so.cache') && fs.existsSync(file)) args.push('--ro-bind', fs.realpathSync(file), file);
    }
    if (workerMode) mountWorkerFiles(args);
    args.push('--ro-bind', process.execPath, '/node/bin/node');
    const npm = path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm');
    if (fs.existsSync(npm)) args.push('--ro-bind', npm, '/node/lib/node_modules/npm', '--symlink', '../lib/node_modules/npm/bin/npm-cli.js', '/node/bin/npm');
    const stdio = workerMode ? ['ignore', 'ignore', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'];
    const mountStart = stdio.length;
    try {
        mountSource(args, stdio, rootPath, rootPath, true, true);
        // Keep the workspace writable but mask the supervisors' state before
        // exposing individual Pi inputs and the selected session.
        for (const dir of [state, path.join(rootPath, '.workspace')]) {
            const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
            if (!stat) continue;
            if (!stat.isDirectory()) throw new Error(`Unsafe agent sandbox source: ${dir}`);
            args.push('--tmpfs', dir);
        }
        const env = { PATH: '/node/bin:/usr/bin:/bin', HOME: rootPath, npm_config_prefix: '/tmp/npm', LANG: 'C.UTF-8' };
        if (!workerMode) {
            args.push('--chdir', rootPath, '--', '/bin/bash', '--noprofile', '--norc', '-c', command);
            return spawn('/usr/bin/bwrap', args, { env, stdio });
        }
        args.push('--dir', runtime);
        if (fs.existsSync(pi)) mountSource(args, stdio, pi, '/inputs/pi', true);
        for (const name of ['models.json', 'auth.json']) {
            const source = path.join(runtime, name);
            if (fs.existsSync(source)) mountSource(args, stdio, source, '/inputs/' + name, false);
        }
        if (sessionFile) mountSource(args, stdio, sessionFile, sessionFile, false, true);
        args.push('--chdir', rootPath, '--', '/node/bin/node', path.join('/app', path.relative(server, worker)));
        return spawn('/usr/bin/bwrap', args, {
            env: { ...env, CANVAS_WORKER_TOKEN: token },
            stdio,
        });
    } finally {
        for (const fd of stdio.slice(mountStart)) fs.closeSync(fd);
    }
}
