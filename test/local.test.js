import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { resolveConfig } from '../src/config.js';
import { WorkBuddyError } from '../src/errors.js';
import { buildLocalSpawn, discoverLocalCli, WorkBuddyLocalTransport } from '../src/local-transport.js';

const CWD = '/work';
const CLI = '/opt/workbuddy/cli/codebuddy';

function fakeStatSync(path) {
  if (path === CWD) return { isDirectory: () => true, isFile: () => false };
  if (path === CLI) return { isFile: () => true, isDirectory: () => false };
  throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
}

class FakeChild extends EventEmitter {
  constructor({ stdoutText = '', exitCode = 0, exitSignal = null, error = null, autoClose = true } = {}) {
    super();
    this.pid = 4242;
    this.exitCode = null;
    this.signalCode = null;
    this.stdinText = '';
    this.stdin = {
      end: (data) => { this.stdinText = String(data ?? ''); },
      on: () => {},
      off: () => {},
    };
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.stdoutText = stdoutText;
    this.finalCode = exitCode;
    this.finalSignal = exitSignal;
    this.spawnError = error;
    this.autoClose = autoClose;
    setImmediate(() => this.start());
  }
  start() {
    if (this.spawnError) { this.emit('error', this.spawnError); return; }
    this.emit('spawn');
    setImmediate(() => {
      if (this.stdoutText) this.stdout.emit('data', Buffer.from(this.stdoutText, 'utf8'));
      if (this.autoClose) this.close(this.finalCode, this.finalSignal);
    });
  }
  close(code = 0, signal = null) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('close', code, signal);
  }
  kill() { this.close(null, 'SIGTERM'); return true; }
}

function makeTransport(overrides = {}, childOptions = {}) {
  const config = resolveConfig({ transport: 'local', localCommand: CLI, ...overrides });
  const children = [];
  const spawnImpl = (command, args, options) => {
    const child = new FakeChild(childOptions);
    children.push({ command, args, options, child });
    return child;
  };
  const transport = new WorkBuddyLocalTransport(config, {
    spawnImpl,
    statSync: fakeStatSync,
    readdirSync: () => [],
    env: {},
    platform: 'linux',
    killImpl: (child) => { child.kill(); return () => {}; },
  });
  return { transport, children, config };
}

const runArgs = {
  runId: 'run-1',
  envelope: { model: 'glm-5.1', task: { label: 'job', prompt: 'do work' } },
  promptText: '<dsh-workbuddy-task>{"task":{"label":"job"}}</dsh-workbuddy-task>',
  cwd: CWD,
};

test('local: discovers explicit CLI path and reports a clear error when missing', async () => {
  const config = resolveConfig({ transport: 'local', localCommand: '/missing/codebuddy' });
  const transport = new WorkBuddyLocalTransport(config, {
    statSync: fakeStatSync,
    readdirSync: () => [],
    env: {},
    platform: 'linux',
  });
  await assert.rejects(() => transport.startRun(runArgs), (error) => error instanceof WorkBuddyError
    && error.code === 'LOCAL_CLI_NOT_FOUND'
    && /localCommand|WORKBUDDY_LOCAL_CLI/.test(error.message));
  assert.equal(discoverLocalCli(config, {}, 'linux', '/home', { statSync: fakeStatSync, readdirSync: () => [] }), null);
});

test('local: invokes WorkBuddy CLI with -p, model and permission mode, then maps JSON output', async () => {
  const events = [];
  const { transport, children } = makeTransport(
    { permission: 'deny', model: 'glm-5.1' },
    { stdoutText: JSON.stringify({ result: 'Done with evidence.', stop_reason: 'end_turn', is_error: false }) },
  );
  const handle = await transport.startRun({ ...runArgs, onState: (s) => events.push(s.state) });
  const outcome = await handle.result;
  assert.equal(children.length, 1);
  const call = children[0];
  assert.equal(call.options.shell, false);
  assert.ok(call.args.includes('-p'));
  assert.ok(call.args.includes('--output-format'));
  assert.ok(call.args.includes('json'));
  assert.ok(call.args.includes('dontAsk'));
  assert.ok(call.args.includes('glm-5.1'));
  assert.ok(call.args.includes('run-1'));
  assert.match(call.child.stdinText, /<dsh-workbuddy-task>/);
  assert.deepEqual(outcome, { output: [{ type: 'text', text: 'Done with evidence.' }], stopReason: 'completed' });
  assert.deepEqual(events, ['running', 'completed']);
});

test('local: non-zero exit produces a clear sign-in/doctor diagnostic without leaking stderr', async () => {
  const { transport } = makeTransport({}, { stdoutText: '', exitCode: 1 });
  const handle = await transport.startRun(runArgs);
  const outcome = await handle.result;
  assert.equal(outcome.stopReason, 'error');
  assert.match(outcome.diagnostic, /LOCAL_CLI_FAILED/);
  assert.match(outcome.diagnostic, /signed in|doctor/);
});

test('local: malformed stdout reports protocol error and is_error maps to error', async () => {
  const bad = makeTransport({}, { stdoutText: 'not json at all' });
  const badHandle = await bad.transport.startRun(runArgs);
  const badOutcome = await badHandle.result;
  assert.equal(badOutcome.stopReason, 'error');
  assert.match(badOutcome.diagnostic, /LOCAL_CLI_PROTOCOL_ERROR/);

  const err = makeTransport({}, { stdoutText: JSON.stringify({ is_error: true, result: 'secret' }) });
  const errHandle = await err.transport.startRun(runArgs);
  const errOutcome = await errHandle.result;
  assert.equal(errOutcome.stopReason, 'error');
  assert.ok(!JSON.stringify(errOutcome).includes('secret'), 'raw CLI error text must not be shown to the model');
});

test('local: timeout and dispose settle as TASK_TIMEOUT / aborted', async () => {
  const timed = makeTransport({ taskTimeoutMs: 1000 }, { autoClose: false });
  const tHandle = await timed.transport.startRun(runArgs);
  const tOutcome = await tHandle.result;
  assert.equal(tOutcome.stopReason, 'error');
  assert.match(tOutcome.diagnostic, /TASK_TIMEOUT/);

  const disposed = makeTransport({}, { autoClose: false });
  const dHandle = await disposed.transport.startRun(runArgs);
  const disposePromise = dHandle.dispose();
  const dOutcome = await dHandle.result;
  await disposePromise;
  assert.equal(dOutcome.stopReason, 'aborted');
});

test('local: spawn spec handles Node scripts, .cmd wrappers and native executables', () => {
  assert.deepEqual(buildLocalSpawn('/opt/codebuddy', ['-p'], '/usr/bin/node', 'linux'), {
    command: '/usr/bin/node', args: ['/opt/codebuddy', '-p'], shell: false,
  });
  assert.deepEqual(buildLocalSpawn('C:/wb/codebuddy.cmd', ['-p'], '/node', 'win32'), {
    command: 'C:/wb/codebuddy.cmd', args: ['-p'], shell: true,
  });
  assert.deepEqual(buildLocalSpawn('C:/wb/codebuddy.exe', ['-p'], '/node', 'win32'), {
    command: 'C:/wb/codebuddy.exe', args: ['-p'], shell: false,
  });
});
