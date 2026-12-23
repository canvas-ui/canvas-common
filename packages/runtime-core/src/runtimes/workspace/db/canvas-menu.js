import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export function* canvasNodes(node, location = '/') {
    if (node.type === 'canvas') yield { node, path: location };
    for (const child of node.children || []) {
        yield* canvasNodes(child, location === '/' ? `/${child.name}` : `${location}/${child.name}`);
    }
}

const menuFile = root => path.join(root, '.workspace', 'canvas-menu.json');

// Only presentation data survives stop. Paths, queries and widgets require a live workspace.
export async function saveCanvasMenu(workspace) {
    const rows = [];
    const backends = workspace.getBackendsTree()?.id;
    for (const entry of await workspace.listTrees()) {
        if (entry.id === backends) continue;
        const seen = new Set();
        for (const { node } of canvasNodes(workspace.getTree(entry.id).buildJsonTree())) {
            if (seen.has(node.id)) continue;
            seen.add(node.id);
            rows.push({ id: node.id, name: node.name, label: node.label || node.name, color: node.color ?? null });
        }
    }
    const file = menuFile(workspace.rootPath);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
        await writeFile(temp, JSON.stringify({ workspaceId: workspace.id, rows }), { mode: 0o600, flag: 'wx' });
        await rename(temp, file);
    } catch (error) {
        await rm(temp, { force: true });
        throw error;
    }
}

export async function readCanvasMenu(root, workspaceId) {
    try {
        const menu = JSON.parse(await readFile(menuFile(root), 'utf8'));
        if (menu.workspaceId !== workspaceId || !Array.isArray(menu.rows)) return [];
        return menu.rows.map(({ id, name, label, color }) => ({ id, name, label, color }));
    } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
    }
}
