import { WorkBuddyError, abortError, asWorkBuddyError } from './errors.js';
import { assertAllowedUrl } from './security.js';
import { createSseParser } from './sse.js';
import { parseRetryAfter, readTextLimited } from './util.js';

/** Test whether an HTTP status definitively rejected a request (so a resend cannot duplicate work). */
function safeHttpRejection(status) {
  return status === 401 || status === 429 || (status >= 400 && status < 500 && status !== 408);
}

function acpHttpError(status, headers, stage, safeToRetry) {
  let code;
  let retryable = false;
  if (status === 401) code = 'ACP_AUTH_EXPIRED';
  else if (status === 403) code = 'ACP_AUTH_FORBIDDEN';
  else if (status === 429) { code = 'ACP_RATE_LIMITED'; retryable = true; }
  else if (status === 408) { code = 'ACP_REQUEST_TIMEOUT'; retryable = true; }
  else if (status >= 500) { code = 'ACP_UPSTREAM_UNAVAILABLE'; retryable = true; }
  else code = 'ACP_REQUEST_REJECTED';
  return new WorkBuddyError(
    code,
    `WorkBuddy ACP request failed (code: ${code}; stage: ${stage}; http status: ${status}).`,
    {
      stage,
      httpStatus: status,
      retryable,
      retryAfterMs: parseRetryAfter(headers?.get?.('retry-after')),
      safeToRetry: safeToRetry ?? safeHttpRejection(status),
    },
  );
}

/**
 * Minimal WorkBuddy ACP client: one SSE receive channel and JSON-RPC POST
 * requests associated by Acp-Connection-Id. Implements only the flow required
 * for delegated tasks; all other server requests are answered with -32601.
 */
export class AcpConnection {
  #closed = false;
  #closedError = null;
  #abort = new AbortController();
  #resolveClosed;
  #pending = new Map();
  #nextId = 1;
  #connectionId = '';

