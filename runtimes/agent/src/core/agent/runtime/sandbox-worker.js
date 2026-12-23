import { cp, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { agentPaths } from '../config/paths.js';
import { startWorker } from './worker.js';

const { runtime, pi } = agentPaths(process.cwd());
if (existsSync('/inputs/pi')) await cp('/inputs/pi', pi, { recursive: true, verbatimSymlinks: true });
else await mkdir(pi);
for (const name of ['models.json', 'auth.json']) {
    const source = '/inputs/' + name;
    if (existsSync(source)) await cp(source, path.join(runtime, name));
}
startWorker({ sandbox: true });
