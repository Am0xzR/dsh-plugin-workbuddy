import { AcpConnection } from './acp.js';
import { TERMINAL_STATUSES, WorkBuddyApi, taskStatusError } from './api.js';
import {
  WorkBuddyError, asWorkBuddyError, errorCode, isAbortError, safeDiagnostic,
} from './errors.js';
import { computeDelay } from './retry.js';
import { appendUtf8, safeToken } from './text.js';
import { sleep } from './util.js';

const INITIALIZE_PARAMS = Object.freeze({
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
});

/** Unattended permission policy. No prompt is ever surfaced to a human. */
export function permissionDecision(policy, params) {
  if (policy === 'allow_once' && Array.isArray(params?.options)) {
    const allow = params.options.find((option) => option?.kind === 'allow_once');
    if (allow && typeof allow.optionId === 'string') {
      return { outcome: { outcome: 'selected', optionId: allow.optionId } };
    }
  }
  return { outcome: { outcome: 'cancelled' } };
}

export function mapAcpStopReason(reason) {
  switch (reason) {
    case 'end_turn': return 'completed';
    case 'max_tokens': return 'max-tokens';
    case 'refusal': return 'refusal';
    case 'cancelled': return 'aborted';
    default: return 'error';
  }
}

function stopDiagnostic(reason) {
  const clean = safeToken(reason, 'unknown', 48);
  if (clean === 'max_tokens') return 'WorkBuddy stopped at its token limit (stop reason: max_tokens).';
  if (clean === 'refusal') return 'WorkBuddy refused the task (stop reason: refusal).';
  if (clean === 'cancelled') return 'WorkBuddy cancelled the task (stop reason: cancelled).';
  return `WorkBuddy stopped without completing (stop reason: ${clean}).`;
}

function cancelledResult(stopReason, diagnostic, text) {
  return {
    output: text === '' ? [] : [{ type: 'text', text }],
    ...(diagnostic ? { diagnostic } : {}),
    stopReason,
  };
}

/**
 * WorkBuddy Cloud Task + ACP transport. One external DSH child maps to one
 * WorkBuddy cloud task; the task prompt is sent exactly once unless the
 * gateway definitively rejected the request (401/429/4xx other than 408).
 */
export class WorkBuddyCloudTransport {
  constructor(config, deps = {}) {
    this.config = config;
    this.api = deps.api ?? new WorkBuddyApi(config, deps);
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    this.createAcp = deps.createAcp ?? ((options) => new AcpConnection(options));
    this.sleepFn = deps.sleepFn ?? sleep;
    this.random = deps.random ?? Math.random;
    this.now = deps.now ?? (() => Date.now());
  }

