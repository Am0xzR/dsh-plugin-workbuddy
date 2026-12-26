import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveConfig } from '../src/config.js';
import { createWorkBuddyProvider } from '../src/provider.js';
import { WorkBuddyError } from '../src/errors.js';
import { createMockWorkBuddy, waitFor } from './helpers/mock-workbuddy.js';

function cloudConfig(mock, overrides = {}) {
  return resolveConfig({
    transport: 'cloud',
    apiBaseUrl: mock.apiBaseUrl,
    allowedApiHosts: ['127.0.0.1'],
    allowedAcpHosts: ['127.0.0.1'],
    allowInsecureLoopback: true,
    accessTokenEnv: 'TEST_WB_TOKEN',
    refreshTokenEnv: '',
    clientId: '',
    pollIntervalMs: 10,
    retryBaseDelayMs: 5,
    retryMaxDelayMs: 50,
    requestTimeoutMs: 1000,
    startupTimeoutMs: 1000,
    terminalGraceMs: 40,
    disposeGraceMs: 300,
    taskTimeoutMs: 5000,
    ...overrides,
  });
}

function setupProvider(config, { env = {}, providerEvents = [] } = {}) {
  const events = [];
  const ctx = {
    emit(name, event) { events.push({ name, event }); },
    logger: { warn() {} },
  };
  const provider = createWorkBuddyProvider(ctx, config, {
    env: { TEST_WB_TOKEN: 'access-1', ...env },
    onState: (event) => providerEvents.push(event),
    random: () => 1,
  });
  return { provider, events };
}

function startInput(text = 'Say hello', extra = {}) {
  return {
    prompt: [{ type: 'text', text }],
    parent: { id: 'parent-session-1' },
    cwd: '/workspace',
    label: 'greeting',
    signal: new AbortController().signal,
    ...extra,
  };
}

test('cloud: happy path dispatches once, denies permission by default, and returns the answer', async () => {
  const mock = await createMockWorkBuddy({ sendPermission: true, chunks: ['Hello ', 'world'] });
  try {
    const config = cloudConfig(mock);
    const providerEvents = [];
    const { provider, events } = setupProvider(config, { providerEvents });
    const run = await provider.start(startInput('Say hello'));
    assert.equal(typeof run.id, 'string');
    const result = await run.result;
    await run.dispose();

    assert.equal(result.stopReason, 'completed');
    assert.deepEqual(result.output, [{ type: 'text', text: 'Hello world' }]);
    assert.equal(result.diagnostic, undefined);
    assert.equal(mock.state.promptCount, 1);
    assert.equal(mock.state.promptPosts, 1);
    assert.equal(mock.state.createRequests.length, 1);

    const sent = mock.state.createRequests[0];
    assert.match(sent.prompt, /"protocol": "dsh-workbuddy\/v1"/);
    assert.match(sent.prompt, /"sessionId": "parent-session-1"/);
    assert.match(sent.prompt, /"prompt": "Say hello"/);
    assert.match(sent.name, /^dsh: greeting/);

    assert.equal(mock.state.permissionResponses.length, 1);
    assert.deepEqual(mock.state.permissionResponses[0].result, { outcome: { outcome: 'cancelled' } });
    assert.deepEqual(mock.state.permissionResponses[0].id, 'perm-1');

    const states = providerEvents.map((event) => event.state);
    for (const expected of ['creating', 'connecting', 'running', 'completed']) {
      assert.ok(states.includes(expected), `missing state ${expected}: ${states.join(',')}`);
    }
    assert.equal(providerEvents.at(-1).taskId, 'task-1');
    const serializedEvents = JSON.stringify(events) + JSON.stringify(providerEvents);
    for (const secret of ['access-1', 'acp-1']) assert.ok(!serializedEvents.includes(secret));
    assert.ok(events.some((entry) => entry.name === 'workbuddy/status'));
  } finally {
    await mock.close();
  }
});

