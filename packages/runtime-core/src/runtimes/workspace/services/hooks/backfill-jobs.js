import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../../../../utils/log.js';
import { BACKFILL_JOB_LIMIT, BackfillRequestError, requireBackfillRule, ruleRevision, runBackfillBatch } from './backfill.js';

const logger = createLogger('hooks:backfill-jobs');

const KEEP_FINISHED = 20;
const PROGRESS_EVERY_MS = 1000;
const SAME_FAILURE_LIMIT = 25;
const JOBS_FILE = 'backfill-jobs.json';

// Whole-rule backfills running inside the workspace. A job is saved after each
// batch, so a workspace stop leaves it `running` and the next start continues
// it from the last finished batch, repeating the documents of the batch that
// was cut off.
//
// Subscribers of the workspace channel see job.started, job.progress and
// job.finished, each carrying the job. `source: 'hook'` keeps them out of
// hook dispatch.
export default class BackfillJobs {
    #workspace;
    #track;
    #jobs = new Map(); // id -> job, oldest first
    #active = new Set();
    #cancelling = new Set();
    #stopping = false;

    // `track(promise)` lets the owner wait for runs when it shuts down.
    constructor(workspace, track = () => {}) {
        this.#workspace = workspace;
        this.#track = track;
    }

    start({ ruleIds, limit = BACKFILL_JOB_LIMIT, ids, event }) {
        const rules = ruleIds.map(ruleId => requireBackfillRule(this.#workspace.hooks, ruleId));
        if (ids && (ruleIds.length !== 1 || !ids.length)) throw new BackfillRequestError(400, 'Select items for one rule at a time');
        const revision = ids && ruleRevision(rules[0]);
        const same = JSON.stringify([ruleIds, ids, event, revision]);
        const running = [...this.#jobs.values()].find((job) => job.status === 'running' && JSON.stringify([job.ruleIds, job.ids, job.event, job.revision]) === same);
        if (running) return { ...running };

        const job = {
            id: crypto.randomUUID(), kind: 'rule-backfill', ruleIds, limit, ...(ids && { ids, revision }), ...(event && { event }), status: 'running',
            ruleIndex: 0, offset: 0, processed: 0, total: null,
            checked: 0, applied: 0, skipped: 0, failed: 0, error: null,
            startedAt: new Date().toISOString(), finishedAt: null,
        };
        this.#jobs.set(job.id, job);
        this.#save();
        this.#begin(job);
        return { ...job };
    }

    get(id) {
        const job = this.#jobs.get(id);
        return job ? { ...job } : null;
    }

    list() { return [...this.#jobs.values()].map((job) => ({ ...job })); }

    // Ends between documents; the job reports `cancelled` through job.finished.
    cancel(id) {
        const job = this.#jobs.get(id);
        if (!job) return null;
        if (job.status === 'running') this.#cancelling.add(id);
        return { ...job };
    }

    stop() { this.#stopping = true; }

    // Continue what the last stop left running.
    async resume() {
        await Promise.allSettled([...this.#active]);
        this.#stopping = false;
        this.#jobs = this.#load() ?? this.#jobs;
        for (const job of this.#jobs.values()) {
            if (job.status === 'running') this.#begin(job);
        }
    }

    #begin(job) {
        const run = this.#run(job).finally(() => this.#active.delete(run));
        this.#active.add(run);
        this.#track(run);
        this.#emit('job.started', job);
    }

    async #run(job) {
        const shouldStop = () => this.#stopping || this.#cancelling.has(job.id);
        let lastEvent = Date.now();
        // A rule that fails the same way on every document is misconfigured;
        // stop instead of walking the whole workspace.
        let repeated = { error: null, count: 0 };
        const onResult = ({ status, actions = [], error }) => {
            job.checked++;
            job.processed++;
            if (status === 'error') {
                job.failed++;
                const message = actions.find((action) => action.status === 'error')?.error || error || 'unknown error';
                repeated = { error: message, count: repeated.error === message ? repeated.count + 1 : 1 };
                if (repeated.count >= SAME_FAILURE_LIMIT) throw new Error(`Stopped: ${SAME_FAILURE_LIMIT} documents in a row failed with "${message}"`);
            } else if (status !== 'skipped') {
                // A skipped run means the rule does not apply to this document:
                // it counts as neither applied nor as the end of a failure streak.
                repeated = { error: null, count: 0 };
                if (actions.some((action) => action.status === 'skipped')) job.skipped++;
                else job.applied++;
            }
            if (Date.now() - lastEvent >= PROGRESS_EVERY_MS) {
                lastEvent = Date.now();
                this.#emit('job.progress', job);
            }
        };
        try {
            for (;;) {
                const ruleId = job.ruleIds[job.ruleIndex];
                while (job.offset !== null) {
                    // Page the reviewed IDs themselves: earlier actions may change folder membership.
                    const ids = job.ids?.slice(job.offset, job.offset + job.limit);
                    const page = await runBackfillBatch(this.#workspace, {
                        ruleId, event: job.event, ids, limit: job.limit, offset: ids ? 0 : job.offset,
                    }, { onResult, shouldStop, revision: job.revision });
                    if (shouldStop()) break;
                    job.total = job.ids?.length ?? page.total ?? null;
                    job.offset = ids ? (job.offset + ids.length < job.ids.length ? job.offset + ids.length : null) : page.nextOffset;
                    this.#save();
                    lastEvent = Date.now();
                    this.#emit('job.progress', job);
                }
                if (shouldStop() || job.ruleIndex === job.ruleIds.length - 1) break;
                Object.assign(job, { ruleIndex: job.ruleIndex + 1, offset: 0, processed: 0, total: null });
                this.#save();
            }
            if (this.#cancelling.has(job.id)) this.#finish(job, 'cancelled');
            else if (!this.#stopping) this.#finish(job, 'done');
        } catch (error) {
            // A rule deleted or changed mid-run has nothing left to reconcile.
            if (error instanceof BackfillRequestError) this.#finish(job, 'cancelled');
            else this.#finish(job, 'failed', error.message);
        }
    }

    #finish(job, status, error = null) {
        this.#cancelling.delete(job.id);
        job.status = status;
        job.error = error;
        job.finishedAt = new Date().toISOString();
        const finished = [...this.#jobs.values()].filter((entry) => entry.status !== 'running');
        for (const old of finished.slice(0, -KEEP_FINISHED)) this.#jobs.delete(old.id);
        this.#save();
        this.#emit('job.finished', job);
    }

    #emit(event, job) {
        const { id, name } = this.#workspace;
        this.#workspace.emit?.(event, { workspaceId: id, workspaceName: name, source: 'hook', job: { ...job } });
    }

    get #file() {
        const dir = this.#workspace.varHooksPath;
        return dir ? path.join(dir, JOBS_FILE) : null;
    }

    #load() {
        if (!this.#file) return null;
        try {
            const jobs = JSON.parse(fs.readFileSync(this.#file, 'utf8'));
            return new Map(jobs.map((job) => [job.id, job]));
        } catch (error) {
            if (error.code !== 'ENOENT') logger.warn(`Unreadable ${JOBS_FILE}: ${error.message}`);
            return null;
        }
    }

    // A failed save costs at most a repeated batch, never the run.
    #save() {
        const file = this.#file;
        if (!file) return;
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(`${file}.tmp`, JSON.stringify(this.list()));
            fs.renameSync(`${file}.tmp`, file);
        } catch (error) {
            logger.warn(`Could not save ${JOBS_FILE}: ${error.message}`);
        }
    }
}
