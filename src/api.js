import { WorkBuddyError, abortError } from './errors.js';
import { withRetry } from './retry.js';
import { assertAllowedUrl } from './security.js';
import { safeToken } from './text.js';
import { parseRetryAfter, readTextLimited, sleep } from './util.js';

export const TERMINAL_STATUSES = Object.freeze(new Set(['completed', 'failed', 'archived', 'deleted']));

/** Safe error for a task that reached a terminal WorkBuddy status. */
export function taskStatusError(status, stage) {
  const clean = safeToken(status, 'unknown', 32);
  const code = clean === 'failed' ? 'TASK_FAILED'
    : clean === 'archived' ? 'TASK_ARCHIVED'
      : clean === 'deleted' ? 'TASK_DELETED'
        : 'TASK_ENDED';
  return new WorkBuddyError(
    code,
    `WorkBuddy task ended without a usable result (code: ${code}; stage: ${stage}; task status: ${clean}).`,
    { stage },
  );
}

function normalizeTask(payload, stage, { fallbackId, ambiguous = false } = {}) {
  const taskId = typeof payload?.task_id === 'string' && payload.task_id !== '' ? payload.task_id : fallbackId;
  if (typeof taskId !== 'string' || taskId === '') {
    const code = ambiguous ? 'TASK_CREATE_AMBIGUOUS' : 'API_PROTOCOL_ERROR';
    throw new WorkBuddyError(code, `WorkBuddy task response is invalid (code: ${code}; stage: ${stage}).`, {
      stage,
      retryable: !ambiguous,
    });
  }
  return {
    taskId,
    status: typeof payload?.status === 'string' && payload.status !== '' ? payload.status : 'unknown',
    name: typeof payload?.name === 'string' ? payload.name : undefined,
    link: typeof payload?.link === 'string' && payload.link !== '' ? payload.link : undefined,
    token: typeof payload?.token === 'string' && payload.token !== '' ? payload.token : undefined,
    expireAt: Number.isFinite(payload?.expire_at) ? payload.expire_at : undefined,
  };
}

/**
 * WorkBuddy OpenAPI client. Owns the user access token (with optional OAuth
 * refresh) and the separate short-lived ACP task tokens.
 */
export class WorkBuddyApi {
  constructor(config, deps = {}) {
    this.config = config;
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') throw new TypeError('WorkBuddy API requires fetch');
    this.env = deps.env ?? process.env;
    this.now = deps.now ?? (() => Date.now());
    this.sleepFn = deps.sleepFn ?? sleep;
    this.random = deps.random ?? Math.random;
    this.apiBase = assertAllowedUrl(config.apiBaseUrl, config.allowedApiHosts, {
      allowInsecureLoopback: config.allowInsecureLoopback,
      label: 'api',
    });
    this.accessToken = undefined;
    this.refreshToken = undefined;
    this.refreshPromise = undefined;
  }

