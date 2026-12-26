import test from 'node:test';
import assert from 'node:assert/strict';
import { Config, resolveConfig } from '../src/config.js';
import { WorkBuddyError } from '../src/errors.js';
import { assertAllowedUrl, isHostAllowed, validateHostPattern } from '../src/security.js';

function configError(input) {
  return (error) => error instanceof WorkBuddyError && error.code === 'CONFIG_INVALID';
}

test('config: resolveConfig fills defaults and freezes arrays', () => {
  const config = resolveConfig({});
  assert.equal(config.providerName, 'workbuddy');
  assert.equal(config.transport, 'local');
  assert.equal(config.localCommand, '');
  assert.equal(config.localOutputFormat, 'json');
  assert.equal(config.permission, 'deny');
  assert.equal(config.accessTokenEnv, 'WORKBUDDY_ACCESS_TOKEN');
  assert.equal(config.maxRetries, 3);
  assert.ok(Object.isFrozen(config));
  assert.ok(Object.isFrozen(config.allowedAcpHosts));
  assert.deepEqual(config.allowedAcpHosts, ['*.workbuddy.cn', '*.agentos-run.net']);
});

test('config: Schemastery schema fills the same defaults as resolveConfig', () => {
  const schemaValues = Config({ transport: 'command', command: 'node' });
  const resolved = resolveConfig({ transport: 'command', command: 'node' });
  for (const key of Object.keys(resolved)) {
    assert.deepEqual(schemaValues[key], resolved[key], `default mismatch for ${key}`);
  }
});

test('config: command transport requires command; cloud transport requires an allowed HTTPS API URL', () => {
  assert.throws(() => resolveConfig({ transport: 'command' }), configError());
  assert.throws(() => resolveConfig({ transport: 'cloud', apiBaseUrl: 'http://www.workbuddy.cn/openapi/v2' }), configError());
  assert.throws(() => resolveConfig({ transport: 'cloud', apiBaseUrl: 'https://evil.example/openapi/v2' }), configError());
  assert.throws(() => resolveConfig({ transport: 'cloud', apiBaseUrl: 'https://www.workbuddy.cn/openapi/v2?x=1' }), configError());
  assert.throws(() => resolveConfig({ allowedApiHosts: ['https://www.workbuddy.cn'] }), configError());
  assert.throws(() => resolveConfig({ allowedAcpHosts: ['*'] }), configError());
  assert.throws(() => resolveConfig({ allowedAcpHosts: ['bad host'] }), configError());
  assert.equal(resolveConfig({ transport: 'local' }).transport, 'local');
  assert.throws(() => resolveConfig({ localOutputFormat: 'xml' }), configError());
});

test('config: validates ranges, enums, env names and refresh pairing', () => {
  assert.throws(() => resolveConfig({ transport: 'ftp' }), configError());
  assert.throws(() => resolveConfig({ permission: 'allow_always' }), configError());
  assert.throws(() => resolveConfig({ maxRetries: -1 }), configError());
  assert.throws(() => resolveConfig({ maxRetries: 1.5 }), configError());
  assert.throws(() => resolveConfig({ retryBaseDelayMs: 100, retryMaxDelayMs: 10 }), configError());
  assert.throws(() => resolveConfig({ accessTokenEnv: 'BAD-NAME' }), configError());
  assert.throws(() => resolveConfig({ commandEnvPassthrough: ['NOT VALID'] }), configError());
  assert.throws(() => resolveConfig({ refreshTokenEnv: 'WB_REFRESH' }), configError());
  assert.throws(() => resolveConfig({ clientId: 'client-1' }), configError());
});

test('config: validates subagent limits and model selection', () => {
  const defaults = resolveConfig({});
  assert.equal(defaults.maxConcurrentRuns, 2);
  assert.equal(defaults.maxTotalRuns, 0);
  assert.equal(defaults.queueTimeoutMs, 60000);
  assert.equal(defaults.model, '');
  assert.deepEqual(defaults.allowedModels, []);
  assert.ok(Object.isFrozen(defaults.allowedModels));

  assert.equal(resolveConfig({ maxConcurrentRuns: 0, maxTotalRuns: 5, model: 'GLM-5.3', allowedModels: ['GLM-5.3'] }).model, 'GLM-5.3');
  assert.throws(() => resolveConfig({ maxConcurrentRuns: -1 }), configError());
  assert.throws(() => resolveConfig({ maxTotalRuns: 1.5 }), configError());
  assert.throws(() => resolveConfig({ queueTimeoutMs: -1 }), configError());
  assert.throws(() => resolveConfig({ model: 'bad model' }), configError());
  assert.throws(() => resolveConfig({ model: 'GLM-5.3', allowedModels: ['DeepSeek-V4'] }), configError());
  assert.throws(() => resolveConfig({ allowedModels: ['GLM-5.3', 123] }), configError());
});

test('config: loopback HTTP is allowed only with explicit opt-in and allowlist', () => {
  const input = {
    transport: 'cloud',
    apiBaseUrl: 'http://127.0.0.1:8080/openapi/v2',
    allowedApiHosts: ['127.0.0.1'],
    allowInsecureLoopback: true,
  };
  assert.equal(resolveConfig(input).allowInsecureLoopback, true);
  assert.throws(() => resolveConfig({ ...input, allowInsecureLoopback: false }), configError());
  assert.throws(() => resolveConfig({ ...input, allowedApiHosts: ['127.0.0.2'] }), configError());
});

test('security: host allowlist supports exact hosts and strict subdomains only', () => {
  assert.equal(isHostAllowed('www.workbuddy.cn', ['www.workbuddy.cn']), true);
  assert.equal(isHostAllowed('workbuddy.cn', ['*.workbuddy.cn']), false, 'wildcard must not match the bare domain');
  assert.equal(isHostAllowed('acp.workbuddy.cn', ['*.workbuddy.cn']), true);
  assert.equal(isHostAllowed('evilworkbuddy.cn', ['*.workbuddy.cn']), false);
  assert.equal(isHostAllowed('a.b.workbuddy.cn', ['*.workbuddy.cn']), true);
  assert.equal(validateHostPattern('*.agentos-run.net'), true);
  assert.equal(validateHostPattern('*.127.0.0.1'), false);
});

test('security: sensitive URL parts and unlisted schemes are rejected before credentials are attached', () => {
  const patterns = ['api.example.com', '*.example.com'];
  assert.equal(assertAllowedUrl('https://api.example.com/v2', patterns).hostname, 'api.example.com');
  assert.throws(() => assertAllowedUrl('https://user:pass@api.example.com/v2', patterns), (e) => e.code === 'URL_NOT_ALLOWED');
  assert.throws(() => assertAllowedUrl('https://api.example.com.evil.test/v2', patterns), (e) => e.code === 'URL_NOT_ALLOWED');
  assert.throws(() => assertAllowedUrl('file:///etc/passwd', patterns), (e) => e.code === 'URL_NOT_ALLOWED');
  assert.throws(() => assertAllowedUrl('http://127.0.0.1:9000/acp', ['127.0.0.1']), (e) => e.code === 'URL_NOT_ALLOWED');
  assert.equal(assertAllowedUrl('http://127.0.0.1:9000/acp', ['127.0.0.1'], { allowInsecureLoopback: true }).port, '9000');
});
