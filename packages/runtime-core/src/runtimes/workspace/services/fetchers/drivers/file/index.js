'use strict';

import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import { Readable } from 'stream';
import BaseFetcher from '../../BaseFetcher.js';
import { filenameFromResponse, USER_AGENT } from '../../lib.js';
import { publicFetch } from '../../../../../../utils/ssrf-guard.js';

/**
 * file — the URL's bytes as-is. Direct links to images, videos, PDFs, archives,
 * and anything a HEAD probe reports as something other than an HTML page;
 * arXiv abs/ pages are rewritten to the paper PDF. `kind: image` and
 * `kind: arxiv` in a rule both land here.
 */

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|avif|bmp|heic|tiff?)(?:[?#].*)?$/i;
const FILE_EXT_RE = /\.(pdf|zip|mp4|mkv|webm|mov|mp3|m4a|flac|wav|ogg)(?:[?#].*)?$/i;
const PAGE_MIME_TYPES = ['text/html', 'application/xhtml+xml'];

export function arxivPdfUrl(url) {
    const match = String(url || '').match(/arxiv\.org\/(?:abs|pdf)\/([\w.-]+?)(?:\.pdf)?(?:[?#].*)?$/i);
    return match ? `https://arxiv.org/pdf/${match[1]}.pdf` : null;
}

class FileFetcher extends BaseFetcher {
    static kind = 'file';
    static aliases = ['image', 'arxiv'];
    static layout = 'file';

    static matches(url) {
        return Boolean(arxivPdfUrl(url)) || IMAGE_EXT_RE.test(url) || FILE_EXT_RE.test(url);
    }

    static matchesContentType(contentType) {
        return Boolean(contentType) && !PAGE_MIME_TYPES.includes(contentType);
    }

    static resolveUrl(url) {
        return arxivPdfUrl(url) || url;
    }

    static async fetch(url, { workDir, fallbackBase, maxBytes, signal }) {
        const res = await publicFetch(url, { signal, headers: { 'user-agent': USER_AGENT } }, { allowHttp: true });
        if (!res.ok || !res.body) {
            await res.body?.cancel().catch(() => {});
            throw new Error(`HTTP ${res.status} for ${url}`);
        }
        const filename = filenameFromResponse(res, res.url || url, fallbackBase);
        const target = path.join(workDir, filename);
        let size = 0;
        const cap = async function* (source) {
            for await (const chunk of source) {
                size += chunk.length;
                if (size > maxBytes) { throw new Error(`download exceeds ${maxBytes} bytes`); }
                yield chunk;
            }
        };
        await pipeline(Readable.fromWeb(res.body), cap, fs.createWriteStream(target));
        return target;
    }
}

export default FileFetcher;
