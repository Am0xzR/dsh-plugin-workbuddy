import { byteLength } from './text.js';

export class SseFrameTooLargeError extends Error {
  constructor(limit) {
    super(`SSE frame exceeds ${limit} bytes`);
    this.name = 'SseFrameTooLargeError';
  }
}

/**
 * Incremental Server-Sent Events parser. Only `data:` fields are surfaced;
 * comments, `event:`, `id:` and `retry:` are consumed. Input may be split at
 * any code-unit boundary.
 */
export function createSseParser({ onData, maxFrameBytes = 4 * 1024 * 1024 }) {
  let buffer = '';
  let dataLines = [];
  let frameBytes = 0;

  function dispatch() {
    if (dataLines.length > 0) {
      const data = dataLines.join('\n');
      dataLines = [];
      frameBytes = 0;
      onData(data);
    } else {
      frameBytes = 0;
    }
  }

  function processLine(line) {
    if (line === '') {
      dispatch();
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field !== 'data') return;
    dataLines.push(value);
    frameBytes += byteLength(value) + 1;
    if (frameBytes > maxFrameBytes) throw new SseFrameTooLargeError(maxFrameBytes);
  }

  return {
    push(chunk) {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        processLine(line);
      }
      if (buffer.length > maxFrameBytes || (buffer.length > 1024 && byteLength(buffer) + frameBytes > maxFrameBytes)) {
        throw new SseFrameTooLargeError(maxFrameBytes);
      }
    },
    /** Signal EOF. Incomplete events are discarded per the SSE specification. */
    end() {
      buffer = '';
      dataLines = [];
      frameBytes = 0;
    },
  };
}
