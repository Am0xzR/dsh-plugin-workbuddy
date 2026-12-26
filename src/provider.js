import { randomUUID } from 'node:crypto';
import { WorkBuddyCloudTransport } from './cloud-transport.js';
import { WorkBuddyCommandTransport } from './command-transport.js';
import { WorkBuddyLocalTransport } from './local-transport.js';
import { buildTaskPayload } from './envelope.js';
import { WorkBuddyError, asWorkBuddyError, errorCode, safeDiagnostic } from './errors.js';

/**
 * DeepSeek Harness external SubagentProvider for WorkBuddy.
 * The DSH parent is the orchestrator: it delegates an independent task through
 * a normal subagent tool call, receives status events, and gets one final
 * SubagentResult. WorkBuddy runs the task without inheriting DSH history.
 */
export class WorkBuddyProvider {
  /** Advertises no host-coupled start capabilities; WorkBuddy owns its own model and tools. */
  capabilities = { agentOptions: false, agentPreset: false, depthLimit: false };
  /** WorkBuddy never receives the parent transcript; context crosses only through the explicit envelope. */
  inheritsParentContext = false;

  #active = 0;
  #totalCalls = 0;
  #waiters = [];

  constructor(name, config, ctx, deps = {}) {
    this.name = name;
    this.config = config;
    this.ctx = ctx;
    this.onState = deps.onState;
    this.now = deps.now ?? (() => new Date());
    this.transport = deps.transport ?? (config.transport === 'local'
      ? new WorkBuddyLocalTransport(config, deps)
      : config.transport === 'command'
        ? new WorkBuddyCommandTransport(config, deps)
        : new WorkBuddyCloudTransport(config, deps));
  }

  #publish(snapshot) {
    const event = Object.freeze({ runId: snapshot.runId, taskId: snapshot.taskId ?? null, transport: this.config.transport, ...snapshot });
    try { this.ctx.emit?.('workbuddy/status', event); } catch { /* observers must not break runs */ }
    try { this.onState?.(event); } catch { /* observers must not break runs */ }
  }

  /**
   * Acquire one concurrency slot. `maxConcurrentRuns === 0` means unlimited.
   * On success the caller owns one slot and must call `#releaseSlot()` exactly once.
   */
  async #acquireSlot(signal) {
    if (this.config.maxConcurrentRuns === 0) return;
    if (this.#active < this.config.maxConcurrentRuns) {
      this.#active += 1;
      return;
    }
    const timeoutMs = this.config.queueTimeoutMs;
    return new Promise((resolve, reject) => {
      const waiter = { grant: null, cleanup: null };
      const finish = (fn, value) => {
        waiter.cleanup?.();
        fn(value);
      };
      const onAbort = () => finish(reject, new WorkBuddyError(
        'ABORTED',
        'WorkBuddy run was aborted while waiting for a subagent slot (code: ABORTED; stage: queue).',
        { stage: 'queue' },
      ));
      const timer = timeoutMs > 0 ? setTimeout(() => finish(reject, new WorkBuddyError(
        'QUEUE_TIMEOUT',
        'WorkBuddy run timed out waiting for a subagent slot (code: QUEUE_TIMEOUT; stage: queue).',
        { stage: 'queue' },
      )), timeoutMs) : null;
      waiter.cleanup = () => {
        if (timer !== null) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
      };
      waiter.grant = () => {
        this.#active += 1;
        finish(resolve, undefined);
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#waiters.push(waiter);
    });
  }

  #releaseSlot() {
    if (this.config.maxConcurrentRuns === 0) return;
    this.#active -= 1;
    const next = this.#waiters.shift();
    if (next) next.grant();
  }

  #limitError(kind) {
    return new WorkBuddyError(
      'SUBAGENT_LIMIT_REACHED',
      `WorkBuddy subagent limit reached (code: SUBAGENT_LIMIT_REACHED; limit: ${kind}; maxConcurrentRuns: ${this.config.maxConcurrentRuns}; maxTotalRuns: ${this.config.maxTotalRuns}).`,
      { stage: 'queue' },
    );
  }

  async start(request) {
    if (request?.signal?.aborted) {
      throw new WorkBuddyError('ABORTED', 'WorkBuddy request was aborted before startup (code: ABORTED; stage: start).', { stage: 'start' });
    }
    if (this.config.maxTotalRuns > 0 && this.#totalCalls >= this.config.maxTotalRuns) {
      throw this.#limitError('maxTotalRuns');
    }
    const runId = randomUUID();
    let payload;
    try {
      payload = buildTaskPayload(request, this.config, { runId, now: this.now() });
    } catch (error) {
      throw asWorkBuddyError(error, { stage: 'prompt' });
    }

    // Reserve the total-call budget before waiting so queued runs cannot overshoot it.
    this.#totalCalls += 1;
    let callCommitted = false;
    try {
      await this.#acquireSlot(request.signal);
    } catch (error) {
      this.#totalCalls -= 1;
      throw asWorkBuddyError(error, { stage: 'queue' });
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.#releaseSlot();
    };

    const onState = (snapshot) => this.#publish(snapshot);
    let run;
    try {
      run = await this.transport.startRun({
        runId,
        envelope: payload.envelope,
        cloudPrompt: payload.cloudPrompt,
        promptText: payload.cloudPrompt,
        commandPayload: payload.commandPayload,
        taskName: payload.taskName,
        cwd: request.cwd,
        signal: request.signal,
        onState,
      });
      callCommitted = true;
    } catch (error) {
      release();
      if (!callCommitted) this.#totalCalls -= 1;
      const safe = asWorkBuddyError(error, { stage: 'start', code: 'TASK_CREATE_FAILED' });
      try { this.ctx.logger?.warn?.(`subagent-workbuddy "${this.name}": start failed (code: ${safe.code}; stage: ${safe.stage}).`); } catch { /* logging is optional */ }
      throw safe;
    }
    // SubagentRun.result must not reject on a child-level failure.
    const result = run.result.catch((error) => {
      const safe = asWorkBuddyError(error, { stage: 'run' });
      return { output: [], diagnostic: safeDiagnostic(safe), stopReason: 'error' };
    }).finally(release);
    result.then((value) => {
      if (value.stopReason !== 'completed') {
        try { this.ctx.logger?.warn?.(`subagent-workbuddy "${this.name}": run ended (stopReason: ${value.stopReason}).`); } catch { /* logging is optional */ }
      }
    }, () => {});
    const dispose = () => {
      const pending = run.dispose();
      release();
      return pending;
    };
    return { id: run.id, result, dispose };
  }
}

export function createWorkBuddyProvider(ctx, config, deps = {}) {
  return new WorkBuddyProvider(config.providerName, config, ctx, deps);
}

export { errorCode };
