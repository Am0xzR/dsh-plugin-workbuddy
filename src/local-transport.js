import { spawn as nodeSpawn } from 'node:child_process';
import { readdirSync as nodeReaddirSync, statSync as nodeStatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildCommandEnv, killProcessTree } from './command-transport.js';
import { WorkBuddyError, abortError, isAbortError } from './errors.js';
import { appendUtf8, sanitizeLabel } from './text.js';
import { sleep } from './util.js';

const STOP_REASONS = new Set(['completed', 'aborted', 'error', 'max-tokens', 'refusal']);
const ACP_STOP_MAP = {
  end_turn: 'completed',
  completed: 'completed',
  max_tokens: 'max-tokens',
  refusal: 'refusal',
  cancelled: 'aborted',
};

/** Candidate locations for the WorkBuddy CLI bundled with the desktop app. */
function defaultCliCandidates(env, platform, home, readdir) {
  const candidates = [];
  if (platform === 'win32') {
    const roots = [
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs', 'WorkBuddy') : null,
      env.PROGRAMFILES ? join(env.PROGRAMFILES, 'WorkBuddy') : null,
      'E:/workbuddy',
      'C:/Program Files/WorkBuddy',
    ].filter((root) => typeof root === 'string' && root !== '');
    for (const root of roots) {
      candidates.push(join(root, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'));
      // Versioned installs: E:/workbuddy/versions/<version>/resources/.../codebuddy
      try {
        const versionsRoot = join(root, 'versions');
        for (const version of readdir(versionsRoot)) {
          candidates.push(join(versionsRoot, version, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'));
        }
      } catch { /* optional layout */ }
    }
  } else if (platform === 'darwin') {
    candidates.push('/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy');
    candidates.push(join(home, '.local', 'bin', 'codebuddy'));
  } else {
    candidates.push(join(home, '.local', 'bin', 'codebuddy'));
    candidates.push('/usr/local/bin/codebuddy');
  }
  return candidates;
}

function findOnPath(name, env, platform, stat) {
  const pathVar = platform === 'win32' ? (env.Path ?? env.PATH ?? '') : (env.PATH ?? '');
  const sep = platform === 'win32' ? ';' : ':';
  for (const dir of pathVar.split(sep)) {
    if (!dir) continue;
    const base = join(dir, name);
    for (const candidate of platform === 'win32' ? [base, `${base}.cmd`, `${base}.exe`] : [base]) {
      try {
        if (stat(candidate).isFile()) return candidate;
      } catch { /* keep searching */ }
    }
  }
  return null;
}

/**
 * Resolve the local WorkBuddy CLI path. Explicit config / env win; otherwise
 * probe the bundled desktop CLI and PATH. Returns null when nothing is found.
 */
export function discoverLocalCli(config, env = process.env, platform = process.platform, home = homedir(), deps = {}) {
  const stat = deps.statSync ?? nodeStatSync;
  const readdir = deps.readdirSync ?? nodeReaddirSync;
  const explicit = [config.localCommand, env.WORKBUDDY_LOCAL_CLI].filter((v) => typeof v === 'string' && v.trim() !== '');
  for (const candidate of explicit) {
    try {
      if (stat(candidate).isFile()) return candidate;
    } catch { /* reported by startRun as LOCAL_CLI_NOT_FOUND */ }
    return null;
  }
  const names = platform === 'win32' ? ['codebuddy.cmd', 'codebuddy.exe', 'codebuddy'] : ['codebuddy', 'cbc'];
  for (const candidate of [...defaultCliCandidates(env, platform, home, readdir), ...names]) {
    const found = candidate.includes('/') || candidate.includes('\\') ? candidate : findOnPath(candidate, env, platform, stat);
    if (found === null) continue;
    try {
      if (stat(found).isFile()) return found;
    } catch { /* keep searching */ }
  }
  return null;
}

/** Build a spawn spec that works for Node scripts, .cmd wrappers and native executables. */
export function buildLocalSpawn(cliPath, args, execPath = process.execPath, platform = process.platform) {
  const lower = cliPath.toLowerCase();
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    return { command: cliPath, args, shell: platform === 'win32' };
  }
  if (lower.endsWith('.exe') || lower.endsWith('.com')) {
    return { command: cliPath, args, shell: false };
  }
  // Bundled `codebuddy` is a Node script with a #!/usr/bin/env node shebang.
  return { command: execPath, args: [cliPath, ...args], shell: false };
}

function localError(code, detail) {
  return new WorkBuddyError(
    code,
    `Local WorkBuddy CLI error (code: ${code}; stage: local; detail: ${detail}).`,
    { stage: 'local' },
  );
}

/**
 * Local WorkBuddy CLI transport. Uses the machine's installed WorkBuddy CLI
 * (`codebuddy -p`) instead of the cloud OpenAPI; the task envelope crosses on
 * stdin and the result is parsed from stdout. Tasks are at-most-once.
 */
export class WorkBuddyLocalTransport {
  constructor(config, deps = {}) {
    this.config = config;
    this.spawnImpl = deps.spawnImpl ?? nodeSpawn;
    this.killImpl = deps.killImpl;
    this.execPath = deps.execPath ?? process.execPath;
    this.platform = deps.platform ?? process.platform;
    this.env = deps.env ?? process.env;
    this.home = deps.home ?? homedir();
    this.statSync = deps.statSync ?? nodeStatSync;
    this.readdirSync = deps.readdirSync ?? nodeReaddirSync;
    this.sleepFn = deps.sleepFn ?? sleep;
    this.now = deps.now ?? (() => Date.now());
  }

  #discover() {
    const config = this.config;
    const env = this.env;
    const explicit = [config.localCommand, env.WORKBUDDY_LOCAL_CLI].filter((v) => typeof v === 'string' && v.trim() !== '');
    if (explicit.length > 0) {
      for (const candidate of explicit) {
        try {
          if (this.statSync(candidate).isFile()) return candidate;
        } catch { /* reported below */ }
      }
      throw localError('LOCAL_CLI_NOT_FOUND', `configured command not found: ${explicit[0]}. Set localCommand or WORKBUDDY_LOCAL_CLI to your WorkBuddy CLI path`);
    }
    return discoverLocalCli(config, env, this.platform, this.home, {
      statSync: this.statSync,
      readdirSync: this.readdirSync,
    });
  }

  async startRun({ runId, envelope, promptText, cwd, signal, onState }) {
    const stamp = () => new Date(this.now()).toISOString();
    const emit = (state, extra = {}) => {
      try { onState?.({ runId, taskId: null, state, attempt: 0, ...(extra.reason ? { reason: extra.reason } : {}), at: stamp() }); } catch { /* observers must not break runs */ }
    };
    if (signal?.aborted) {
      throw new WorkBuddyError('ABORTED', 'WorkBuddy request was aborted before the local CLI started (code: ABORTED; stage: start).', { stage: 'start' });
    }
    const cliPath = this.#discover();
    if (cliPath === null) {
      throw localError('LOCAL_CLI_NOT_FOUND', 'no local WorkBuddy CLI found. Install WorkBuddy desktop app, or set localCommand / WORKBUDDY_LOCAL_CLI to the codebuddy CLI path');
    }
    try {
      if (!this.statSync(cwd).isDirectory()) throw new Error('not a directory');
    } catch (error) {
      throw new WorkBuddyError('CWD_INVALID', 'WorkBuddy local CLI working directory is not usable (code: CWD_INVALID; stage: start).', { stage: 'start', cause: error });
    }

    const cfg = this.config;
    const args = [
      '-p',
      '--output-format', cfg.localOutputFormat,
      '--permission-mode', cfg.permission === 'deny' ? 'dontAsk' : 'default',
      '--session-id', runId,
      '--no-session-persistence',
    ];
    if (typeof envelope?.model === 'string' && envelope.model !== '') args.push('--model', envelope.model);

    const spec = buildLocalSpawn(cliPath, args, this.execPath, this.platform);
    let child;
    try {
      child = this.spawnImpl(spec.command, spec.args, {
        cwd,
        env: buildCommandEnv(this.env, cfg.commandEnvPassthrough, this.platform),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: spec.shell,
        windowsHide: true,
        detached: this.platform !== 'win32',
      });
    } catch (error) {
      throw localError('LOCAL_CLI_START_FAILED', `could not spawn local WorkBuddy CLI: ${spec.command}`);
    }

    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          child.off?.('spawn', onSpawn);
          child.off?.('error', onError);
          signal?.removeEventListener('abort', onAbort);
        };
        const onSpawn = () => { if (settled) return; settled = true; cleanup(); resolve(); };
        const onError = (error) => {
          if (settled) return;
          settled = true; cleanup();
          reject(localError('LOCAL_CLI_START_FAILED', `failed to launch local WorkBuddy CLI: ${spec.command}`));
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
        throw new WorkBuddyError('ABORTED', 'WorkBuddy request was aborted during local CLI startup (code: ABORTED; stage: start).', { stage: 'start', cause: error });
      }
      throw error;
    }

    return this.#createHandle({ runId, child, cliPath, promptText, signal, emit });
  }

  #kill(child) {
    if (this.killImpl) return this.killImpl(child) ?? (() => {});
    return killProcessTree(child, {
      platform: this.platform, spawnImpl: this.spawnImpl, graceMs: this.config.disposeGraceMs,
    });
  }

  #parseOutput(stdout, format) {
    if (format === 'text') {
      return { text: stdout, stopReason: 'completed', diagnostic: undefined };
    }
    let parsed;
    try {
      parsed = JSON.parse(stdout.trim());
    } catch {
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          parsed = JSON.parse(trimmed);
          break;
        } catch { /* keep scanning */ }
      }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw localError('LOCAL_CLI_PROTOCOL_ERROR', 'local CLI did not return a JSON result; expected --output-format json');
    }
    if (parsed.is_error === true) {
      return {
        text: '',
        stopReason: 'error',
        diagnostic: 'WorkBuddy local CLI reported an error; check local WorkBuddy login and settings.',
      };
    }
    const stopReason = ACP_STOP_MAP[parsed.stop_reason] ?? (parsed.stop_reason === undefined ? 'completed' : 'error');
    let text;
    if (typeof parsed.result === 'string') text = parsed.result;
    else if (parsed.result !== undefined && parsed.result !== null) text = JSON.stringify(parsed.result);
    else text = JSON.stringify(parsed);
    return { text, stopReason, diagnostic: undefined };
  }

  #createHandle({ runId, child, cliPath, promptText, signal, emit }) {
    const cfg = this.config;
    let stop = null;
    let settled = false;
    let stdoutBytes = 0;
    let stdout = '';
    let protocolError = null;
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
      if (truncated) note = note ? `${note} Output truncated.` : `WorkBuddy local CLI output was truncated to ${cfg.maxOutputBytes} bytes.`;
      return {
        output: text === '' ? [] : [{ type: 'text', text }],
        ...(note ? { diagnostic: note } : {}),
        stopReason,
      };
    };
    const failProtocol = (code) => {
      if (protocolError) return;
      protocolError = localError(code, 'invalid stdout or output limit exceeded');
      cleanupKill = this.#kill(child) || cleanupKill;
    };

    child.stdout?.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > cfg.commandMaxStdoutBytes) {
        failProtocol('LOCAL_CLI_PROTOCOL_ERROR');
        return;
      }
      if (protocolError === null) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', () => { /* stderr is intentionally not captured: it may contain secrets. */ });
    child.stdin?.on('error', () => { /* EPIPE is handled through process close. */ });

    const settle = (code, exitSignal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onParentAbort);
      cleanupKill();
      if (stop === 'timeout') {
        emit('timed_out', { reason: 'TASK_TIMEOUT' });
        resolveResult(formatResult(transcript, 'error', 'WorkBuddy run failed (code: TASK_TIMEOUT; stage: local).'));
        return;
      }
      if (stop === 'cancel' || stop === 'dispose') {
        emit('cancelled', { reason: 'CANCELLED' });
        resolveResult(formatResult(transcript, 'aborted', 'WorkBuddy task was cancelled.'));
        return;
      }
      if (protocolError) {
        emit('failed', { reason: protocolError.code });
        resolveResult(formatResult(transcript, 'error', `WorkBuddy run failed (code: ${protocolError.code}; stage: local).`));
        return;
      }
      if (code !== 0) {
        const exit = exitSignal ? `signal: ${exitSignal}` : `exit code: ${String(code)}`;
        emit('failed', { reason: 'LOCAL_CLI_FAILED' });
        resolveResult(formatResult(transcript, 'error',
          `WorkBuddy local CLI failed (code: LOCAL_CLI_FAILED; stage: local; ${exit}). Check that local WorkBuddy is installed and signed in; run "${cliPath} doctor" for diagnostics.`));
        return;
      }
      let parsed;
      try {
        parsed = this.#parseOutput(stdout, cfg.localOutputFormat);
      } catch (error) {
        emit('failed', { reason: error.code ?? 'LOCAL_CLI_PROTOCOL_ERROR' });
        resolveResult(formatResult(transcript, 'error', `WorkBuddy run failed (code: ${error.code ?? 'LOCAL_CLI_PROTOCOL_ERROR'}; stage: local).`));
        return;
      }
      append(parsed.text);
      const final = formatResult(transcript, STOP_REASONS.has(parsed.stopReason) ? parsed.stopReason : 'error', parsed.diagnostic);
      emit(final.stopReason === 'completed' ? 'completed' : final.stopReason === 'aborted' ? 'cancelled' : 'failed',
        final.stopReason === 'completed' ? {} : { reason: 'LOCAL_CLI_RESULT' });
      resolveResult(final);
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
    child.once('error', () => failProtocol('LOCAL_CLI_FAILED'));
    child.once('close', (code, exitSignal) => settle(code, exitSignal));

    emit('running');
    try {
      child.stdin?.end(`${promptText}\n`);
    } catch {
      failProtocol('LOCAL_CLI_PROTOCOL_ERROR');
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
