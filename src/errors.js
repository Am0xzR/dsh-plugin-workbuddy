/**
 * Closed-set error type for the WorkBuddy provider. Messages are safe to show
 * to a model: they contain only provider-owned codes, stages and HTTP status.
 */
export class WorkBuddyError extends Error {
  constructor(code, message, details = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = 'WorkBuddyError';
    this.code = code;
    this.stage = details.stage ?? 'run';
    this.retryable = details.retryable === true;
    this.safeToRetry = details.safeToRetry === true;
    this.httpStatus = details.httpStatus;
    this.retryAfterMs = details.retryAfterMs;
  }
}

function safeToken(value, fallback, maxLength) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(value)) return fallback;
  return value.slice(0, maxLength);
}

export function isAbortError(error) {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

export function abortError() {
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

export function asWorkBuddyError(error, { stage = 'run', code = 'INTERNAL', message } = {}) {
  if (error instanceof WorkBuddyError) return error;
  return new WorkBuddyError(code, message ?? `WorkBuddy run failed (code: ${code}; stage: ${stage}).`, {
    stage,
    cause: error,
  });
}

export function errorCode(error) {
  return error instanceof WorkBuddyError ? error.code : 'INTERNAL';
}

/** Fixed, model-safe failure line. Never includes remote messages, prompts or secrets. */
export function safeDiagnostic(error, fallbackStage = 'run') {
  const known = error instanceof WorkBuddyError;
  const code = known ? safeToken(error.code, 'INTERNAL', 48) : 'INTERNAL';
  const stage = known ? safeToken(error.stage, fallbackStage, 32) : fallbackStage;
  const http = known && Number.isInteger(error.httpStatus) ? `; http status: ${error.httpStatus}` : '';
  return `WorkBuddy run failed (code: ${code}; stage: ${stage}${http}).`;
}
