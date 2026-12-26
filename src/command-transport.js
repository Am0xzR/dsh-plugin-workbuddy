import { spawn as nodeSpawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { WorkBuddyError, abortError, isAbortError } from './errors.js';
import { appendUtf8, sanitizeLabel } from './text.js';
import { sleep } from './util.js';

const POSIX_ENV = ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'USER', 'LOGNAME', 'SHELL', 'TZ'];
const WINDOWS_ENV = ['Path', 'PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'ComSpec', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOME', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS'];
const STOP_REASONS = new Set(['completed', 'aborted', 'error', 'max-tokens', 'refusal']);

/** Build a credential-scrubbed child environment; only explicit passthrough names are forwarded. */
export function buildCommandEnv(source, passthrough, platform = process.platform) {
  const env = {};
  for (const key of [...(platform === 'win32' ? WINDOWS_ENV : POSIX_ENV), ...passthrough]) {
    if (typeof source[key] === 'string') env[key] = source[key];
  }
  return env;
}

/**
 * Cross-platform process-tree termination: POSIX uses a detached process
 * group (SIGTERM then SIGKILL after grace); Windows uses `taskkill /T /F`.
 */
export function killProcessTree(child, { platform = process.platform, spawnImpl = nodeSpawn, graceMs = 3000 } = {}) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return () => {};
  if (platform === 'win32') {
    try {
      const killer = spawnImpl('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, shell: false });
      killer.on?.('error', () => { try { child.kill(); } catch { /* exited */ } });
    } catch {
      try { child.kill(); } catch { /* exited */ }
    }
    return () => {};
  }
  const signalGroup = (signal) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { process.kill(-child.pid, signal); } catch {
      try { child.kill(signal); } catch { /* exited */ }
    }
  };
  signalGroup('SIGTERM');
  const escalation = setTimeout(() => signalGroup('SIGKILL'), Math.max(0, graceMs));
  escalation.unref?.();
  return () => clearTimeout(escalation);
}

/**
 * Local WorkBuddy bridge transport. The deployment supplies a trusted
 * executable that speaks the documented stdin envelope / stdout NDJSON
 * protocol. Tasks are at-most-once: command runs are never retried here.
 */
export class WorkBuddyCommandTransport {
  constructor(config, deps = {}) {
    this.config = config;
    this.spawnImpl = deps.spawnImpl ?? nodeSpawn;
    this.killImpl = deps.killImpl;
    this.platform = deps.platform ?? process.platform;
    this.env = deps.env ?? process.env;
    this.sleepFn = deps.sleepFn ?? sleep;
    this.now = deps.now ?? (() => Date.now());
  }

