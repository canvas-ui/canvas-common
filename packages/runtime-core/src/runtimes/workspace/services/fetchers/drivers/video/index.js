'use strict';

import fs from 'fs';
import BaseFetcher from '../../BaseFetcher.js';
import { hostOf, hostMatches, listFiles, runTool } from '../../lib.js';

/**
 * video — yt-dlp, best video+audio merged. The rule's `format` overrides the
 * format selection. Matches the usual video hosts by hostname.
 */

const VIDEO_HOSTS = ['youtube.com', 'youtu.be', 'vimeo.com', 'tiktok.com', 'twitch.tv', 'dailymotion.com', 'rumble.com', 'odysee.com'];
export const VIDEO_TOOL_OPTIONS = ['--ignore-config', '--js-runtimes', 'node', '--no-remote-components'];

function isVideoUrl(url) {
    const host = hostOf(url);
    return VIDEO_HOSTS.some((h) => hostMatches(host, h));
}

// Identify a single video across share, watch and embed URLs. Playlists
// and channels have no single-video identity.
export function youtubeVideoId(url) {
    const host = hostOf(url);
    if (!hostMatches(host, 'youtu.be') && !hostMatches(host, 'youtube.com')) return null;
    const { pathname, searchParams } = new URL(url);
    const [, route, value] = pathname.split('/');
    const id = hostMatches(host, 'youtu.be') ? route
        : route === 'watch' ? searchParams.get('v')
            : ['shorts', 'embed', 'live', 'v'].includes(route) ? value : null;
    return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
}

class VideoFetcher extends BaseFetcher {
    static kind = 'video';
    static layout = 'file';

    static matches(url) { return isVideoUrl(url); }

    static resolveUrl(url) {
        const id = youtubeVideoId(url);
        return id ? 'https://www.youtube.com/watch?v=' + id : url;
    }

    static async fetch(url, { workDir, timeoutMs, logger, action }) {
        const format = action?.format;
        const args = [
            ...VIDEO_TOOL_OPTIONS, '--no-playlist', '--no-progress', '--restrict-filenames', '--no-part', '--no-mtime',
            '-o', '%(title).120B [%(id)s].%(ext)s',
            ...(format ? ['-f', String(format)] : []),
            url,
        ];
        await runTool('yt-dlp', args, { cwd: workDir, timeoutMs, logger, label: 'yt-dlp' });
        const files = listFiles(workDir).filter((f) => !/\.(part|ytdl)$/i.test(f));
        if (!files.length) { throw new Error('yt-dlp produced no file'); }
        // The merged output is the largest file (fragments, if any, are smaller).
        return files.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0];
    }
}

export default VideoFetcher;
