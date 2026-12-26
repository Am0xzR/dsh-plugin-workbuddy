import { randomUUID } from 'node:crypto';
import { WorkBuddyCloudTransport } from './cloud-transport.js';
import { WorkBuddyCommandTransport } from './command-transport.js';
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

  constructor(name, config, ctx, deps = {}) {
    this.name = name;
    this.config = config;
    this.ctx = ctx;
    this.onState = deps.onState;
    this.now = deps.now ?? (() => new Date());
    this.transport = deps.transport ?? (config.transport === 'command'
      ? new WorkBuddyCommandTransport(config, deps)
      : new WorkBuddyCloudTransport(config, deps));
  }

  #publish(snapshot) {
    const event = Object.freeze({ runId: snapshot.runId, taskId: snapshot.taskId ?? null, transport: this.config.transport, ...snapshot });
    try { this.ctx.emit?.('workbuddy/status', event); } catch { /* observers must not break runs */ }
    try { this.onState?.(event); } catch { /* observers must not break runs */ }
  }

  async start(request) {
    if (request?.signal?.aborted) {
      throw new WorkBuddyError('ABORTED', 'WorkBuddy request was aborted before startup (code: ABORTED; stage: start).', { stage: 'start' });
    }
    const runId = randomUUID();
    let payload;
    try {
      payload = buildTaskPayload(request, this.config, { runId, now: this.now() });
    } catch (error) {
      throw asWorkBuddyError(error, { stage: 'prompt' });
    }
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
    } catch (error) {
      const safe = asWorkBuddyError(error, { stage: 'start' });
      try { this.ctx.logger?.warn?.(`subagent-workbuddy "${this.name}": start failed (code: ${safe.code}; stage: ${safe.stage}).`); } catch { /* logging is optional */ }
      throw safe;
    }
    // SubagentRun.result must not reject on a child-level failure.
    const result = run.result.catch((error) => {
      const safe = asWorkBuddyError(error, { stage: 'run' });
      return { output: [], diagnostic: safeDiagnostic(safe), stopReason: 'error' };
    });
    result.then((value) => {
      if (value.stopReason !== 'completed') {
        try { this.ctx.logger?.warn?.(`subagent-workbuddy "${this.name}": run ended (stopReason: ${value.stopReason}).`); } catch { /* logging is optional */ }
      }
    }, () => {});
    return { id: run.id, result, dispose: run.dispose };
  }
}

export function createWorkBuddyProvider(ctx, config, deps = {}) {
  return new WorkBuddyProvider(config.providerName, config, ctx, deps);
}

export { errorCode };