  /**
   * Create the remote task and return a DSH SubagentRun. Startup rejects only
   * before a handle exists; all later failures settle through `result`.
   */
  async startRun({ runId, taskName, promptText, signal, onState }) {
    const stamp = () => new Date(this.now()).toISOString();
    const emit = (taskId, state, extra = {}) => {
      try { onState?.({ runId, taskId, state, attempt: extra.attempt ?? 0, ...(extra.reason ? { reason: extra.reason } : {}), at: stamp() }); } catch { /* observers must not break runs */ }
    };
    if (signal?.aborted) {
      throw new WorkBuddyError('ABORTED', 'WorkBuddy request was aborted before task creation (code: ABORTED; stage: start).', { stage: 'start' });
    }
    emit(null, 'creating');
    let created;
    try {
      created = await this.api.createTask({ prompt: promptText, name: taskName, signal });
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw new WorkBuddyError('ABORTED', 'WorkBuddy request was aborted during task creation (code: ABORTED; stage: start).', { stage: 'start', cause: error });
      }
      const safe = asWorkBuddyError(error, { stage: 'create', code: 'TASK_CREATE_FAILED' });
      emit(null, 'failed', { reason: safe.code });
      throw safe;
    }
    let connection;
    try {
      connection = await this.api.ensureConnection(created, { signal, deadlineMs: this.config.startupTimeoutMs });
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw new WorkBuddyError('ABORTED', 'WorkBuddy request was aborted before connecting (code: ABORTED; stage: start).', { stage: 'start', cause: error });
      }
      const safe = asWorkBuddyError(error, { stage: 'connect', code: 'TASK_NOT_READY' });
      emit(created.taskId, 'failed', { reason: safe.code });
      throw safe;
    }
    return this.#createHandle({ runId, initialTask: connection, promptText, signal, emit });
  }

  #createHandle({ runId, initialTask, promptText, signal, emit }) {
    const cfg = this.config;
    const runAbort = new AbortController();
    const requestAbort = (reason) => {
      if (!runAbort.signal.aborted) runAbort.abort(reason);
    };
    const onParentAbort = () => requestAbort('cancel');
    if (signal) {
      if (signal.aborted) requestAbort('cancel');
      else signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timer = setTimeout(() => requestAbort('timeout'), cfg.taskTimeoutMs);
    timer.unref?.();
    let disposePromise;

    const result = this.#execute({ initialTask, promptText, runAbort, emit })
      .finally(() => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onParentAbort);
      });

    const dispose = () => {
      if (disposePromise) return disposePromise;
      disposePromise = (async () => {
        if (!runAbort.signal.aborted) requestAbort('dispose');
        await result.catch(() => {});
      })();
      return disposePromise;
    };

    return { id: runId, result, dispose };
  }

  async #execute({ initialTask, promptText, runAbort, emit }) {
    const cfg = this.config;
    let task = initialTask;
    let transcript = '';
    let transcriptBytes = 0;
    let truncated = false;
    let attempts = 0;
    let connection = null;
    let sessionLoaded = false;
    let promptId = null;
    let promptAccepted = false;
    let lastReason;

    const status = (state, extra = {}) => {
      try {
        emit(task?.taskId ?? null, state, { attempt: attempts, ...(lastReason ? { reason: lastReason } : {}), ...extra });
      } catch { /* observers must not break runs */ }
    };
    const append = (text) => {
      const part = appendUtf8(transcriptBytes, text, cfg.maxOutputBytes);
      if (part.text !== '') {
        transcript += part.text;
        transcriptBytes += part.appendedBytes;
      }
      if (part.truncated) truncated = true;
    };
    const resultFor = (stopReason, diagnostic) => {
      let note = diagnostic;
      if (truncated) note = note ? `${note} Output truncated.` : `WorkBuddy output was truncated to ${cfg.maxOutputBytes} bytes.`;
      return cancelledResult(stopReason, note, transcript);
    };
    const abortedFinal = () => {
      if (runAbort.signal.reason === 'timeout') {
        const error = new WorkBuddyError('TASK_TIMEOUT', 'WorkBuddy task timed out (code: TASK_TIMEOUT; stage: run).', { stage: 'run' });
        return { result: resultFor('error', safeDiagnostic(error)), state: 'timed_out', reason: 'TASK_TIMEOUT' };
      }
      return { result: resultFor('aborted', 'WorkBuddy task was cancelled.'), state: 'cancelled', reason: 'CANCELLED' };
    };
    const failureFinal = (error) => {
      const safe = asWorkBuddyError(error, { stage: 'run' });
      return { result: resultFor('error', safeDiagnostic(safe)), state: 'failed', reason: safe.code };
    };

    const onNotification = (method, params) => {
      if (method !== 'session/update') return;
      const update = params?.update ?? params;
      if (!update || typeof update !== 'object' || update.sessionUpdate !== 'agent_message_chunk') return;
      const content = update.content;
      if (content?.type === 'text' && typeof content.text === 'string') append(content.text);
    };
    const onPermission = (params) => permissionDecision(cfg.permission, params);

    const fetchOverview = async () => {
      for (let authAttempt = 0; authAttempt <= 1; authAttempt += 1) {
        try {
          return await this.api.getOverview({
            link: task.link, token: task.token, taskId: task.taskId, signal: runAbort.signal,
          });
        } catch (error) {
          if (error instanceof WorkBuddyError && error.code === 'ACP_AUTH_EXPIRED' && authAttempt === 0) {
            const fresh = await this.api.getFreshConnection(task.taskId, { signal: runAbort.signal });
            task = { ...task, ...fresh };
            continue;
          }
          throw error;
        }
      }
      return undefined;
    };

    const backoff = async (error) => {
      attempts += 1;
      lastReason = errorCode(error);
      const delay = computeDelay(attempts, cfg, this.random, error?.retryAfterMs);
      await this.sleepFn(delay, runAbort.signal);
    };

    const promptOutcome = (remote) => {
      const stop = mapAcpStopReason(remote);
      if (stop === 'completed') return null;
      const reason = stop === 'aborted' ? 'CANCELLED' : 'REMOTE_STOP';
      return {
        result: resultFor(stop, stopDiagnostic(remote)),
        state: stop === 'aborted' ? 'cancelled' : 'failed',
        reason,
      };
    };

    const lateResponse = (responsePromise, ms) => {
      if (!responsePromise || ms <= 0) return Promise.resolve({ kind: 'timeout' });
      return new Promise((resolve) => {
        let done = false;
        const finish = (outcome) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          runAbort.signal.removeEventListener('abort', onAbort);
          resolve(outcome);
        };
        const timer = setTimeout(() => finish({ kind: 'timeout' }), ms);
        timer.unref?.();
        const onAbort = () => finish({ kind: 'abort' });
        runAbort.signal.addEventListener('abort', onAbort, { once: true });
        responsePromise.then(
          (value) => finish({ kind: 'response', value }),
          (error) => finish({ kind: 'error', error }),
        );
      });
    };

    const pollTerminal = async (taskId, signal) => {
      for (;;) {
        await this.sleepFn(cfg.pollIntervalMs, signal);
        const fresh = await this.api.getTask(taskId, { signal });
        if (TERMINAL_STATUSES.has(fresh.status)) return fresh;
      }
    };

    const awaitOutcome = async (conn, responsePromise, taskId) => {
      const waitAbort = new AbortController();
      const onAbort = () => resolveAbort();
      let resolveAbort;
      const abortPromise = new Promise((resolve) => {
        resolveAbort = () => resolve({ type: 'abort' });
        if (runAbort.signal.aborted) resolveAbort();
        else runAbort.signal.addEventListener('abort', onAbort, { once: true });
      });
      const responseP = responsePromise
        ? responsePromise.then((value) => ({ type: 'response', value }), (error) => ({ type: 'response-error', error }))
        : new Promise(() => {});
      const closedP = conn.closed.then((info) => ({ type: 'closed', info }));
      const terminalP = pollTerminal(taskId, waitAbort.signal).then((fresh) => ({ type: 'terminal', task: fresh }));
      try {
        return await Promise.race([responseP, closedP, abortPromise, terminalP]);
      } finally {
        runAbort.signal.removeEventListener('abort', onAbort);
        waitAbort.abort();
      }
    };

    const runLoop = async () => {
      for (;;) {
        if (runAbort.signal.aborted) return abortedFinal();
        status(attempts === 0 ? 'connecting' : 'recovering');
        let conn = null;
        try {
          const fresh = await this.api.getFreshConnection(task.taskId, { signal: runAbort.signal });
          task = { ...task, ...fresh };
          sessionLoaded = false;
          conn = this.createAcp({
            link: task.link,
            token: task.token,
            allowedAcpHosts: cfg.allowedAcpHosts,
            allowInsecureLoopback: cfg.allowInsecureLoopback,
            fetchImpl: this.fetchImpl,
            requestTimeoutMs: cfg.requestTimeoutMs,
            maxFrameBytes: cfg.maxResponseBytes,
            onNotification,
            onPermission,
          });
          connection = conn;
          await conn.connect(runAbort.signal);
          await conn.request('initialize', INITIALIZE_PARAMS, { signal: runAbort.signal });
          await conn.request('session/load', {
            sessionId: task.taskId, cwd: cfg.remoteCwd, mcpServers: [],
          }, { signal: runAbort.signal });
          sessionLoaded = true;

          let responsePromise;
          if (promptAccepted) {
            responsePromise = promptId === null ? null : conn.waitForId(promptId);
          } else {
            status(attempts === 0 ? 'running' : 'recovering');
            const request = conn.beginRequest('session/prompt', {
              sessionId: task.taskId,
              prompt: [{ type: 'text', text: promptText }],
            });
            promptId = request.id;
            responsePromise = request.response;
            try {
              await request.sent;
              promptAccepted = true;
            } catch (error) {
              if (runAbort.signal.aborted) return abortedFinal();
              const safe = asWorkBuddyError(error, { stage: 'acp-prompt', code: 'ACP_PROMPT_FAILED' });
              if (safe.safeToRetry) {
                // Definitive rejection: safe to send the prompt again on a fresh connection.
                if (attempts >= cfg.maxRetries) throw safe;
                conn.close();
                await backoff(safe);
                continue;
              }
              // Ambiguous send: the prompt may be running. Never resend it; recover through reconnect/polling.
              promptAccepted = true;
              lastReason = safe.code;
              conn.close();
              if (attempts >= cfg.maxRetries) throw safe;
              await backoff(safe);
              continue;
            }
          }

          const outcome = await awaitOutcome(conn, responsePromise, task.taskId);
          if (outcome.type === 'abort') return abortedFinal();

          if (outcome.type === 'response') {
            const finished = promptOutcome(typeof outcome.value?.stopReason === 'string' ? outcome.value.stopReason : 'unknown');
            if (finished) return finished;
            if (transcript === '') {
              const overview = await fetchOverview();
              if (typeof overview === 'string') append(overview);
            }
            return { result: resultFor('completed'), state: 'completed', reason: undefined };
          }

          if (outcome.type === 'response-error') {
            if (outcome.error instanceof WorkBuddyError && outcome.error.code === 'ACP_RPC_ERROR') throw outcome.error;
            throw asWorkBuddyError(outcome.error, { stage: 'wait', code: 'ACP_CONNECTION_CLOSED' });
          }

          if (outcome.type === 'terminal') {
            const terminal = outcome.task;
            if (terminal.status !== 'completed') throw taskStatusError(terminal.status, 'run');
            const late = await lateResponse(responsePromise, cfg.terminalGraceMs);
            if (late.kind === 'abort') return abortedFinal();
            if (late.kind === 'response') {
              const finished = promptOutcome(typeof late.value?.stopReason === 'string' ? late.value.stopReason : 'unknown');
              if (finished) return finished;
              if (transcript === '') {
                const overview = await fetchOverview().catch(() => undefined);
                if (typeof overview === 'string') append(overview);
              }
              return { result: resultFor('completed'), state: 'completed', reason: undefined };
            }
            if (late.kind === 'error' && late.error instanceof WorkBuddyError && late.error.code === 'ACP_RPC_ERROR') throw late.error;
            status('collecting');
            const overview = await fetchOverview();
            if (typeof overview === 'string') append(overview);
            if (transcript === '') {
              throw new WorkBuddyError('RESULT_UNAVAILABLE', 'WorkBuddy completed the task but no result could be collected (code: RESULT_UNAVAILABLE; stage: collect).', { stage: 'collect' });
            }
            return { result: resultFor('completed'), state: 'completed', reason: undefined };
          }

          // Closed stream: recover without resending an accepted prompt.
          const closed = outcome.info?.error;
          if (attempts >= cfg.maxRetries) {
            throw asWorkBuddyError(closed, { stage: 'wait', code: 'ACP_CONNECTION_CLOSED' });
          }
          conn.close();
          await backoff(closed instanceof WorkBuddyError ? closed : new WorkBuddyError('ACP_CONNECTION_CLOSED', 'WorkBuddy ACP stream closed early (code: ACP_CONNECTION_CLOSED; stage: acp-stream).', { stage: 'acp-stream', retryable: true }));
        } catch (error) {
          if (runAbort.signal.aborted) return abortedFinal();
          const safe = asWorkBuddyError(error, { stage: promptAccepted ? 'wait' : 'connect' });
          if (attempts < cfg.maxRetries && (safe.retryable || safe.safeToRetry)) {
            conn?.close();
            await backoff(safe);
            continue;
          }
          throw safe;
        }
      }
    };

    let final;
    try {
      final = await runLoop();
    } catch (error) {
      if (runAbort.signal.aborted) final = abortedFinal();
      else final = failureFinal(error);
    } finally {
      if (connection) {
        if (runAbort.signal.aborted && sessionLoaded) {
          const timeoutMs = Math.max(1, Math.min(2000, cfg.disposeGraceMs));
          try {
            await connection.notify('session/cancel', { sessionId: task.taskId }, { timeoutMs });
          } catch { /* best effort */ }
        }
        connection.close();
        connection = null;
      }
    }
    status(final.state, { reason: final.reason });
    return final.result;
  }
}
