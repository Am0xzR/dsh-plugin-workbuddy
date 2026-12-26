import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from '../src/config.js';
import { createWorkBuddyProvider } from '../src/provider.js';
import { WorkBuddyError } from '../src/errors.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-workbuddy-command.js', import.meta.url));
const nodeEnv = { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), ...(process.env.Path ? { Path: process.env.Path } : {}) };

function commandConfig(mode, overrides = {}) {
  return resolveConfig({
    transport: 'command',
    command: process.execPath,
    commandArgs: [fixture, mode],
    taskTimeoutMs: 5000,
    disposeGraceMs: 200,
    ...overrides,
  });
}

function setup(mode, { configOverrides = {}, env = nodeEnv } = {}) {
  const events = [];
  const providerEvents = [];
  const ctx = { emit(name, event) { events.push({ name, event }); }, logger: { warn() {} } };
  const config = commandConfig(mode, configOverrides);
  const provider = createWorkBuddyProvider(ctx, config, {
    env,
    onState: (event) => providerEvents.push(event),
  });
  return { provider, config, events, providerEvents };
}

function input(text = 'Do the task', extra = {}) {
  return {
    prompt: [{ type: 'text', text }],
    parent: { id: 'parent-1' },
    cwd: process.cwd(),
    label: 'command test',
    signal: new AbortController().signal,
    ...extra,
  };
}

test('command: reads NDJSON from stdout and returns the final result event', async () => {
  const { provider, providerEvents } = setup('ok');
  const run = await provider.start(input());
  const result = await run.result;
  await run.dispose();
  assert.equal(result.stopReason, 'completed');
  assert.deepEqual(result.output, [{ type: 'text', text: 'final answer' }]);
  assert.equal(result.diagnostic, undefined);
  const states = providerEvents.map((event) => event.state);
  assert.ok(states.includes('running'));
  assert.equal(states.at(-1), 'completed');
  assert.equal(providerEvents.at(-1).transport, 'command');
  assert.equal(providerEvents.at(-1).taskId, null);
});

test('command: receives the versioned envelope on stdin with parent metadata and policy', async () => {
  const { provider } = setup('echo');
  const run = await provider.start(input('Echo this prompt', { label: 'echo label' }));
  const result = await run.result;
  await run.dispose();
  assert.equal(result.stopReason, 'completed');
  const echoed = JSON.parse(result.output[0].text);
  assert.equal(echoed.protocol, 'dsh-workbuddy/v1');
  assert.equal(echoed.taskId, run.id);
  assert.equal(echoed.prompt, 'Echo this prompt');
  assert.equal(echoed.sessionId, 'parent-1');
  assert.equal(echoed.toolApproval, 'deny');
});

test('command: handles CRLF framing and arbitrarily split stdout chunks', async () => {
  const { provider } = setup('crlf');
  const run = await provider.start(input());
  const result = await run.result;
  await run.dispose();
  assert.equal(result.stopReason, 'completed');
  assert.deepEqual(result.output, [{ type: 'text', text: 'windows bridge' }]);
});

test('command: forwards only explicit environment passthrough names', async () => {
  const env = { ...nodeEnv, LEAK_ME: 'do-not-leak', PASS_ME: 'allowed', DSH_SECRET: 'ambient-secret' };
  const { provider } = setup('env', { configOverrides: { commandEnvPassthrough: ['PASS_ME'] }, env });
  const run = await provider.start(input());
  const result = await run.result;
  await run.dispose();
  assert.equal(result.stopReason, 'completed');
  assert.deepEqual(JSON.parse(result.output[0].text), { leak: null, pass: 'allowed', dsh: null });
});

test('command: a non-zero exit without a result settles as error with partial output and no stderr leak', async () => {
  const { provider, providerEvents } = setup('fail');
  const run = await provider.start(input());
  const result = await run.result;
  await run.dispose();
  assert.equal(result.stopReason, 'error');
  assert.deepEqual(result.output, [{ type: 'text', text: 'partial before failure' }]);
  assert.match(result.diagnostic, /COMMAND_FAILED/);
  assert.match(result.diagnostic, /exit code: 3/);
  assert.ok(!result.diagnostic.includes('SUPER_SECRET_STDERR'));
  assert.equal(providerEvents.at(-1).state, 'failed');
});

test('command: non-JSON stdout is a protocol error, not a successful result', async () => {
  const { provider } = setup('bad-json');
  const run = await provider.start(input());
  const result = await run.result;
  await run.dispose();
  assert.equal(result.stopReason, 'error');
  assert.match(result.diagnostic, /COMMAND_PROTOCOL_ERROR/);
});

test('command: remote refusal maps to refusal and keeps the output', async () => {
  const { provider } = setup('refuse');
  const run = await provider.start(input());
  const result = await run.result;
  await run.dispose();
  assert.equal(result.stopReason, 'refusal');
  assert.deepEqual(result.output, [{ type: 'text', text: 'I cannot do that.' }]);
});

test('command: dispose terminates the process tree and returns an aborted result', async () => {
  const { provider, providerEvents } = setup('hang');
  const run = await provider.start(input());
  await new Promise((resolve) => setTimeout(resolve, 80));
  const first = run.dispose();
  assert.equal(run.dispose(), first);
  const result = await run.result;
  await first;
  assert.equal(result.stopReason, 'aborted');
  assert.match(result.diagnostic, /cancelled/i);
  assert.equal(providerEvents.at(-1).state, 'cancelled');
});

test('command: task timeout kills the process and reports TASK_TIMEOUT', async () => {
  // 1000 ms is the smallest accepted task timeout; this test spends about one second.
  const { provider, providerEvents } = setup('hang', { configOverrides: { taskTimeoutMs: 1000 } });
  const run = await provider.start(input());
  const result = await run.result;
  await run.dispose();
  assert.equal(result.stopReason, 'error');
  assert.match(result.diagnostic, /TASK_TIMEOUT/);
  assert.deepEqual(result.output, [{ type: 'text', text: 'working ' }]);
  assert.equal(providerEvents.at(-1).state, 'timed_out');
});

test('command: missing executable, invalid cwd, and empty prompt reject before a handle exists', async () => {
  const missing = setup('ok', { configOverrides: { command: 'definitely-not-a-real-workbuddy-binary' } });
  await assert.rejects(missing.provider.start(input()), (error) => error instanceof WorkBuddyError && error.code === 'COMMAND_START_FAILED');

  const badCwd = setup('ok');
  await assert.rejects(badCwd.provider.start(input('x', { cwd: '/path/that/does/not/exist' })), (error) => error instanceof WorkBuddyError && error.code === 'CWD_INVALID');

  const empty = setup('ok');
  await assert.rejects(empty.provider.start(input('   ')), (error) => error instanceof WorkBuddyError && error.code === 'PROMPT_EMPTY');

  const unsupported = setup('ok');
  await assert.rejects(
    unsupported.provider.start(input('x', { prompt: [{ type: 'image', data: 'abc' }] })),
    (error) => error instanceof WorkBuddyError && error.code === 'PROMPT_UNSUPPORTED',
  );
});