test('cloud: allow_once selects the offered allow_once option and never allow_always', async () => {
  const mock = await createMockWorkBuddy({ sendPermission: true, chunks: ['ok'] });
  try {
    const config = cloudConfig(mock, { permission: 'allow_once' });
    const { provider } = setupProvider(config);
    const run = await provider.start(startInput('Approve once'));
    const result = await run.result;
    await run.dispose();
    assert.equal(result.stopReason, 'completed');
    assert.deepEqual(result.output, [{ type: 'text', text: 'ok' }]);
    assert.deepEqual(mock.state.permissionResponses[0].result, {
      outcome: { outcome: 'selected', optionId: 'allow-1' },
    });
  } finally {
    await mock.close();
  }
});

test('cloud: 401 on session/prompt refreshes the ACP token and resends the rejected prompt once', async () => {
  const mock = await createMockWorkBuddy({
    promptFirst401: true, sendPermission: false, chunks: ['after refresh'],
  });
  try {
    const config = cloudConfig(mock, { maxRetries: 2 });
    const { provider } = setupProvider(config);
    const run = await provider.start(startInput('Retry after auth expiry'));
    const result = await run.result;
    await run.dispose();

    assert.equal(result.stopReason, 'completed');
    assert.deepEqual(result.output, [{ type: 'text', text: 'after refresh' }]);
    assert.equal(mock.state.promptFirst401Sent, 1, 'first prompt must be rejected with 401');
    assert.equal(mock.state.promptPosts, 2, 'only the definitive 401 rejection is resent');
    assert.equal(mock.state.promptCount, 1, 'only one prompt is accepted and executed');
    assert.equal(mock.state.currentAcpToken, 'acp-2');
  } finally {
    await mock.close();
  }
});

test('cloud: dropped stream recovers through task status + overview without resending the prompt', async () => {
  const mock = await createMockWorkBuddy({
    dropOnFirstPrompt: true,
    sendPermission: false,
    taskStatusAfterPrompt: 'completed',
    overviewText: 'Recovered summary from overview artifact',
  });
  try {
    const config = cloudConfig(mock, { maxRetries: 2 });
    const providerEvents = [];
    const { provider } = setupProvider(config, { providerEvents });
    const run = await provider.start(startInput('Long running task'));
    const result = await run.result;
    await run.dispose();

    assert.equal(result.stopReason, 'completed');
    assert.deepEqual(result.output, [{ type: 'text', text: 'Recovered summary from overview artifact' }]);
    assert.equal(mock.state.promptCount, 1);
    assert.equal(mock.state.promptPosts, 1, 'accepted prompt must never be resent after a transport failure');
    assert.ok(mock.state.connectionSeq >= 2, 'client must open a second ACP connection');
    const states = providerEvents.map((event) => event.state);
    assert.ok(states.includes('recovering'), `missing recovering state: ${states.join(',')}`);
    assert.ok(states.includes('collecting'), `missing collecting state: ${states.join(',')}`);
    assert.equal(states.at(-1), 'completed');
  } finally {
    await mock.close();
  }
});

test('cloud: failed task settles through result with a safe diagnostic and no prompt resend', async () => {
  const mock = await createMockWorkBuddy({
    sendPermission: false, taskStatusAfterPrompt: 'failed', chunks: [],
  });
  try {
    const config = cloudConfig(mock, { maxRetries: 2 });
    const providerEvents = [];
    const { provider } = setupProvider(config, { providerEvents });
    const run = await provider.start(startInput('Task that fails remotely'));
    const result = await run.result;
    await run.dispose();

    assert.equal(result.stopReason, 'error');
    assert.deepEqual(result.output, []);
    assert.match(result.diagnostic, /^WorkBuddy run failed \(code: TASK_FAILED; stage: run\)\.$/);
    assert.ok(!result.diagnostic.includes('access-1'));
    assert.ok(!result.diagnostic.includes('acp-1'));
    assert.equal(mock.state.promptCount, 1);
    assert.equal(mock.state.promptPosts, 1);
    assert.equal(providerEvents.at(-1).state, 'failed');
    assert.equal(providerEvents.at(-1).reason, 'TASK_FAILED');
  } finally {
    await mock.close();
  }
});

