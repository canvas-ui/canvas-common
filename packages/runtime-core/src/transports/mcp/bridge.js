import { randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Marks the REST requests the MCP bridge makes on a caller's behalf. OAuth
 * access tokens are issued for the MCP endpoint (their audience), so REST
 * accepts them only on that endpoint and on calls the bridge injects. The
 * marker is a per-process secret: it never leaves this process.
 */
const header = 'x-canvas-mcp-bridge';
const secret = Buffer.from(randomBytes(32).toString('hex'));

export const MCP_ENDPOINT = '/rest/v2/mcp';

export const bridgeHeaders = () => ({ [header]: secret.toString() });

export function viaMcp(request) {
    if ((request.url || '').split('?')[0].replace(/\/$/, '') === MCP_ENDPOINT) return true;
    const value = Buffer.from(String(request.headers[header] || ''));
    return value.length === secret.length && timingSafeEqual(value, secret);
}
