'use strict';

/**
 * MS Teams channel-messages driver (Microsoft Graph) — one backend per tenant
 * (address = tenant label). `config.teams` lists team ids; their channels are
 * discovered. Messages map to data/schema/message (platform 'teams').
 *
 * Cursor per team/channel: max `lastModifiedDateTime` seen. The channel
 * messages endpoint takes only `$top` and `$expand`, and returns thread roots
 * newest first by the last activity of the whole reply chain. A sync pages
 * with `$expand=replies` until a page holds no chain newer than the cursor,
 * so a new reply to an old root is seen too. Edits bump the timestamp, come
 * back, and upsert via the identity checksum.
 *
 * Threads: a chain with new activity emits its root first, then the new
 * replies with `parentProvenanceUrl` pointing at the root (Graph's
 * `replyToId` is always the root: Teams threads are one level), so the
 * runtime asserts `replies-to`.
 *
 * Auth: app-only client-credentials grant (`tenantId`, `clientId`,
 * `clientSecret`) against graph.microsoft.com/.default — requires
 * admin-consented ChannelMessage.Read.All + Team.ReadBasic.All +
 * Channel.ReadBasic.All. Plain fetch, no Graph SDK.
 */

import BaseConnector from '../BaseConnector.js';

const GRAPH = 'https://graph.microsoft.com/v1.0';
const PAGE_SIZE = 50;

export default class TeamsConnector extends BaseConnector {
    static driver = 'teams';
    static label = 'Microsoft Teams';
    static icon = 'mdi:microsoft-teams';
    static blurb = 'Channel messages via Microsoft Graph (app-only).';
    static provenanceScheme = 'msteams';
    static supports = { prune: false, create: false, update: false, delete: false };

    static configFields = [
        { key: 'address', label: 'Tenant label', placeholder: 'acme', required: true },
        { key: 'tenantId', label: 'Tenant id', required: true },
        { key: 'clientId', label: 'Application (client) id', required: true },
        { key: 'clientSecret', label: 'Client secret', secret: true, required: true },
        { key: 'teams', label: 'Team ids (one per line)', list: true, required: true },
        { key: 'initialSyncDays', label: 'Initial history (days)', type: 'number', placeholder: '30' },
    ];

    #accessToken = null;
    #tokenExpiresAt = 0;


