import fs from 'node:fs';
import path from 'node:path';

const real = (value) => { try { return fs.realpathSync(value); } catch { return path.resolve(value); } };

/**
 * Why a folder or content-store backend may not have `root` on this machine,
 * or null when it may.
 *
 * `CANVAS_LOCAL_FOLDER_ROOTS` unset: any folder the process can read, which
 * suits a workspace run by its own user on its own computer. Set: only the
 * workspace's own folder and the listed folders (separated like PATH) and what
 * lies below them; `*` lists everything. Set and empty: only the workspace's
 * own folder. The hub starts every workspace it hosts with it set (empty
 * unless the operator sets it), since such a workspace reads as the hub's
 * account and a member with write access chooses the root.
 */
export function localRootRefusal(root, workspaceRoot, env = process.env) {
    const setting = env.CANVAS_LOCAL_FOLDER_ROOTS;
    if (setting == null || setting.trim() === '*') return null;
    const target = real(root);
    const inside = base => target === base || target.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
    if (inside(real(workspaceRoot))) return null;
    const allowed = setting.split(path.delimiter).map(entry => entry.trim()).filter(entry => entry && path.isAbsolute(entry)).map(real);
    if (allowed.some(inside)) return null;
    return `This server does not allow a storage backend at ${root}: `
        + `${allowed.length ? `folders must be inside ${allowed.join(' or ')}` : 'only folders inside the workspace are allowed'}. `
        + 'The server operator sets CANVAS_LOCAL_FOLDER_ROOTS; a folder on another computer is added as a share (canvas workspace <name> share add)';
}

export function assertLocalRoot(root, workspaceRoot) {
    const refusal = localRootRefusal(root, workspaceRoot);
    if (refusal) throw Object.assign(new Error(refusal), { statusCode: 403, code: 'LOCAL_ROOT_NOT_ALLOWED' });
}
