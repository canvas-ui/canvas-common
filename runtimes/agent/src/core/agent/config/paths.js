import path from 'node:path';

// The agent root is a home-layout workspace. Only the supervisor owns
// .agent and .workspace. Pi also discovers project resources in <root>/.pi.
export function agentPaths(root) {
    const state = path.join(root, '.agent');
    const runtime = path.join(state, 'runtime');
    return {
        state,
        config: path.join(state, 'config', 'agent.json'),
        pi: path.join(state, 'pi'),
        runtime,
        sessions: path.join(runtime, 'sessions'),
    };
}