  constructor({
    link, token, allowedAcpHosts, allowInsecureLoopback = false,
    fetchImpl = globalThis.fetch, requestTimeoutMs = 30000,
    maxFrameBytes = 4 * 1024 * 1024, onNotification, onPermission,
  }) {
    if (typeof fetchImpl !== 'function') throw new TypeError('WorkBuddy ACP requires fetch');
    this.url = assertAllowedUrl(link, allowedAcpHosts, { allowInsecureLoopback, label: 'acp' });
    if (typeof token !== 'string' || token.length === 0) {
      throw new WorkBuddyError('ACP_AUTH_MISSING', 'WorkBuddy ACP token is missing (code: ACP_AUTH_MISSING; stage: acp-connect).', { stage: 'acp-connect' });
    }
    this.token = token;
    this.fetchImpl = fetchImpl;
    this.requestTimeoutMs = requestTimeoutMs;
    this.maxFrameBytes = maxFrameBytes;
    this.onNotification = onNotification ?? (() => {});
    this.onPermission = onPermission ?? (() => null);
    this.closed = new Promise((resolve) => { this.#resolveClosed = resolve; });
  }

  get connectionId() { return this.#connectionId; }
  get isClosed() { return this.#closed; }

  /** Open the SSE receive channel and capture Acp-Connection-Id. */
  async connect(signal) {
    if (this.#closed) throw this.#closedError ?? closedError('connect');
    if (signal?.aborted) throw abortError();
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.requestTimeoutMs);
    timer.unref?.();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    let response;
    try {
      response = await this.fetchImpl(this.url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'text/event-stream',
          'Cache-Control': 'no-cache',
        },
        redirect: 'error',
        signal: controller.signal,
      });
    } catch (error) {
      if (signal?.aborted) throw abortError();
      if (timedOut) {
        throw new WorkBuddyError('ACP_CONNECT_TIMEOUT', 'WorkBuddy ACP connection timed out (code: ACP_CONNECT_TIMEOUT; stage: acp-connect).', { stage: 'acp-connect', retryable: true, cause: error });
      }
      throw new WorkBuddyError('ACP_CONNECT_FAILED', 'WorkBuddy ACP connection failed (code: ACP_CONNECT_FAILED; stage: acp-connect).', { stage: 'acp-connect', retryable: true, cause: error });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    if (!response.ok) {
      try { await response.body?.cancel(); } catch { /* already gone */ }
      throw acpHttpError(response.status, response.headers, 'acp-connect');
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('text/event-stream')) {
      try { await response.body?.cancel(); } catch { /* already gone */ }
      throw new WorkBuddyError('ACP_PROTOCOL_ERROR', 'WorkBuddy ACP did not return an SSE stream (code: ACP_PROTOCOL_ERROR; stage: acp-connect).', { stage: 'acp-connect', retryable: true });
    }
    const connectionId = (response.headers.get('acp-connection-id') ?? '').trim();
    if (connectionId === '' || !response.body) {
      try { await response.body?.cancel(); } catch { /* already gone */ }
      throw new WorkBuddyError('ACP_PROTOCOL_ERROR', 'WorkBuddy ACP stream has no connection id (code: ACP_PROTOCOL_ERROR; stage: acp-connect).', { stage: 'acp-connect', retryable: true });
    }
    this.#connectionId = connectionId;
    void this.#readLoop(response.body);
    return this;
  }

  async #readLoop(body) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let parser;
    try {
      parser = createSseParser({
        maxFrameBytes: this.maxFrameBytes,
        onData: (data) => this.#onFrame(data),
      });
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (this.#closed) return;
        parser.push(decoder.decode(value, { stream: true }));
      }
      if (this.#closed) return;
      parser.push(decoder.decode());
      parser.end();
      this.#fail(new WorkBuddyError('ACP_CONNECTION_CLOSED', 'WorkBuddy ACP stream closed early (code: ACP_CONNECTION_CLOSED; stage: acp-stream).', { stage: 'acp-stream', retryable: true }));
    } catch (error) {
      if (this.#closed) return;
      if (error?.name === 'SseFrameTooLargeError') {
        this.#fail(new WorkBuddyError('ACP_PROTOCOL_ERROR', 'WorkBuddy ACP event exceeds the size limit (code: ACP_PROTOCOL_ERROR; stage: acp-stream).', { stage: 'acp-stream', cause: error }));
      } else if (error instanceof WorkBuddyError) {
        this.#fail(error);
      } else {
        this.#fail(new WorkBuddyError('ACP_STREAM_FAILED', 'WorkBuddy ACP stream failed (code: ACP_STREAM_FAILED; stage: acp-stream).', { stage: 'acp-stream', retryable: true, cause: error }));
      }
    } finally {
      try { reader.releaseLock(); } catch { /* already released */ }
    }
  }

  #onFrame(data) {
    let message;
    try { message = JSON.parse(data); } catch (error) {
      this.#fail(new WorkBuddyError('ACP_PROTOCOL_ERROR', 'WorkBuddy ACP sent invalid JSON (code: ACP_PROTOCOL_ERROR; stage: acp-stream).', { stage: 'acp-stream', cause: error }));
      return;
    }
    if (Array.isArray(message)) {
      for (const item of message) this.#dispatch(item);
    } else {
      this.#dispatch(message);
    }
  }

  #dispatch(message) {
    if (this.#closed) return;
    if (!message || typeof message !== 'object') {
      this.#fail(new WorkBuddyError('ACP_PROTOCOL_ERROR', 'WorkBuddy ACP sent an invalid message (code: ACP_PROTOCOL_ERROR; stage: acp-stream).', { stage: 'acp-stream' }));
      return;
    }
    if (typeof message.method === 'string') {
      if ('id' in message) {
        void this.#answerServerRequest(message);
      } else {
        try {
          this.onNotification(message.method, message.params ?? {});
        } catch (error) {
          this.#fail(new WorkBuddyError('ACP_PROTOCOL_ERROR', 'WorkBuddy ACP notification handler failed (code: ACP_PROTOCOL_ERROR; stage: acp-stream).', { stage: 'acp-stream', cause: error }));
        }
      }
      return;
    }
    if (!('id' in message) || (!('result' in message) && !('error' in message))) {
      this.#fail(new WorkBuddyError('ACP_PROTOCOL_ERROR', 'WorkBuddy ACP sent an invalid JSON-RPC message (code: ACP_PROTOCOL_ERROR; stage: acp-stream).', { stage: 'acp-stream' }));
      return;
    }
    const entry = this.#pending.get(String(message.id));
    if (!entry) return;
    this.#pending.delete(String(message.id));
    if ('error' in message) {
      const rpcCode = Number.isInteger(message.error?.code) ? message.error.code : 'unknown';
      const error = new WorkBuddyError('ACP_RPC_ERROR', `WorkBuddy ACP request failed (code: ACP_RPC_ERROR; stage: acp-rpc; rpc code: ${rpcCode}).`, { stage: 'acp-rpc' });
      for (const waiter of entry.waiters) waiter.reject(error);
    } else {
      for (const waiter of entry.waiters) waiter.resolve(message.result);
    }
  }

  async #answerServerRequest(message) {
    let reply;
    if (message.method === 'session/request_permission') {
      let decision = null;
      try { decision = this.onPermission(message.params ?? {}); } catch { decision = null; }
      reply = decision === null || decision === undefined
        ? { jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Permission policy failed' } }
        : { jsonrpc: '2.0', id: message.id, result: decision };
    } else {
      reply = { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } };
    }
    try {
      await this.#post(reply, { stage: 'acp-server-response', wantBody: false });
    } catch (error) {
      this.#fail(asWorkBuddyError(error, { stage: 'acp-server-response', code: 'ACP_SERVER_RESPONSE_FAILED' }));
    }
  }

  async #post(message, { signal, stage = 'acp-request', timeoutMs = this.requestTimeoutMs, wantBody = true } = {}) {
    if (this.#closed) throw this.#closedError ?? closedError(stage);
    const timeout = AbortSignal.timeout(timeoutMs);
    const signals = [timeout, this.#abort.signal];
    if (signal) signals.push(signal);
    let response;
    try {
      response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'Acp-Connection-Id': this.#connectionId,
        },
        body: JSON.stringify(message),
        redirect: 'error',
        signal: AbortSignal.any(signals),
      });
    } catch (error) {
      if (signal?.aborted) throw abortError();
      if (this.#closed) throw this.#closedError ?? closedError(stage);
      throw new WorkBuddyError('ACP_TRANSPORT_FAILED', `WorkBuddy ACP transport failed (code: ACP_TRANSPORT_FAILED; stage: ${stage}${timeout.aborted ? '; timeout' : ''}).`, { stage, retryable: true, safeToRetry: false, cause: error });
    }
    if (!response.ok) {
      try { await response.body?.cancel(); } catch { /* already gone */ }
      throw acpHttpError(response.status, response.headers, stage);
    }
    if (!wantBody) {
      try { await response.body?.cancel(); } catch { /* already gone */ }
      return { status: response.status, text: '', contentType: '' };
    }
    let text;
    try {
      text = await readTextLimited(response, this.maxFrameBytes, stage);
    } catch (error) {
      if (this.#closed) throw this.#closedError ?? closedError(stage);
      if (error?.code === 'RESPONSE_TOO_LARGE' || error instanceof WorkBuddyError) {
        throw new WorkBuddyError('ACP_PROTOCOL_ERROR', `WorkBuddy ACP response is too large (code: ACP_PROTOCOL_ERROR; stage: ${stage}).`, { stage, httpStatus: response.status, cause: error });
      }
      throw new WorkBuddyError('ACP_TRANSPORT_FAILED', `WorkBuddy ACP transport failed (code: ACP_TRANSPORT_FAILED; stage: ${stage}).`, { stage, retryable: true, safeToRetry: false, cause: error });
    }
    return { status: response.status, text, contentType: (response.headers.get('content-type') ?? '').toLowerCase() };
  }

  #settleFromPostBody(result) {
    if (result.contentType.includes('json') && result.text.trim() !== '') {
      let body;
      try { body = JSON.parse(result.text); } catch { return; }
      const messages = Array.isArray(body) ? body : [body];
      for (const message of messages) {
        if (!message || message.jsonrpc !== '2.0') continue;
        const isResponse = 'id' in message && ('result' in message || 'error' in message) && !('method' in message);
        // Ignore acknowledgements for another id; accept responses to any id on this connection.
        if (isResponse || typeof message.method === 'string') this.#dispatch(message);
      }
    }
  }

  /**
   * Send one JSON-RPC request. `sent` resolves when the POST was accepted;
   * `response` settles from either the POST body or a later SSE frame.
   */
  beginRequest(method, params, { signal } = {}) {
    if (this.#closed) throw this.#closedError ?? closedError('acp-request');
    const id = this.#nextId++;
    const key = String(id);
    let resolve;
    let reject;
    const response = new Promise((res, rej) => { resolve = res; reject = rej; });
    response.catch(() => {});
    this.#pending.set(key, { waiters: [{ resolve, reject }] });
    const sent = this.#post({ jsonrpc: '2.0', id, method, params }, { signal }).then((result) => {
      this.#settleFromPostBody(result);
      return { status: result.status };
    }, (error) => {
      const entry = this.#pending.get(key);
      if (entry) {
        this.#pending.delete(key);
        for (const waiter of entry.waiters) waiter.reject(error);
      }
      throw error;
    });
    sent.catch(() => {});
    return { id, sent, response };
  }