    async #token() {
        if (this.#accessToken && Date.now() < this.#tokenExpiresAt - 60_000) return this.#accessToken;
        const { tenantId, clientId, clientSecret } = this.config;
        if (!tenantId || !clientId || !clientSecret) {
            throw new Error('teams backend requires tenantId, clientId and clientSecret');
        }
        const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                client_id: clientId,
                client_secret: clientSecret,
                scope: 'https://graph.microsoft.com/.default',
                grant_type: 'client_credentials',
            }),
        });
        const json = await res.json().catch(() => null);
        if (!res.ok || !json?.access_token) {
            throw new Error(`teams token failed: ${json?.error_description?.split('\n')[0] || json?.error || `HTTP ${res.status}`}`);
        }
        this.#accessToken = json.access_token;
        this.#tokenExpiresAt = Date.now() + (Number(json.expires_in) || 3600) * 1000;
        return this.#accessToken;
    }

    async #get(url) {
        const token = await this.#token();
        const res = await fetch(url, { headers: { 'Authorization': `Bearer ${token}` } });
        if (!res.ok) {
            const body = await res.text().catch(() => '');
            throw new Error(`graph ${res.status}: ${body.slice(0, 200)}`);
        }
        return res.json();
    }

    async test() {
        await this.#token();
        const teams = this.#teams();
        if (teams.length) await this.#get(`${GRAPH}/teams/${encodeURIComponent(teams[0])}`);
    }

    #teams() {
        return (Array.isArray(this.config.teams) ? this.config.teams : [])
            .map((t) => String(t).trim()).filter(Boolean);
    }

    // Containers are team/channel pairs, discovered per configured team.
    async listContainers() {
        const containers = [];
        for (const teamId of this.#teams()) {
            const team = await this.#get(`${GRAPH}/teams/${encodeURIComponent(teamId)}`).catch(() => null);
            const teamName = team?.displayName || teamId;
            const page = await this.#get(`${GRAPH}/teams/${encodeURIComponent(teamId)}/channels`);
            for (const channel of page.value || []) {
                containers.push({
                    id: `${teamId}/${channel.id}`,
                    name: `${teamName}/${channel.displayName || channel.id}`,
                    teamId,
                    channelId: channel.id,
                    teamName,
                    channelName: channel.displayName || channel.id,
                });
            }
        }
        return containers;
    }

    async fetchChanges(container, cursor) {
        const { teamId, channelId } = container;
        const initialDays = Number(this.config.initialSyncDays) || 30;
        const floor = Date.parse(cursor || '') || Date.now() - initialDays * 86_400_000;

        const chains = [];
        let maxModified = cursor || null;
        let next = `${GRAPH}/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}/messages?$top=${PAGE_SIZE}&$expand=replies`;
        while (next) {
            const page = await this.#get(next);
            let fresh = 0;
            for (const root of page.value || []) {
                const replies = await this.#repliesOf(container, root);
                const changed = [root, ...replies].filter((message) => this.#modifiedAt(message) > floor);
                if (!changed.length) continue;
                fresh++;
                for (const message of changed) {
                    const modified = message.lastModifiedDateTime || message.createdDateTime;
                    if (!maxModified || Date.parse(modified) > Date.parse(maxModified)) maxModified = modified;
                }
                // Root first, then its new replies (see class comment).
                const documents = [root, ...changed.filter((message) => message !== root)]
                    .filter((message) => this.#isUserMessage(message))
                    .map((message) => this.#toDocument(container, message === root ? root : { ...message, replyToId: message.replyToId || root.id }));
                chains.push(documents);
            }
            // Chains come newest activity first: a page without news ends the sync.
            next = fresh ? page['@odata.nextLink'] || null : null;
        }

        // Oldest chain first, so a later run of an interrupted ingest repeats the tail.
        return { documents: chains.reverse().flat(), nextCursor: maxModified, done: true };
    }

    #modifiedAt(message) {
        return Date.parse(message.lastModifiedDateTime || message.createdDateTime || '') || 0;
    }

    #isUserMessage(message) {
        return (!message.messageType || message.messageType === 'message') && !message.deletedDateTime;
    }

    // The replies expanded on a root, plus the pages the expansion left out.
    async #repliesOf(container, root) {
        const replies = [...(root.replies || [])];
        let next = root['replies@odata.nextLink'] || null;
        while (next) {
            const page = await this.#get(next);
            replies.push(...(page.value || []));
            next = page['@odata.nextLink'] || null;
        }
        return replies;
    }

    #toDocument(container, message) {
        const isHtml = message.body?.contentType === 'html';
        const isReply = Boolean(message.replyToId);
        return this.document({
            schema: 'data/schema/message',
            data: {
                text: isHtml ? this.#stripHtml(message.body?.content) : (message.body?.content || ''),
                html: isHtml ? message.body?.content : undefined,
                sender: {
                    id: message.from?.user?.id,
                    displayName: message.from?.user?.displayName,
                },
                channel: { id: container.channelId, name: container.channelName, type: isReply ? 'thread' : 'channel' },
                platform: 'teams',
                timestamp: message.createdDateTime || new Date().toISOString(),
                editedAt: message.lastEditedDateTime || undefined,
                threadId: message.replyToId || undefined,
                parentMessageId: message.replyToId || undefined,
                mentions: message.mentions?.map((m) => ({
                    id: m.mentioned?.user?.id,
                    name: m.mentioned?.user?.displayName,
                })),
            },
            metadata: {
                remoteId: message.id,
                remoteUpdatedAt: message.lastModifiedDateTime,
            },
            provenanceUrl: this.provenance(container.teamId, container.channelId, message.id),
            parentProvenanceUrl: isReply ? this.provenance(container.teamId, container.channelId, message.replyToId) : null,
            links: [message.webUrl],
            containerSegment: `${container.teamName}/${container.channelName}`,
        });
    }

    // Teams bodies are HTML; the Message schema's text field wants plain text.
    #stripHtml(html) {
        return String(html || '')
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<br\s*\/?>(\n)?/gi, '\n')
            .replace(/<\/p>/gi, '\n')
            .replace(/<[^>]+>/g, '')
            .replace(/&nbsp;/g, ' ')
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&#39;/g, "'")
            .replace(/&quot;/g, '"')
            .trim();
    }
}
