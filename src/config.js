import Schema from '@deepseek-ai/schemastery';
import { WorkBuddyError } from './errors.js';
import { assertAllowedUrl, normalizeHostPatterns, validateHostPattern } from './security.js';

const DEFAULTS = Object.freeze({
  providerName: 'workbuddy',
  transport: 'local',
  localCommand: '',
  localOutputFormat: 'json',
  permission: 'deny',
  maxPromptBytes: 131072,
  maxOutputBytes: 1048576,
  taskTimeoutMs: 900000,
  maxConcurrentRuns: 2,
  maxTotalRuns: 0,
  queueTimeoutMs: 60000,
  model: '',
  allowedModels: [],
  maxRetries: 3,
  retryBaseDelayMs: 500,
  retryMaxDelayMs: 10000,
  disposeGraceMs: 3000,
  commandEnvPassthrough: [],
  apiBaseUrl: 'https://www.workbuddy.cn/openapi/v2',
  allowedApiHosts: ['www.workbuddy.cn', 'workbuddy.cn'],
  allowedAcpHosts: ['*.workbuddy.cn', '*.agentos-run.net'],
  allowInsecureLoopback: false,
  accessTokenEnv: 'WORKBUDDY_ACCESS_TOKEN',
  refreshTokenEnv: '',
  clientId: '',
  clientSecretEnv: 'WORKBUDDY_CLIENT_SECRET',
  remoteCwd: '/workspace',
  taskNamePrefix: 'dsh',
  pollIntervalMs: 3000,
  requestTimeoutMs: 30000,
  startupTimeoutMs: 60000,
  terminalGraceMs: 1500,
  maxResponseBytes: 4194304,
  command: '',
  commandArgs: [],
  commandShell: false,
  commandMaxStdoutBytes: 8388608,
});

const LIMITS = Object.freeze({
  maxPromptBytes: 1,
  maxOutputBytes: 1,
  taskTimeoutMs: 1000,
  maxConcurrentRuns: 0,
  maxTotalRuns: 0,
  queueTimeoutMs: 0,
  maxRetries: 0,
  retryBaseDelayMs: 0,
  retryMaxDelayMs: 0,
  disposeGraceMs: 0,
  pollIntervalMs: 10,
  requestTimeoutMs: 100,
  startupTimeoutMs: 100,
  terminalGraceMs: 0,
  maxResponseBytes: 1024,
  commandMaxStdoutBytes: 1024,
});

/** @typedef {typeof DEFAULTS} WorkBuddyConfig */

