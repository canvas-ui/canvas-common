import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const server = fileURLToPath(new URL('../../../../', import.meta.url));

export function mountWorkerFiles(args) {
    for (const name of ['src/core/agent', 'src/utils']) {
        args.push('--ro-bind', path.join(server, name), '/app/' + name);
    }
    // The exported AgentD package places the runtime one level below its manifest.
    const pkg = fs.existsSync(path.join(server, 'package.json')) ? server : path.dirname(server);
    args.push('--ro-bind', path.join(pkg, 'package.json'), '/app/package.json');
    const modules = path.join(pkg, 'node_modules');
    const pi = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
    const store = pi.split('/node_modules/.pnpm/')[0];
    if (store !== pi) {
        args.push('--ro-bind', path.join(store, 'node_modules/.pnpm'), '/node_modules/.pnpm');
    }
    const installed = pi.slice(0, pi.lastIndexOf('/@earendil-works/'));
    args.push('--ro-bind', fs.existsSync(modules) ? modules : installed, '/app/node_modules');
}