  #url(path) {
    const base = this.apiBase.href.endsWith('/') ? this.apiBase.href : `${this.apiBase.href}/`;
    return new URL(path, base);
  }

  #tokenUrl() {
    return this.#url('token');
  }

  #getAccessToken() {
    if (this.accessToken) return this.accessToken;
    const raw = this.env[this.config.accessTokenEnv];
    if (typeof raw !== 'string' || raw === '') {
      throw new WorkBuddyError(
        'AUTH_MISSING',
        `WorkBuddy access token is missing (code: AUTH_MISSING; stage: auth; env: ${this.config.accessTokenEnv}).`,
        { stage: 'auth' },
      );
    }
    this.accessToken = raw;
    return raw;
  }

  #refreshConfigured() {
    return this.config.refreshTokenEnv !== '' && this.config.clientId !== '';
  }

  #refresh() {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.#doRefresh().finally(() => { this.refreshPromise = undefined; });
    return this.refreshPromise;
  }

  async #doRefresh() {
    const refreshToken = this.refreshToken ?? this.env[this.config.refreshTokenEnv];
    const secret = this.env[this.config.clientSecretEnv];
    if (typeof refreshToken !== 'string' || refreshToken === '' || typeof secret !== 'string' || secret === '') {
      throw new WorkBuddyError(
        'AUTH_REFRESH_FAILED',
        `WorkBuddy token refresh is not configured (code: AUTH_REFRESH_FAILED; stage: auth; env: ${this.config.refreshTokenEnv}).`,
        { stage: 'auth' },
      );
    }
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: this.config.clientId,
      client_secret: secret,
    }).toString();
    let res;
    try {
      res = await this.#rawFetch('POST', this.#tokenUrl(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body,
        stage: 'auth',
      });
    } catch (error) {
      throw new WorkBuddyError('AUTH_REFRESH_FAILED', 'WorkBuddy token refresh failed (code: AUTH_REFRESH_FAILED; stage: auth).', { stage: 'auth', cause: error });
    }
    if (!res.ok) {
      throw new WorkBuddyError('AUTH_REFRESH_FAILED', `WorkBuddy token refresh failed (code: AUTH_REFRESH_FAILED; stage: auth; http status: ${res.status}).`, { stage: 'auth', httpStatus: res.status });
    }
    let payload;
    try { payload = JSON.parse(res.text); } catch (error) {
      throw new WorkBuddyError('AUTH_REFRESH_FAILED', 'WorkBuddy token refresh returned invalid JSON (code: AUTH_REFRESH_FAILED; stage: auth).', { stage: 'auth', cause: error });
    }
    if (typeof payload?.access_token !== 'string' || payload.access_token === '') {
      throw new WorkBuddyError('AUTH_REFRESH_FAILED', 'WorkBuddy token refresh returned no access token (code: AUTH_REFRESH_FAILED; stage: auth).', { stage: 'auth' });
    }
    this.accessToken = payload.access_token;
    if (typeof payload.refresh_token === 'string' && payload.refresh_token !== '') this.refreshToken = payload.refresh_token;
  }

  async #rawFetch(method, url, { headers = {}, body, stage, signal } = {}) {
    const timeout = AbortSignal.timeout(this.config.requestTimeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res;
    try {
      res = await this.fetchImpl(url, { method, headers, body, redirect: 'error', signal: combined });
    } catch (error) {
      if (signal?.aborted) throw abortError();
      throw new WorkBuddyError('NETWORK_ERROR', `WorkBuddy request failed (code: NETWORK_ERROR; stage: ${stage}).`, { stage, retryable: true, cause: error });
    }
    let text;
    try {
      text = await readTextLimited(res, this.config.maxResponseBytes, stage);
    } catch (error) {
      if (signal?.aborted) throw abortError();
      if (error instanceof WorkBuddyError) {
        throw new WorkBuddyError('API_PROTOCOL_ERROR', `WorkBuddy response is invalid (code: API_PROTOCOL_ERROR; stage: ${stage}).`, { stage, httpStatus: res.status, cause: error });
      }
      throw new WorkBuddyError('NETWORK_ERROR', `WorkBuddy request failed (code: NETWORK_ERROR; stage: ${stage}).`, { stage, httpStatus: res.status, retryable: true, cause: error });
    }
    return { status: res.status, ok: res.ok, headers: res.headers, text };
  }

  #parseJson(res, stage, { retryable = false } = {}) {
    try { return JSON.parse(res.text); } catch (error) {
      throw new WorkBuddyError('API_PROTOCOL_ERROR', `WorkBuddy returned invalid JSON (code: API_PROTOCOL_ERROR; stage: ${stage}; http status: ${res.status}).`, { stage, httpStatus: res.status, retryable, cause: error });
    }
  }

  #httpError(res, stage) {
    const status = res.status;
    let code;
    let retryable = false;
    if (status === 403) code = 'AUTH_FORBIDDEN';
    else if (status === 404) code = 'NOT_FOUND';
    else if (status === 429) { code = 'RATE_LIMITED'; retryable = true; }
    else if (status >= 500) { code = 'UPSTREAM_UNAVAILABLE'; retryable = true; }
    else code = 'REQUEST_REJECTED';
    return new WorkBuddyError(
      code,
      `WorkBuddy request failed (code: ${code}; stage: ${stage}; http status: ${status}).`,
      { stage, httpStatus: status, retryable, retryAfterMs: parseRetryAfter(res.headers.get('retry-after'), this.now()) },
    );
  }

  /** Authorized OpenAPI call: refreshes the user token once on 401. */
  async #authorizedFetch({ method, path, body, signal, stage }) {
    let refreshed = false;
    for (;;) {
      const token = this.#getAccessToken();
      const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const res = await this.#rawFetch(method, this.#url(path), {
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
        stage,
      });
      if (res.status !== 401) return res;
      if (!refreshed && this.#refreshConfigured()) {
        refreshed = true;
        await this.#refresh();
        continue;
      }
      const code = refreshed ? 'AUTH_FAILED' : 'AUTH_EXPIRED';
      throw new WorkBuddyError(
        code,
        `WorkBuddy authentication failed (code: ${code}; stage: auth; http status: 401).`,
        { stage: 'auth', httpStatus: 401 },
      );
    }
  }

  #retryOptions(signal) {
    return {
      maxRetries: this.config.maxRetries,
      baseDelayMs: this.config.retryBaseDelayMs,
      maxDelayMs: this.config.retryMaxDelayMs,
      signal,
      sleepFn: this.sleepFn,
      random: this.random,
      retryIf: (error) => error instanceof WorkBuddyError && error.retryable,
    };
  }

  /**
   * Create a cloud task. The POST is never retried after an ambiguous failure
   * (5xx, timeout or network error) because the API has no idempotency key.
   */
  async createTask({ prompt, name, signal }) {
    return withRetry(async () => {
      let res;
      try {
        res = await this.#authorizedFetch({
          method: 'POST', path: 'tasks', body: name ? { prompt, name } : { prompt }, signal, stage: 'create',
        });
      } catch (error) {
        if (error instanceof WorkBuddyError && error.code === 'NETWORK_ERROR') {
          throw new WorkBuddyError(
            'TASK_CREATE_AMBIGUOUS',
            'WorkBuddy task creation may have succeeded but was not confirmed (code: TASK_CREATE_AMBIGUOUS; stage: create). It was not retried to avoid duplicate work.',
            { stage: 'create', cause: error },
          );
        }
        throw error;
      }
      if (res.status === 429) throw this.#httpError(res, 'create');
      if (res.status >= 500) {
        throw new WorkBuddyError(
          'TASK_CREATE_AMBIGUOUS',
          `WorkBuddy task creation may have succeeded but was not confirmed (code: TASK_CREATE_AMBIGUOUS; stage: create; http status: ${res.status}). It was not retried to avoid duplicate work.`,
          { stage: 'create', httpStatus: res.status },
        );
      }
      if (!res.ok) throw this.#httpError(res, 'create');
      const payload = this.#parseJson(res, 'create');
      return normalizeTask(payload, 'create', { ambiguous: true });
    }, this.#retryOptions(signal));
  }

  /** Read task status, a fresh ACP link/token pair, or both. Retried on transient faults. */
  async getTask(taskId, { signal } = {}) {
    return withRetry(async () => {
      const res = await this.#authorizedFetch({
        method: 'GET', path: `tasks/${encodeURIComponent(taskId)}`, signal, stage: 'status',
      });
      if (!res.ok) throw this.#httpError(res, 'status');
      const payload = this.#parseJson(res, 'status', { retryable: true });
      return normalizeTask(payload, 'status', { fallbackId: taskId });
    }, this.#retryOptions(signal));
  }

  #checkConnection(task) {
    assertAllowedUrl(task.link, this.config.allowedAcpHosts, {
      allowInsecureLoopback: this.config.allowInsecureLoopback,
      label: 'acp',
    });
    return task;
  }

  /** Poll after task creation until link and token are populated, or fail safely. */
  async ensureConnection(initial, { signal, deadlineMs }) {
    let current = initial;
    const deadline = this.now() + deadlineMs;
    for (;;) {
      if (current.status === 'failed' || current.status === 'archived' || current.status === 'deleted') {
        throw taskStatusError(current.status, 'connect');
      }
      if (current.link && current.token) return this.#checkConnection(current);
      if (this.now() >= deadline) {
        throw new WorkBuddyError('TASK_NOT_READY', 'WorkBuddy task connection was not ready before the startup deadline (code: TASK_NOT_READY; stage: connect).', { stage: 'connect' });
      }
      await this.sleepFn(this.config.pollIntervalMs, signal);
      const fresh = await this.getTask(current.taskId, { signal });
      current = {
        ...current,
        ...fresh,
        link: fresh.link ?? current.link,
        token: fresh.token ?? current.token,
      };
    }
  }

  /** Fetch fresh task status plus a usable ACP token; used before every ACP connect. */
  async getFreshConnection(taskId, { signal } = {}) {
    const fresh = await this.getTask(taskId, { signal });
    if (fresh.status === 'failed' || fresh.status === 'archived' || fresh.status === 'deleted') {
      throw taskStatusError(fresh.status, 'connect');
    }
    if (!fresh.link || !fresh.token) {
      throw new WorkBuddyError('TASK_NOT_READY', 'WorkBuddy task has no active ACP connection (code: TASK_NOT_READY; stage: connect).', { stage: 'connect', retryable: true });
    }
    return this.#checkConnection(fresh);
  }

  #artifactsUrl(link, taskId) {
    const base = new URL(link);
    if (base.pathname.endsWith('/acp')) base.pathname = base.pathname.slice(0, -4) || '/';
    base.search = '';
    base.hash = '';
    if (!base.pathname.endsWith('/')) base.pathname += '/';
    const url = new URL('api/session/artifacts', base);
    url.searchParams.set('sessionId', taskId);
    url.searchParams.set('type', 'overview');
    assertAllowedUrl(url.href, this.config.allowedAcpHosts, {
      allowInsecureLoopback: this.config.allowInsecureLoopback,
      label: 'acp',
    });
    return url;
  }

  /**
   * Fetch the latest overview artifact (task summary). Returns undefined when
   * WorkBuddy has no overview for the session. Throws ACP_AUTH_EXPIRED on 401
   * so the caller can refresh the ACP token through getFreshConnection().
   */
  async getOverview({ link, token, taskId, signal }) {
    const url = this.#artifactsUrl(link, taskId);
    return withRetry(async () => {
      const res = await this.#rawFetch('GET', url, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal,
        stage: 'artifacts',
      });
      if (res.status === 401) {
        throw new WorkBuddyError('ACP_AUTH_EXPIRED', 'WorkBuddy task token expired (code: ACP_AUTH_EXPIRED; stage: artifacts; http status: 401).', { stage: 'artifacts', httpStatus: 401, safeToRetry: true });
      }
      if (res.status === 404) return undefined;
      if (!res.ok) throw this.#httpError(res, 'artifacts');
      const payload = this.#parseJson(res, 'artifacts', { retryable: true });
      const entries = Array.isArray(payload?.data?.artifacts) ? payload.data.artifacts : [];
      let best;
      entries.forEach((entry, index) => {
        const artifact = entry?.artifact;
        if (!artifact || artifact.type !== 'overview' || typeof artifact.text !== 'string' || entry.event === 'deleted') return;
        const updated = Number.isFinite(artifact.updatedAt) ? artifact.updatedAt : index;
        if (!best || updated >= best.updated) best = { updated, text: artifact.text };
      });
      return best?.text;
    }, this.#retryOptions(signal));
  }
}
