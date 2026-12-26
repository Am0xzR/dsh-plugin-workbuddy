import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as plugin from '../src/index.js';
import { resolveConfig } from '../src/config.js';
import { buildEnvelope, buildTaskPayload, extractPromptText, renderCloudPrompt } from '../src/envelope.js';
import { createSseParser, SseFrameTooLargeError } from '../src/sse.js';
import { computeDelay, withRetry } from '../src/retry.js';
import { appendUtf8, truncateUtf8 } from '../src/text.js';

test('plugin entry: exports the Cordis contract and registers one provider', () => {
  const registered = [];
  const ctx = {
    subagents: { registerProvider(provider) { registered.push(provider); } },
    emit() {},
    logger: { warn() {} },
  };
  plugin.apply(ctx, { transport: 'command', command: process.execPath });
  assert.equal(plugin.name, 'subagent-workbuddy');
  assert.deepEqual(plugin.inject, ['subagents']);
  assert.equal(registered.length, 1);
  const provider = registered[0];
  assert.equal(provider.name, 'workbuddy');
  assert.deepEqual(provider.capabilities, { agentOptions: false, agentPreset: false, depthLimit: false });
  assert.equal(provider.inheritsParentContext, false);
  assert.equal(plugin.WORKBUDDY_STATUS_EVENT, 'workbuddy/status');
});

test('plugin entry: apply rejects invalid configuration at load time', () => {
  const ctx = { subagents: { registerProvider() { throw new Error('must not register'); } }, emit() {}, logger: { warn() {} } };
  assert.throws(() => plugin.apply(ctx, { transport: 'command' }), (error) => error.code === 'CONFIG_INVALID');
  assert.throws(() => plugin.apply(ctx, { permission: 'allow_always' }), (error) => error.code === 'CONFIG_INVALID');
});

test('bundle patch: wires provider and tool rows with matching names and no secrets', async () => {
  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  assert.match(patch, /id: subagent-workbuddy/);
  assert.match(patch, /name: dsh-plugin-workbuddy-agent/);
  assert.match(patch, /providerName: workbuddy/);
  assert.match(patch, /id: tool-subagent-workbuddy/);
  assert.match(patch, /name: '@deepseek-ai\\/dsh-tool-subagent'/);
  assert.match(patch, /toolName: workbuddy/);
  assert.match(patch, /maxDepth: provider-managed/);
  assert.match(patch, /accessTokenEnv: WORKBUDDY_ACCESS_TOKEN/);
  assert.ok(!/sk-[A-Za-z0-9]/.test(patch), 'no literal tokens in the patch');
});

test('envelope: carries explicit prompt and metadata only, never parent history', () => {
  const config = resolveConfig({});
  const envelope = buildEnvelope({
    prompt: [{ type: 'text', text: 'Summarize the design.' }],
    parent: { id: 'parent-1', secretHistory: ['DO NOT SEND'] },
    cwd: '/work/project',
    label: '  design\nsummary  ',
  }, config, { runId: 'run-1', now: new Date('2026-12-26T00:00:00.000Z') });
  assert.deepEqual(envelope, {
    protocol: 'dsh-workbuddy/v1',
    taskId: 'run-1',
    createdAt: '2026-12-26T00:00:00.000Z',
    task: { label: 'design summary', prompt: 'Summarize the design.' },
    parent: { sessionId: 'parent-1', cwd: '/work/project' },
    context: {
      mode: 'explicit',
      inheritedTranscript: false,
      note: 'The parent conversation is not shared. Use only this envelope and the task prompt.',
    },
    policy: { toolApproval: 'deny', followUp: false, outputFormat: 'plain_text' },
    limits: { maxOutputBytes: 1048576 },
  });
  const cloudPrompt = renderCloudPrompt(envelope);
  assert.ok(cloudPrompt.includes('<dsh-workbuddy-task>'));
  assert.ok(cloudPrompt.includes('"protocol": "dsh-workbuddy/v1"'));
  assert.ok(!JSON.stringify(envelope).includes('DO NOT SEND'));
  assert.ok(!JSON.stringify(envelope).includes('secretHistory'));
});

