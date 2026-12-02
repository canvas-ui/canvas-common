/**
 * The server's public origin: `CANVAS_PUBLIC_URL` when set (path-rewriting
 * proxies), otherwise derived from the request (`trustProxy` is on, so
 * reverse-proxy headers count).
 */
export function publicBaseUrl(request) {
    const pinned = (process.env.CANVAS_PUBLIC_URL || '').trim().replace(/\/+$/, '');
    if (pinned) return pinned;
    return `${request.protocol}://${request.hostname}`;
}
