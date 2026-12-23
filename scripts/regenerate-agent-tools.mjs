import fs from 'node:fs';

const source = new URL('../../canvas-server/src/runtimes/agent/', import.meta.url);
const target = new URL('../runtimes/agent/src/core/agent/', import.meta.url);
const check = process.argv.includes('--check');
let changed = false;
const tools = fs.readdirSync(new URL('tools/', source)).filter(name => name.endsWith('.js')).map(name => 'tools/' + name);
for (const [from, to] of [...tools.map(file => [file, file]), ['config/files.js', 'config/files.js'],
    ['config/paths.js', 'config/paths.js'], ['../../utils/document-names.js', '../../utils/document-names.js'],
    ...['worker', 'worker-session', 'sandbox', 'sandbox-worker'].map(name => [`runtime/${name}.js`, `runtime/${name}.js`]),
    ['Agent.js', 'Agent.js'], ['../../hub/agents/index.js', 'index.js'],
    ['../../hub/agents/runtime-env.js', 'runtime-env.js'], ['../../hub/agents/AgentTokens.js', 'lib/AgentTokens.js'],
    ['../../hub/agents/validation.js', 'validation.js'], ['config/models.js', 'config/models.js'], ['config/generation.js', 'config/generation.js'],
    ['runtime/view-context.js', 'view-context.js'], ['../../utils/private-file.js', '../../utils/private-file.js'],
    ['../../transports/routes/agents/index.js', '../../transports/routes/agents/index.js'],
    ['../../services/voice/src/index.js', '../../services/voice/src/index.js'],
    ['../../../tests/hub/local-host/model-service.js', '../../../tests/model-service.js']]) {
    let code = fs.readFileSync(new URL(from, source), 'utf8');
    // The standalone package has a flat agent directory and its own auth entry.
    if (from === 'Agent.js') code = code.replaceAll('./runtime/view-context.js', './view-context.js');
    if (from.startsWith('../../hub/agents/')) code = code
        .replaceAll('../../runtimes/agent/Agent.js', './Agent.js')
        .replaceAll('../../runtimes/agent/tools/index.js', './tools/index.js')
        .replaceAll('../../runtimes/agent/config/', './config/')
        .replaceAll('./AgentTokens.js', './lib/AgentTokens.js');
    if (from === '../../transports/routes/agents/index.js') code = code
        .replaceAll('../../../runtimes/agent/config/models.js', '../../../core/agent/config/models.js')
        .replaceAll('../../../runtimes/agent/runtime/view-context.js', '../../../core/agent/view-context.js')
        .replaceAll('../../auth/strategies.js', '../../auth/validate-user.js');
    const bytes = Buffer.from(code);
    const destination = new URL(to, target);
    if (fs.existsSync(destination) && bytes.equals(fs.readFileSync(destination))) continue;
    if (check) throw new Error(`Stale generated agent file: ${to}`);
    fs.mkdirSync(new URL('.', destination), { recursive: true });
    fs.writeFileSync(destination, bytes);
    changed = true;
}
if (changed && process.argv.includes('--bump')) {
    for (const relative of ['../package.json', '../runtimes/agent/package.json']) {
        const file = new URL(relative, import.meta.url);
        const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
        const version = manifest.version.split('.').map(Number);
        version[2]++;
        manifest.version = version.join('.');
        fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
    }
}
console.log(`Agent tools ${check ? 'verified' : 'refreshed'} from production sources`);