  async request(method, params, { signal } = {}) {
    const req = this.beginRequest(method, params, { signal });
    await req.sent;
    return req.response;
  }

  /** Register an additional waiter for a response id, used after reconnect for an in-flight prompt. */
  waitForId(id) {
    const key = String(id);
    const promise = new Promise((resolve, reject) => {
      if (this.#closed) {
        reject(this.#closedError ?? closedError('acp-wait'));
        return;
      }
      const entry = this.#pending.get(key);
      if (entry) entry.waiters.push({ resolve, reject });
      else this.#pending.set(key, { waiters: [{ resolve, reject }] });
    });
    promise.catch(() => {});
    return promise;
  }

  async notify(method, params, { timeoutMs = this.requestTimeoutMs } = {}) {
    await this.#post({ jsonrpc: '2.0', method, params }, { stage: 'acp-notify', timeoutMs, wantBody: false });
  }

  #fail(error) {
    if (this.#closed) return;
    this.#closed = true;
    this.#closedError = error;
    this.#abort.abort();
    for (const entry of this.#pending.values()) {
      for (const waiter of entry.waiters) waiter.reject(error);
    }
    this.#pending.clear();
    this.#resolveClosed({ error });
  }

  /** Intentional close: abort the stream and release waiters. Idempotent. */
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#abort.abort();
    for (const entry of this.#pending.values()) {
      for (const waiter of entry.waiters) waiter.reject(closedError('acp-close'));
    }
    this.#pending.clear();
    this.#resolveClosed({ error: null });
  }
}

function closedError(stage) {
  return new WorkBuddyError('ACP_CONNECTION_CLOSED', `WorkBuddy ACP connection is closed (code: ACP_CONNECTION_CLOSED; stage: ${stage}).`, { stage, retryable: false });
}