test('envelope: rejects empty, non-text and oversize prompts', () => {
  const config = resolveConfig({ maxPromptBytes: 256 });
  assert.throws(() => extractPromptText([{ type: 'text', text: '  ' }]), (e) => e.code === 'PROMPT_EMPTY');
  assert.throws(() => extractPromptText([{ type: 'image', data: 'x' }]), (e) => e.code === 'PROMPT_UNSUPPORTED');
  assert.throws(
    () => buildTaskPayload({ prompt: [{ type: 'text', text: 'x'.repeat(500) }], parent: { id: 'p' }, cwd: '/w', label: 'big' }, config, { runId: 'r' }),
    (e) => e.code === 'PROMPT_TOO_LARGE',
  );
});

test('sse: parses split chunks, CRLF, comments and multi-line data', () => {
  const events = [];
  const parser = createSseParser({ onData: (data) => events.push(data) });
  parser.push(': keepalive\r\n\r\ndata: {"a":');
  parser.push('1}\r\n\r\nevent: ignored\nid: 7\ndata: line1\ndata: line2\n\n');
  parser.end();
  assert.deepEqual(events, ['{"a":1}', 'line1\nline2']);
});

test('sse: enforces the per-frame byte limit', () => {
  const parser = createSseParser({ onData() {}, maxFrameBytes: 32 });
  assert.throws(() => parser.push(`data: ${'x'.repeat(64)}\n\n`), SseFrameTooLargeError);
});

test('retry: exponential backoff with cap, jitter and Retry-After flooring', () => {
  const opts = { baseDelayMs: 100, maxDelayMs: 250 };
  assert.equal(computeDelay(1, opts, () => 1), 100);
  assert.equal(computeDelay(2, opts, () => 1), 200);
  assert.equal(computeDelay(3, opts, () => 1), 250, 'cap applies');
  assert.equal(computeDelay(1, opts, () => 0), 50, 'jitter never goes below half');
  assert.equal(computeDelay(1, opts, () => 0, 180), 180, 'Retry-After is honored');
  assert.equal(computeDelay(1, opts, () => 0, 9999), 250, 'Retry-After is capped');
});

test('retry: retries only eligible failures and stops at maxRetries', async () => {
  const sleeps = [];
  const sleepFn = async (ms) => { sleeps.push(ms); };
  let calls = 0;
  const value = await withRetry(async () => {
    calls += 1;
    if (calls < 3) throw Object.assign(new Error('transient'), { transient: true });
    return 'ok';
  }, {
    maxRetries: 3, baseDelayMs: 10, maxDelayMs: 100, retryIf: (error) => error.transient === true,
    sleepFn, random: () => 1,
  });
  assert.equal(value, 'ok');
  assert.deepEqual(sleeps, [10, 20]);

  let attempts = 0;
  await assert.rejects(withRetry(async () => {
    attempts += 1;
    throw Object.assign(new Error('permanent'), { transient: false });
  }, {
    maxRetries: 5, baseDelayMs: 10, maxDelayMs: 100, retryIf: (error) => error.transient === true, sleepFn, random: () => 1,
  }), /permanent/);
  assert.equal(attempts, 1, 'non-retryable error must not be retried');

  let capped = 0;
  await assert.rejects(withRetry(async () => {
    capped += 1;
    throw Object.assign(new Error('still transient'), { transient: true });
  }, {
    maxRetries: 2, baseDelayMs: 10, maxDelayMs: 100, retryIf: (error) => error.transient === true, sleepFn, random: () => 1,
  }), /still transient/);
  assert.equal(capped, 3, 'first attempt + two retries');
});

test('text: UTF-8 truncation never splits a multi-byte character', () => {
  const full = truncateUtf8('你好世界', 7);
  assert.equal(full.truncated, true);
  assert.equal(full.text, '你好');
  assert.equal(full.bytes, 6);
  const appended = appendUtf8(6, '世界', 10);
  assert.equal(appended.text, '世');
  assert.equal(appended.truncated, true);
  const blocked = appendUtf8(10, 'more', 10);
  assert.deepEqual(blocked, { text: '', appendedBytes: 0, truncated: true });
});
