import { normalizeModelName } from './config.js';
import { WorkBuddyError } from './errors.js';
import { byteLength, sanitizeLabel } from './text.js';

export const ENVELOPE_PROTOCOL = 'dsh-workbuddy/v1';
const LABEL_MODEL_RE = /^\[model:([^\]]{1,128})\]\s*(.*)$/s;

/**
 * External WorkBuddy children never receive the parent transcript. The parent
 * must pass a self-contained prompt; non-text blocks are rejected rather than
 * silently dropped.
 */
export function extractPromptText(prompt) {
  if (!Array.isArray(prompt)) throw promptError('PROMPT_EMPTY', 'prompt must be an array of content blocks');
  const parts = [];
  for (const block of prompt) {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') {
      throw promptError('PROMPT_UNSUPPORTED', 'only text content blocks are supported');
    }
    parts.push(block.text);
  }
  const text = parts.join('\n');
  if (text.trim() === '') throw promptError('PROMPT_EMPTY', 'prompt is empty');
  return text;
}

function promptError(code, detail) {
  return new WorkBuddyError(code, `WorkBuddy prompt rejected (code: ${code}; detail: ${detail}).`, { stage: 'prompt' });
}

/**
 * Parse an optional per-call model selector from the DSH tool's `description`
 * (delivered as `request.label`): `[model:GLM-5.3] Do the work`.
 * An invalid selector is ignored rather than mangling the label.
 */
export function parseLabelModel(label) {
  if (typeof label !== 'string') return null;
  const match = LABEL_MODEL_RE.exec(label);
  if (!match) return null;
  const model = normalizeModelName(match[1]);
  if (model === null) return null;
  const cleanLabel = match[2].trim();
  return { model, label: cleanLabel === '' ? 'workbuddy task' : cleanLabel };
}

/**
 * Resolve the model for one run, in priority order:
 * per-call `agentOptions.model` / `request.model`, `[model:...]` label prefix,
 * then the configured default `model`. Returns null when unset (WorkBuddy picks).
 */
export function resolveModel(request, config) {
  const explicit = request?.agentOptions?.model ?? request?.model;
  const fromLabel = parseLabelModel(request?.label);
  const raw = explicit !== undefined && explicit !== null && explicit !== ''
    ? explicit
    : fromLabel?.model ?? config.model;
  if (raw === undefined || raw === null || raw === '') return null;
  const model = normalizeModelName(raw);
  if (model === null) {
    throw new WorkBuddyError(
      'MODEL_INVALID',
      'WorkBuddy model rejected (code: MODEL_INVALID; expected 1-128 characters of [A-Za-z0-9._:/-]).',
      { stage: 'prompt' },
    );
  }
  const allowed = Array.isArray(config.allowedModels) ? config.allowedModels : [];
  if (allowed.length > 0 && !allowed.includes(model)) {
    throw new WorkBuddyError(
      'MODEL_NOT_ALLOWED',
      'WorkBuddy model rejected (code: MODEL_NOT_ALLOWED; not in allowedModels).',
      { stage: 'prompt' },
    );
  }
  return model;
}

/**
 * Build the explicit, versioned task envelope sent to WorkBuddy.
 * Only metadata and the caller's prompt cross the platform boundary.
 */
export function buildEnvelope(request, config, { runId, now = new Date() } = {}) {
  const prompt = extractPromptText(request.prompt);
  const labelModel = parseLabelModel(request.label);
  const label = sanitizeLabel(labelModel ? labelModel.label : request.label, 'workbuddy task');
  const model = resolveModel(request, config);
  const parentId = request.parent && typeof request.parent.id === 'string' && request.parent.id.length > 0
    ? request.parent.id
    : 'unknown';
  const cwd = typeof request.cwd === 'string' && request.cwd.length > 0 ? request.cwd : '.';
  const envelope = {
    protocol: ENVELOPE_PROTOCOL,
    taskId: runId,
    createdAt: now.toISOString(),
    task: { label, prompt },
    parent: { sessionId: parentId, cwd },
    context: {
      mode: 'explicit',
      inheritedTranscript: false,
      note: 'The parent conversation is not shared. Use only this envelope and the task prompt.',
    },
    policy: {
      toolApproval: config.permission,
      followUp: false,
      outputFormat: 'plain_text',
    },
    limits: { maxOutputBytes: config.maxOutputBytes },
  };
  if (model !== null) envelope.model = model;
  return envelope;
}

/** Natural-language instruction plus a fenced JSON envelope for WorkBuddy cloud tasks. */
export function renderCloudPrompt(envelope) {
  const lines = [
    'You are a WorkBuddy subagent working for a DeepSeek Harness parent agent.',
    'Execute the task in the JSON envelope below. Return the final result and key evidence as plain text.',
    'Do not ask follow-up questions. If the task cannot be done, explain the limitation in the final answer.',
    'Do not reveal credentials or environment variables.',
  ];
  if (envelope.model) {
    lines.push(`Use the WorkBuddy model "${envelope.model}" for this task when available; do not modify account or billing settings.`);
  }
  lines.push('<dsh-workbuddy-task>', JSON.stringify(envelope, null, 2), '</dsh-workbuddy-task>');
  return lines.join('\n');
}

export function makeTaskName(prefix, label) {
  const cleanPrefix = sanitizeLabel(prefix, 'dsh', 24);
  const cleanLabel = sanitizeLabel(label, 'workbuddy task', 48);
  return `${cleanPrefix}: ${cleanLabel}`.slice(0, 80);
}

export function buildTaskPayload(request, config, { runId, now = new Date() } = {}) {
  const envelope = buildEnvelope(request, config, { runId, now });
  const cloudPrompt = renderCloudPrompt(envelope);
  const commandPayload = JSON.stringify(envelope);
  const sentBytes = config.transport === 'cloud' ? byteLength(cloudPrompt) : byteLength(commandPayload);
  if (sentBytes > config.maxPromptBytes) {
    throw promptError('PROMPT_TOO_LARGE', `payload is ${sentBytes} bytes; limit is ${config.maxPromptBytes} bytes`);
  }
  return {
    envelope,
    taskName: makeTaskName(config.taskNamePrefix, envelope.task.label),
    cloudPrompt,
    commandPayload,
  };
}
