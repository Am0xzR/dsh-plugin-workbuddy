import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveConfig } from '../src/config.js';
import { buildEnvelope, buildTaskPayload, renderCloudPrompt } from '../src/envelope.js';
import { WorkBuddyProvider } from '../src/provider.js';
import { WorkBuddyError } from '../src/errors.js';

const ctx = { emit() {}, logger: { warn() {} } };
const request = (label = 'task') => ({ prompt: [{ type: 'text', text: 'Do the work.' }], label });
const tick = () => new Promise((resolve) => setImmediate(resolve));

function makeTransport() {
  const pending = [];
  return {
    pending,
    async startRun({ runId }) {
      let settle;
      const result = new Promise((resolve) => { settle = resolve; });
      const done = (text = 'ok') => settle({ output: [{ type: 'text', text }], stopReason: 'completed' });
      pending.push({ runId, done, dispose: () => done('aborted') });
      return { id: runId, result, dispose: () => done('aborted') };
    },
  };
}

test('limits: maxConcurrentRuns queues extra subagents and releases slots on completion', async () => {
  const config = resolveConfig({ maxConcurrentRuns: 2, queueTimeoutMs: 5000 });
  const transport = makeTransport();
  const provider = new WorkBuddyProvider('workbuddy', config, ctx, { transport });
  const a = await provider.start(request());
  const b = await provider.start(request());
  assert.equal(transport.pending.length, 2);
  const cPromise = provider.start(request());
  await tick();
  assert.equal(transport.pending.length, 2, 'third run must wait for a slot');
  transport.pending[0].done();
  await a.result;
  const c = await cPromise;
  assert.equal(transport.pending.length, 3, 'queued run starts after a slot is released');
  transport.pending[1].done();
  transport.pending[2].done();
  await Promise.all([b.result, c.result]);
});

test('limits: queued run times out or aborts without consuming a concurrency slot', async () => {
  const config = resolveConfig({ maxConcurrentRuns: 1, queueTimeoutMs: 20 });
  const transport = makeTransport();
  const provider = new WorkBuddyProvider('workbuddy', config, ctx, { transport });
  const a = await provider.start(request());
  await assert.rejects(() => provider.start(request()), (error) => error instanceof WorkBuddyError && error.code === 'QUEUE_TIMEOUT');
  const controller = new AbortController();
  const aborted = provider.start({ ...request(), signal: controller.signal });
  await tick();
  controller.abort();
  await assert.rejects(() => aborted, (error) => error instanceof WorkBuddyError && error.code === 'ABORTED');
  transport.pending[0].done();
  await a.result;
  const b = await provider.start(request());
  assert.equal(transport.pending.length, 2);
  transport.pending[1].done();
  await b.result;
});

test('limits: maxTotalRuns rejects further calls and failed starts refund the budget', async () => {
  const config = resolveConfig({ maxConcurrentRuns: 0, maxTotalRuns: 1 });
  const transport = makeTransport();
  const provider = new WorkBuddyProvider('workbuddy', config, ctx, { transport });
  const a = await provider.start(request());
  await assert.rejects(() => provider.start(request()), (error) => error instanceof WorkBuddyError && error.code === 'SUBAGENT_LIMIT_REACHED');
  transport.pending[0].done();
  await a.result;

  let fail = true;
  const flaky = {
    async startRun({ runId }) {
      if (fail) throw new WorkBuddyError('TASK_CREATE_FAILED', 'failed', { stage: 'create' });
      return makeTransport().startRun({ runId });
    },
  };
  const retryProvider = new WorkBuddyProvider('workbuddy', config, ctx, { transport: flaky });
  await assert.rejects(() => retryProvider.start(request()), (error) => error.code === 'TASK_CREATE_FAILED');
  fail = false;
  const b = await retryProvider.start(request());
  assert.equal(b.id.length > 0, true);
});

test('model: defaults, per-call label override and allowedModels whitelist', () => {
  const base = resolveConfig({});
  assert.equal(buildEnvelope(request(), base, { runId: 'r1' }).model, undefined);

  const configured = resolveConfig({ model: 'GLM-5.3', allowedModels: ['GLM-5.3', 'DeepSeek-V4'] });
  const env = buildEnvelope(request(), configured, { runId: 'r2' });
  assert.equal(env.model, 'GLM-5.3');
  assert.match(renderCloudPrompt(env), /Use the WorkBuddy model "GLM-5\.3"/);

  const overridden = buildTaskPayload(request('[model:DeepSeek-V4] 整理季度数据'), configured, { runId: 'r3' });
  assert.equal(overridden.envelope.model, 'DeepSeek-V4');
  assert.equal(overridden.envelope.task.label, '整理季度数据');
  assert.ok(!overridden.taskName.includes('[model:'));
  assert.match(overridden.cloudPrompt, /Use the WorkBuddy model "DeepSeek-V4"/);

  const viaOptions = buildEnvelope({
    ...request('[model:DeepSeek-V4] task'),
    agentOptions: { model: 'GLM-5.3' },
  }, configured, { runId: 'r4' });
  assert.equal(viaOptions.model, 'GLM-5.3');

  assert.throws(() => buildEnvelope(request('[model:NotAllowed] task'), configured, { runId: 'r5' }),
    (error) => error instanceof WorkBuddyError && error.code === 'MODEL_NOT_ALLOWED');
  assert.throws(() => buildEnvelope({ ...request(), model: 'bad model' }, base, { runId: 'r6' }),
    (error) => error instanceof WorkBuddyError && error.code === 'MODEL_INVALID');
});