  async startRun({ runId, envelope, commandPayload, cwd, signal, onState }) {
    const stamp = () => new Date(this.now()).toISOString();
    const emit = (state, extra = {}) => {
      try { onState?.({ runId, taskId: null, state, attempt: 0, ...(extra.reason ? { reason: extra.reason } : {}), at: stamp() }); } catch { /* observers must not break runs */ }
    };
    if (signal?.aborted) {
      throw new WorkBuddyError('ABORTED', 'WorkBuddy request was aborted before the command started (code: ABORTED; stage: start).', { stage: 'start' });
    }
    try {
      if (!statSync(cwd).isDirectory()) throw new Error('not a directory');
    } catch (error) {
      throw new WorkBuddyError('CWD_INVALID', 'WorkBuddy command working directory is not usable (code: CWD_INVALID; stage: start).', { stage: 'start', cause: error });
    }

    const cfg = this.config;
    let child;
    try {
      child = this.spawnImpl(cfg.command, [...cfg.commandArgs], {
        cwd,
        env: buildCommandEnv(this.env, cfg.commandEnvPassthrough, this.platform),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: cfg.commandShell,
        windowsHide: true,
        detached: this.platform !== 'win32',
      });
    } catch (error) {
      throw new WorkBuddyError('COMMAND_START_FAILED', 'WorkBuddy command could not be started (code: COMMAND_START_FAILED; stage: start).', { stage: 'start', cause: error });
    }

    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          child.off('spawn', onSpawn);
          child.off('error', onError);
          signal?.removeEventListener('abort', onAbort);
        };
        const onSpawn = () => { if (settled) return; settled = true; cleanup(); resolve(); };
        const onError = (error) => {
          if (settled) return;
          settled = true; cleanup();
          reject(new WorkBuddyError('COMMAND_START_FAILED', 'WorkBuddy command failed to start (code: COMMAND_START_FAILED; stage: start).', { stage: 'start', cause: error }));
        };
        const onAbort = () => {
          if (settled) return;
          settled = true; cleanup();
          this.#kill(child);
          reject(abortError());
        };
        child.once('spawn', onSpawn);
        child.once('error', onError);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    } catch (error) {
      if (isAbortError(error)) {
        throw new WorkBuddyError('ABORTED', 'WorkBuddy request was aborted during command startup (code: ABORTED; stage: start).', { stage: 'start', cause: error });
      }
      throw error;
    }

    return this.#createHandle({ runId, child, envelope, commandPayload, signal, emit });
  }

  #kill(child) {
    // A returned closer cancels the pending SIGKILL escalation when the child exits.
    if (this.killImpl) return this.killImpl(child) ?? (() => {});
    return killProcessTree(child, {
      platform: this.platform, spawnImpl: this.spawnImpl, graceMs: this.config.disposeGraceMs,
    });
  }

  #createHandle({ runId, child, envelope, commandPayload, signal, emit }) {
    const cfg = this.config;
    let stop = null;
    let settled = false;
    let stdoutBytes = 0;
    let finalEvent;
    let protocolError;
    let cleanupKill = () => {};
    let timer;
    let resolveResult;
    const result = new Promise((resolve) => { resolveResult = resolve; });

    let transcript = '';
    let transcriptBytes = 0;
    let truncated = false;
    const append = (text) => {
      const part = appendUtf8(transcriptBytes, text, cfg.maxOutputBytes);
      if (part.text !== '') { transcript += part.text; transcriptBytes += part.appendedBytes; }
      if (part.truncated) truncated = true;
    };
    const formatResult = (text, stopReason, diagnostic) => {
      let note = diagnostic;
      if (truncated) note = note ? `${note} Output truncated.` : `WorkBuddy command output was truncated to ${cfg.maxOutputBytes} bytes.`;
      return {
        output: text === '' ? [] : [{ type: 'text', text }],
        ...(note ? { diagnostic: note } : {}),
        stopReason,
      };
    };
    const failProtocol = (code, detail) => {
      if (protocolError) return;
      protocolError = new WorkBuddyError(code, `WorkBuddy command protocol error (code: ${code}; stage: command; detail: ${detail}).`, { stage: 'command' });
      cleanupKill = this.#kill(child) || cleanupKill;
    };

    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > cfg.commandMaxStdoutBytes) failProtocol('COMMAND_PROTOCOL_ERROR', 'stdout limit exceeded');
    });
    lines.on('line', (line) => {
      const trimmed = line.trim();
      if (trimmed === '' || protocolError) return;
      if (Buffer.byteLength(line) > cfg.commandMaxStdoutBytes) {
        failProtocol('COMMAND_PROTOCOL_ERROR', 'event line too large');
        return;
      }
      let event;
      try { event = JSON.parse(trimmed); } catch {
        failProtocol('COMMAND_PROTOCOL_ERROR', 'stdout line is not JSON');
        return;
      }
      if (!event || typeof event !== 'object' || Array.isArray(event)) {
        failProtocol('COMMAND_PROTOCOL_ERROR', 'event is not an object');
        return;
      }
      if (event.type === 'status') {
        if (event.state === 'running' || event.state === 'collecting') emit(event.state);
        return;
      }
      if (event.type === 'chunk') {
        if (typeof event.text !== 'string') { failProtocol('COMMAND_PROTOCOL_ERROR', 'chunk.text must be a string'); return; }
        append(event.text);
        return;
      }
      if (event.type === 'result') {
        if (finalEvent) { failProtocol('COMMAND_PROTOCOL_ERROR', 'duplicate result event'); return; }
        if (event.output !== undefined && typeof event.output !== 'string') { failProtocol('COMMAND_PROTOCOL_ERROR', 'result.output must be a string'); return; }
        const reason = STOP_REASONS.has(event.stopReason) ? event.stopReason : 'error';
        const diagnostic = typeof event.diagnostic === 'string' && event.diagnostic.trim() !== ''
          ? sanitizeLabel(event.diagnostic, '', 1024)
          : undefined;
        if (event.stopReason !== undefined && !STOP_REASONS.has(event.stopReason)) {
          finalEvent = { stopReason: 'error', diagnostic: 'WorkBuddy command returned an invalid stopReason.' };
        } else {
          finalEvent = {
            ...(event.output !== undefined ? { output: event.output } : {}),
            stopReason: reason,
            ...(diagnostic ? { diagnostic } : {}),
          };
        }
        return;
      }
      failProtocol('COMMAND_PROTOCOL_ERROR', 'unknown event type');
    });
    lines.on('error', () => failProtocol('COMMAND_PROTOCOL_ERROR', 'stdout read failed'));
    child.stderr.on('data', () => { /* stderr is intentionally not captured: it may contain secrets. */ });
    child.stdin.on('error', () => { /* EPIPE is handled through process close. */ });

    const settle = (code, exitSignal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onParentAbort);
      cleanupKill();
      if (stop === 'timeout') {
        const error = new WorkBuddyError('TASK_TIMEOUT', 'WorkBuddy command timed out (code: TASK_TIMEOUT; stage: run).', { stage: 'run' });
        emit('timed_out', { reason: 'TASK_TIMEOUT' });
        resolveResult(formatResult(transcript, 'error', 'WorkBuddy run failed (code: TASK_TIMEOUT; stage: run).'));
        return;
      }
      if (stop === 'cancel' || stop === 'dispose') {
        emit('cancelled', { reason: 'CANCELLED' });
        resolveResult(formatResult(transcript, 'aborted', 'WorkBuddy task was cancelled.'));
        return;
      }
      if (protocolError) {
        emit('failed', { reason: protocolError.code });
        resolveResult(formatResult(transcript, 'error', `WorkBuddy run failed (code: ${protocolError.code}; stage: command).`));
        return;
      }
      if (finalEvent) {
        if (finalEvent.stopReason === 'completed' && code !== 0) {
          emit('failed', { reason: 'COMMAND_FAILED' });
          resolveResult(formatResult(transcript, 'error', 'WorkBuddy run failed (code: COMMAND_FAILED; stage: command; exit code: ' + String(code) + ').'));
          return;
        }
        const text = finalEvent.output !== undefined ? finalEvent.output : transcript;
        const final = formatResult(text, finalEvent.stopReason, finalEvent.diagnostic);
        emit(final.stopReason === 'completed' ? 'completed' : final.stopReason === 'aborted' ? 'cancelled' : 'failed', final.stopReason === 'completed' ? {} : { reason: 'COMMAND_RESULT' });
        resolveResult(final);
        return;
      }
      const exit = exitSignal ? `signal: ${exitSignal}` : `exit code: ${code}`;
      emit('failed', { reason: 'COMMAND_FAILED' });
      resolveResult(formatResult(transcript, 'error', `WorkBuddy run failed (code: COMMAND_FAILED; stage: command; ${exit}).`));
    };

    const terminate = (reason) => {
      if (settled || stop || protocolError) return;
      stop = reason;
      cleanupKill = this.#kill(child) || cleanupKill;
    };
    const onParentAbort = () => terminate('cancel');
    if (signal) {
      if (signal.aborted) terminate('cancel');
      else signal.addEventListener('abort', onParentAbort, { once: true });
    }
    timer = setTimeout(() => terminate('timeout'), cfg.taskTimeoutMs);
    timer.unref?.();
    child.once('error', () => { failProtocol('COMMAND_FAILED', 'process error'); });
    child.once('close', (code, exitSignal) => settle(code, exitSignal));

    emit('running');
    try {
      child.stdin.end(`${commandPayload}\n`);
    } catch {
      failProtocol('COMMAND_PROTOCOL_ERROR', 'stdin write failed');
    }

    let disposePromise;
    const dispose = () => {
      if (disposePromise) return disposePromise;
      disposePromise = (async () => {
        terminate('dispose');
        await result.catch(() => {});
      })();
      return disposePromise;
    };
    return { id: runId, result, dispose };
  }
}
