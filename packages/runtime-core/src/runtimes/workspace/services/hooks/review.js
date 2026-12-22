import { previewDraft } from './backfill.js';
import { VIDEO_TOOL_OPTIONS } from '../fetchers/drivers/video/index.js';
import { assertSandbox, spawnDownloadTool } from './sandbox/confinement.js';

// Check fixed executables in the actual download sandbox, without exposing
// any workspace directory, opening the submitted URL or running user code.
async function available(tool) {
    try {
        const args = tool === 'yt-dlp' ? [...VIDEO_TOOL_OPTIONS, '--version'] : [tool === 'ffmpeg' ? '-version' : '--version'];
        const child = spawnDownloadTool(tool, args);
        child.stdout.resume();
        child.stderr.resume();
        return await new Promise(resolve => {
            const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
            child.once('error', () => resolve(false));
            child.once('close', code => { clearTimeout(timer); resolve(code === 0); });
        });
    } catch { return false; }
}

async function requirements(workspace, actions) {
    const downloads = actions.filter(a => a.action === 'download' || (a.action === 'store' && a.deleteSource));
    const kinds = new Set(downloads.map(a => a.kind || 'auto'));
    const issues = [];
    if (actions.some(a => a.action === 'script')) {
        try { await assertSandbox(); }
        catch { issues.push({ message: 'Scripts cannot run securely on this workspace host. Ask an administrator to check Bubblewrap.', blocking: true }); }
    }
    const auto = kinds.has('auto');
    if (auto || kinds.has('page')) {
        const capture = workspace.getCaptureConfig?.();
        if (!capture?.enabled || !capture.tokenSet || !capture.url) issues.push({
            message: 'Web pages cannot be saved. Set up Website capture in Connected services.', blocking: kinds.has('page'),
        });
    }
    const tools = [];
    if (auto || kinds.has('video')) tools.push('yt-dlp', 'ffmpeg');
    if (kinds.has('website')) tools.push('wget');
    const checks = await Promise.all(tools.map(available));
    tools.forEach((tool, i) => {
        if (checks[i]) return;
        const website = tool === 'wget';
        issues.push({
            message: (website ? 'Website mirroring' : 'Video downloading') + ' is unavailable. Ask an administrator to check ' + tool + ' and Bubblewrap on the workspace host.',
            blocking: website || kinds.has('video'),
        });
    });
    return issues;
}

export async function reviewDraft(workspace, { rule, limit, offset }) {
    const issues = await requirements(workspace, rule.then);
    if (rule.when.eventPathExact !== undefined) return { issues, futureOnly: true, results: [], processed: 0, nextOffset: null };
    const { results, processed, total, nextOffset, event } = await previewDraft(workspace, rule, { limit, offset });
    return { issues, results, processed, total, nextOffset, event };
}