/** Schemastery schema used by the Cordis loader. Defaults mirror DEFAULTS. */
export const Config = Schema.object({
  providerName: Schema.string().min(1).default(DEFAULTS.providerName),
  transport: Schema.union(['local', 'cloud', 'command']).default(DEFAULTS.transport),
  localCommand: Schema.string().default(DEFAULTS.localCommand),
  localOutputFormat: Schema.union(['json', 'text']).default(DEFAULTS.localOutputFormat),
  permission: Schema.union(['deny', 'allow_once']).default(DEFAULTS.permission),
  maxPromptBytes: Schema.number().step(1).min(LIMITS.maxPromptBytes).default(DEFAULTS.maxPromptBytes),
  maxOutputBytes: Schema.number().step(1).min(LIMITS.maxOutputBytes).default(DEFAULTS.maxOutputBytes),
  taskTimeoutMs: Schema.number().step(1).min(LIMITS.taskTimeoutMs).default(DEFAULTS.taskTimeoutMs),
  maxConcurrentRuns: Schema.number().step(1).min(LIMITS.maxConcurrentRuns).default(DEFAULTS.maxConcurrentRuns),
  maxTotalRuns: Schema.number().step(1).min(LIMITS.maxTotalRuns).default(DEFAULTS.maxTotalRuns),
  queueTimeoutMs: Schema.number().step(1).min(LIMITS.queueTimeoutMs).default(DEFAULTS.queueTimeoutMs),
  model: Schema.string().default(DEFAULTS.model),
  allowedModels: Schema.array(Schema.string()).default(DEFAULTS.allowedModels),
  maxRetries: Schema.number().step(1).min(LIMITS.maxRetries).default(DEFAULTS.maxRetries),
  retryBaseDelayMs: Schema.number().step(1).min(LIMITS.retryBaseDelayMs).default(DEFAULTS.retryBaseDelayMs),
  retryMaxDelayMs: Schema.number().step(1).min(LIMITS.retryMaxDelayMs).default(DEFAULTS.retryMaxDelayMs),
  disposeGraceMs: Schema.number().step(1).min(LIMITS.disposeGraceMs).default(DEFAULTS.disposeGraceMs),
  commandEnvPassthrough: Schema.array(Schema.string()).default(DEFAULTS.commandEnvPassthrough),
  apiBaseUrl: Schema.string().min(1).default(DEFAULTS.apiBaseUrl),
  allowedApiHosts: Schema.array(Schema.string().min(1)).default(DEFAULTS.allowedApiHosts),
  allowedAcpHosts: Schema.array(Schema.string().min(1)).default(DEFAULTS.allowedAcpHosts),
  allowInsecureLoopback: Schema.boolean().default(DEFAULTS.allowInsecureLoopback),
  accessTokenEnv: Schema.string().default(DEFAULTS.accessTokenEnv),
  refreshTokenEnv: Schema.string().default(DEFAULTS.refreshTokenEnv),
  clientId: Schema.string().default(DEFAULTS.clientId),
  clientSecretEnv: Schema.string().default(DEFAULTS.clientSecretEnv),
  remoteCwd: Schema.string().min(1).default(DEFAULTS.remoteCwd),
  taskNamePrefix: Schema.string().min(1).default(DEFAULTS.taskNamePrefix),
  pollIntervalMs: Schema.number().step(1).min(LIMITS.pollIntervalMs).default(DEFAULTS.pollIntervalMs),
  requestTimeoutMs: Schema.number().step(1).min(LIMITS.requestTimeoutMs).default(DEFAULTS.requestTimeoutMs),
  startupTimeoutMs: Schema.number().step(1).min(LIMITS.startupTimeoutMs).default(DEFAULTS.startupTimeoutMs),
  terminalGraceMs: Schema.number().step(1).min(LIMITS.terminalGraceMs).default(DEFAULTS.terminalGraceMs),
  maxResponseBytes: Schema.number().step(1).min(LIMITS.maxResponseBytes).default(DEFAULTS.maxResponseBytes),
  command: Schema.string().default(DEFAULTS.command),
  commandArgs: Schema.array(Schema.string()).default(DEFAULTS.commandArgs),
  commandShell: Schema.boolean().default(DEFAULTS.commandShell),
  commandMaxStdoutBytes: Schema.number().step(1).min(LIMITS.commandMaxStdoutBytes).default(DEFAULTS.commandMaxStdoutBytes),
});

function invalid(field, detail) {
  return new WorkBuddyError(
    'CONFIG_INVALID',
    `Invalid WorkBuddy plugin config (code: CONFIG_INVALID; field: ${field}): ${detail}`,
    { stage: 'config' },
  );
}

function requireString(value, field, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') throw invalid(field, 'must be a string');
  if (!allowEmpty && value.trim() === '') throw invalid(field, 'must not be empty');
  return value;
}

function requireInteger(value, field, min) {
  if (!Number.isSafeInteger(value) || value < min) throw invalid(field, `must be an integer >= ${min}`);
  return value;
}

function requireStringArray(value, field) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw invalid(field, 'must be an array of strings');
  }
  return [...value];
}

function requireEnvName(value, field, { allowEmpty = false } = {}) {
  const name = requireString(value, field, { allowEmpty });
  if (name !== '' && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw invalid(field, 'must be an environment variable name');
  }
  return name;
}

function requireHosts(value, field) {
  const patterns = requireStringArray(value, field);
  if (patterns.length === 0) throw invalid(field, 'must contain at least one host');
  if (patterns.some((pattern) => !validateHostPattern(pattern))) {
    throw invalid(field, 'contains an invalid host pattern');
  }
  return Object.freeze(normalizeHostPatterns(patterns));
}

function requireBool(value, field) {
  if (typeof value !== 'boolean') throw invalid(field, 'must be a boolean');
  return value;
}

/** Strict model identifier: no prompt-injection characters, no whitespace. */
export function normalizeModelName(value) {
  if (typeof value !== 'string') return null;
  const clean = value.trim();
  if (clean === '' || clean.length > 128 || !/^[A-Za-z0-9._:/-]+$/.test(clean)) return null;
  return clean;
}