test('cloud: ambiguous task creation (502) is not retried and rejects start', async () => {
  const mock = await createMockWorkBuddy({ createStatuses: [502], sendPermission: false, chunks: ['never'] });
  try {
    const config = cloudConfig(mock, { maxRetries: 3 });
    const providerEvents = [];
    const { provider } = setupProvider(config, { providerEvents });
    await assert.rejects(
      provider.start(startInput('Create me')),
      (error) => error instanceof WorkBuddyError && error.code === 'TASK_CREATE_AMBIGUOUS',
    );
    assert.equal(mock.state.createPosts, 1, 'ambiguous POST /tasks must not be retried');
    assert.equal(mock.state.promptCount, 0);
    assert.equal(providerEvents.at(-1).state, 'failed');
    assert.equal(providerEvents.at(-1).reason, 'TASK_CREATE_AMBIGUOUS');
  } finally {
    await mock.close();
  }
});

test('cloud: OAuth refresh recovers a 401 on task creation and keeps tokens out of events', async () => {
  const mock = await createMockWorkBuddy({
    createStatuses: [401], sendPermission: false, chunks: ['after oauth refresh'],
  });
  try {
    const config = cloudConfig(mock, {
      refreshTokenEnv: 'TEST_WB_REFRESH',
      clientId: 'client-1',
      clientSecretEnv: 'TEST_WB_CLIENT_SECRET',
    });
    const providerEvents = [];
    const { provider, events } = setupProvider(config, {
      env: {
        TEST_WB_TOKEN: 'access-1',
        TEST_WB_REFRESH: 'refresh-1',
        TEST_WB_CLIENT_SECRET: 'client-secret-1',
      },
      providerEvents,
    });
    const run = await provider.start(startInput('Refresh token flow'));
    const result = await run.result;
    await run.dispose();

    assert.equal(result.stopReason, 'completed');
    assert.deepEqual(result.output, [{ type: 'text', text: 'after oauth refresh' }]);
    assert.equal(mock.state.refreshCount, 1);
    assert.equal(mock.state.createPosts, 2);
    const serialized = JSON.stringify(events) + JSON.stringify(providerEvents) + JSON.stringify(result);
    for (const secret of ['access-1', 'access-2', 'refresh-1', 'refresh-2', 'client-secret-1']) {
      assert.ok(!serialized.includes(secret), `secret leaked: ${secret}`);
    }
  } finally {
    await mock.close();
  }
});

test('cloud: dispose cancels an in-flight task, is idempotent, and returns an aborted result', async () => {
  const mock = await createMockWorkBuddy({
    neverRespondToPrompt: true, sendPermission: false, chunks: [],
  });
  try {
    const config = cloudConfig(mock, { maxRetries: 2 });
    const providerEvents = [];
    const { provider } = setupProvider(config, { providerEvents });
    const run = await provider.start(startInput('Wait forever'));
    await waitFor(() => mock.state.promptCount === 1, { label: 'prompt acceptance' });

    const firstDispose = run.dispose();
    assert.equal(run.dispose(), firstDispose, 'dispose must return the same in-flight promise');
    const result = await run.result;
    await firstDispose;

    assert.equal(result.stopReason, 'aborted');
    assert.match(result.diagnostic, /cancelled/i);
    await waitFor(() => mock.state.cancelCount >= 1, { label: 'session/cancel notification' });
    assert.equal(providerEvents.at(-1).state, 'cancelled');
    assert.equal(mock.state.promptCount, 1);
  } finally {
    await mock.close();
  }
});
