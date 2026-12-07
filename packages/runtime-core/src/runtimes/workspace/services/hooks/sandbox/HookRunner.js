'use strict';

import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { jsonLines } from './channel.js';
import { RUNNER, assertSandbox, confine, sandboxEnv, sandboxMode } from './confinement.js';

const IDLE_MS = 60_000;
// A line from the runner is a hook's arguments or a log entry. The limit
// keeps a script from filling the workspace process's memory.
const MAX_LINE = 64 * 1024 * 1024;
const LEVELS = ['debug', 'info', 'warn', 'error'];

const exited = (message) => Object.assign(new Error(message), { code: 'HOOK_RUNNER_EXITED' });

/**
 * The workspace process's side of the hook runner: one child process per
 * workspace that loads and runs its hook files (runner.js), started on the
 * first hook and gone after a minute without one.
 *
 * Nothing the runner sends is trusted. It can ask for the functions a run
 * names and for nothing else, and a message that is not valid ends it.
 */
export default class HookRunner {
    #workspace;
    #logger;
    #idleMs;
    #child = null;
    #starting = null;
    #requests = new Map(); // id -> { resolve, reject, child, message, retried }
    #runs = new Map(); // run id -> { functions, logger, scope }
    #nextId = 1;

    constructor({ workspace, logger, idleMs = IDLE_MS }) {
        this.#workspace = workspace;
        this.#logger = logger;
        this.#idleMs = idleMs;
    }

    /** `{ debounce, cascade }` as the hook file exports them. */
    describe(file, mtime) {
        return this.#request({ t: 'describe', path: file, mtime });
    }

    /**
     * Call a hook file's function and wait for it to return.
     * @param {string} file
     * @param {number} mtime
     * @param {Object} run
     * @param {Object} run.data - the JSON part of the hook's context
     * @param {Object<string, Function>} run.functions - what the hook may call, by name
     * @param {Object} run.logger - receives the hook's log lines
     */
    async run(file, mtime, { data, functions, logger }) {
        const run = this.#nextId++;
        // Calls from the hook arrive on the channel; `scope` runs them as part
        // of the run that made them (the handler name in the transaction log).
        this.#runs.set(run, { functions, logger, scope: AsyncLocalStorage.snapshot() });
        try {
            await this.#request({ t: 'run', run, path: file, mtime, context: { ...data, functions: Object.keys(functions) } });
        } finally {
            this.#runs.delete(run);
        }
    }

    /** End the runner and everything running in its sandbox. Open runs fail. */
    stop() {
        this.#child?.kill('SIGKILL');
    }

    async #request(message, retried = false) {
        const child = await this.#start();
        const id = this.#nextId++;
        try {
            return await new Promise((resolve, reject) => {
                this.#requests.set(id, { resolve, reject, child });
                child.send({ ...message, id });
            });
        } catch (err) {
            // The runner ended for being idle while this was on its way.
            if (err.code === 'HOOK_RUNNER_EXITED' && err.idle && !retried) return this.#request(message, true);
            throw err;
        } finally {
            this.#requests.delete(id);
        }
    }

    #start() {
        if (this.#child) return this.#child;
        return this.#starting ??= this.#spawn().finally(() => { this.#starting = null; });
    }

    async #spawn() {
        await assertSandbox();
        const workspace = this.#workspace;
        const confined = sandboxMode() !== 'none';
        const { command, args } = confine(workspace, {
            command: process.execPath,
            args: [RUNNER, String(this.#idleMs), confined ? '1' : '0'],
            cwd: workspace.homePath,
            runner: true,
        });
        const proc = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe', 'pipe'], cwd: workspace.homePath, env: sandboxEnv(workspace) });
        const child = { kill: (signal) => proc.kill(signal), send: null };
        child.send = jsonLines(proc.stdio[3], (message) => this.#receive(child, message), {
            maxLine: MAX_LINE,
            onError: (err) => {
                this.#logger.warn(`Hook runner of workspace ${workspace.id} sent ${err.message}; ending it`);
                proc.kill('SIGKILL');
            },
        });
        proc.stdio[3].on('error', () => {});
        for (const stream of [proc.stdout, proc.stderr]) {
            stream.setEncoding('utf8');
            stream.on('data', (text) => this.#logger.debug(`hook output (${workspace.id}): ${text.trimEnd()}`));
        }
        const ended = (reason, idle = false) => {
            if (this.#child === child) this.#child = null;
            for (const request of this.#requests.values()) {
                if (request.child === child) request.reject(Object.assign(exited(`The hook runner ended (${reason})`), { idle }));
            }
        };
        proc.on('error', (err) => ended(err.message));
        proc.on('exit', (code, signal) => ended(signal || `exit code ${code}`, code === 0));
        this.#child = child;
        return child;
    }

    #receive(child, message) {
        if (message?.t === 'result') {
            const request = this.#requests.get(message.id);
            if (!request || request.child !== child) return;
            if (message.error) request.reject(new Error(String(message.error.message)));
            else request.resolve(message.value);
            return;
        }
        if (message?.t === 'log') {
            const logger = this.#runs.get(message.run)?.logger || this.#logger;
            if (LEVELS.includes(message.level) && Array.isArray(message.args)) logger[message.level](...message.args);
            return;
        }
        if (message?.t === 'call') void this.#answer(child, message);
    }

    async #answer(child, { id, run: runId, name, args }) {
        try {
            const run = this.#runs.get(runId);
            if (!run) throw new Error(`${name}: the hook function has already returned; await what it calls`);
            if (!Object.hasOwn(run.functions, name)) {
                throw new Error(`"${name}" is not available to hook scripts. Available: ${Object.keys(run.functions).join(', ')}`);
            }
            if (!Array.isArray(args)) throw new Error(`${name}: arguments must be a list`);
            // JSON has no undefined: an argument left out arrives as null.
            const value = await run.scope(() => run.functions[name](...args.map(arg => (arg === null ? undefined : arg))));
            child.send({ t: 'answer', id, value });
        } catch (err) {
            child.send({ t: 'answer', id, error: { message: String(err?.message ?? err) } });
        }
    }
}
