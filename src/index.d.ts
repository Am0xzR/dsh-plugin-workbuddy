import type { Context } from '@deepseek-ai/cordis';
import type { SubagentProvider, SubagentResult, SubagentRun } from '@deepseek-ai/dsh-subagent';

export type WorkBuddyTransport = 'cloud' | 'command';
export type WorkBuddyPermission = 'deny' | 'allow_once';

export interface Config {
  providerName?: string;
  transport?: WorkBuddyTransport;
  permission?: WorkBuddyPermission;
  maxPromptBytes?: number;
  maxOutputBytes?: number;
  taskTimeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  disposeGraceMs?: number;
  commandEnvPassthrough?: string[];
  apiBaseUrl?: string;
  allowedApiHosts?: string[];
  allowedAcpHosts?: string[];
  allowInsecureLoopback?: boolean;
  accessTokenEnv?: string;
  refreshTokenEnv?: string;
  clientId?: string;
  clientSecretEnv?: string;
  remoteCwd?: string;
  taskNamePrefix?: string;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
  startupTimeoutMs?: number;
  terminalGraceMs?: number;
  maxResponseBytes?: number;
  command?: string;
  commandArgs?: string[];
  commandShell?: boolean;
  commandMaxStdoutBytes?: number;
}

export interface WorkBuddyStatusEvent {
  readonly runId: string;
  readonly taskId: string | null;
  readonly transport: WorkBuddyTransport;
  readonly state: 'creating' | 'connecting' | 'running' | 'recovering' | 'collecting' | 'completed' | 'failed' | 'cancelled' | 'timed_out';
  readonly attempt: number;
  readonly reason?: string;
  readonly at: string;
}

export const name: 'subagent-workbuddy';
export const inject: readonly ['subagents'];
export const Config: unknown;
export const WORKBUDDY_STATUS_EVENT: 'workbuddy/status';
export const WORKBUDDY_DEFAULTS: Readonly<Required<Config>>;

export function apply(ctx: Context, config?: Config): void;
export function resolveConfig(input?: Config): Readonly<Required<Config>>;

export class WorkBuddyError extends Error {
  readonly code: string;
  readonly stage: string;
  readonly retryable: boolean;
  readonly safeToRetry: boolean;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;
  constructor(code: string, message: string, details?: Record<string, unknown>);
}

export class WorkBuddyProvider implements SubagentProvider {
  readonly name: string;
  readonly capabilities: { readonly agentOptions: false; readonly agentPreset: false; readonly depthLimit: false };
  readonly inheritsParentContext: false;
  constructor(name: string, config: Readonly<Required<Config>>, ctx: Context, deps?: Record<string, unknown>);
  start(request: Parameters<NonNullable<SubagentProvider['start']>>[0]): Promise<SubagentRun>;
}

export function createWorkBuddyProvider(
  ctx: Context,
  config: Readonly<Required<Config>>,
  deps?: Record<string, unknown>,
): WorkBuddyProvider;