function requireModelName(value, field, { allowEmpty = false } = {}) {
  const raw = requireString(value, field, { allowEmpty });
  const clean = normalizeModelName(raw);
  if (clean === null) {
    if (allowEmpty && raw.trim() === '') return '';
    throw invalid(field, 'must be 1-128 characters of [A-Za-z0-9._:/-]');
  }
  return clean;
}

/**
 * Fill defaults and validate a complete configuration. Called by `apply()` so
 * direct callers get the same guarantees as the Cordis schema loader.
 * @param {Partial<WorkBuddyConfig>} [input]
 * @returns {Readonly<WorkBuddyConfig>}
 */
export function resolveConfig(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('config', 'must be an object');
  }
  const c = { ...DEFAULTS, ...input };

  c.providerName = requireString(c.providerName, 'providerName');
  if (!['local', 'cloud', 'command'].includes(c.transport)) throw invalid('transport', 'must be "local", "cloud" or "command"');
  c.localCommand = requireString(c.localCommand, 'localCommand', { allowEmpty: true });
  if (!['json', 'text'].includes(c.localOutputFormat)) throw invalid('localOutputFormat', 'must be "json" or "text"');
  if (!['deny', 'allow_once'].includes(c.permission)) throw invalid('permission', 'must be "deny" or "allow_once"');
  for (const field of Object.keys(LIMITS)) c[field] = requireInteger(c[field], field, LIMITS[field]);
  if (c.retryMaxDelayMs < c.retryBaseDelayMs) {
    throw invalid('retryMaxDelayMs', 'must be >= retryBaseDelayMs');
  }

  c.commandEnvPassthrough = Object.freeze(requireStringArray(c.commandEnvPassthrough, 'commandEnvPassthrough')
    .map((name) => requireEnvName(name, 'commandEnvPassthrough')));
  c.apiBaseUrl = requireString(c.apiBaseUrl, 'apiBaseUrl');
  c.allowedApiHosts = requireHosts(c.allowedApiHosts, 'allowedApiHosts');
  c.allowedAcpHosts = requireHosts(c.allowedAcpHosts, 'allowedAcpHosts');
  c.allowInsecureLoopback = requireBool(c.allowInsecureLoopback, 'allowInsecureLoopback');
  c.accessTokenEnv = requireEnvName(c.accessTokenEnv, 'accessTokenEnv');
  c.refreshTokenEnv = requireEnvName(c.refreshTokenEnv, 'refreshTokenEnv', { allowEmpty: true });
  c.clientId = requireString(c.clientId, 'clientId', { allowEmpty: true });
  c.clientSecretEnv = requireEnvName(c.clientSecretEnv, 'clientSecretEnv');
  c.remoteCwd = requireString(c.remoteCwd, 'remoteCwd');
  c.taskNamePrefix = requireString(c.taskNamePrefix, 'taskNamePrefix');
  c.model = requireModelName(c.model, 'model', { allowEmpty: true });
  c.allowedModels = Object.freeze(requireStringArray(c.allowedModels, 'allowedModels')
    .map((name, index) => requireModelName(name, `allowedModels[${index}]`)));
  if (c.model !== '' && c.allowedModels.length > 0 && !c.allowedModels.includes(c.model)) {
    throw invalid('model', 'must be one of allowedModels');
  }
  c.command = requireString(c.command, 'command', { allowEmpty: true });
  c.commandArgs = Object.freeze(requireStringArray(c.commandArgs, 'commandArgs'));
  c.commandShell = requireBool(c.commandShell, 'commandShell');

  if ((c.refreshTokenEnv === '') !== (c.clientId.trim() === '')) {
    throw invalid('clientId', 'clientId and refreshTokenEnv must be set together');
  }

  if (c.transport === 'command' && c.command.trim() === '') {
    throw invalid('command', 'is required when transport is "command"');
  }
  if (c.transport === 'cloud') {
    let url;
    try {
      url = assertAllowedUrl(c.apiBaseUrl, c.allowedApiHosts, {
        allowInsecureLoopback: c.allowInsecureLoopback,
        label: 'api',
      });
    } catch {
      throw invalid('apiBaseUrl', 'must be an HTTPS URL on an allowed API host');
    }
    if (url.search || url.hash) throw invalid('apiBaseUrl', 'must not contain a query string or fragment');
  }

  return Object.freeze(c);
}

export { DEFAULTS as WORKBUDDY_DEFAULTS };
