'use strict';

/**
 * Messages between the workspace process and the hook runner: one JSON value
 * per line over a duplex stream.
 *
 * @param {import('node:stream').Duplex} stream
 * @param {(message: Object) => void} onMessage
 * @param {Object} [options]
 * @param {number} [options.maxLine] - longest accepted line in characters
 * @param {(err: Error) => void} [options.onError] - a line that is too long or is not JSON
 * @returns {(message: Object) => void} send
 */
export function jsonLines(stream, onMessage, { maxLine = Infinity, onError = () => {} } = {}) {
    let pending = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
        // Only the new part can end the line that is pending.
        if (!chunk.includes('\n')) {
            pending += chunk;
            if (pending.length > maxLine) onError(new Error(`a message longer than ${maxLine} characters`));
            return;
        }
        const text = pending + chunk;
        let start = 0;
        for (let end = text.indexOf('\n', pending.length); end >= 0; end = text.indexOf('\n', start)) {
            const line = text.slice(start, end);
            start = end + 1;
            if (!line) continue;
            let message;
            try { message = JSON.parse(line); } catch { pending = ''; return onError(new Error('a message that is not JSON')); }
            onMessage(message);
        }
        pending = text.slice(start);
    });
    return (message) => { if (stream.writable) stream.write(`${JSON.stringify(message)}\n`); };
}
