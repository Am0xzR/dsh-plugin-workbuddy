import { Config, WORKBUDDY_DEFAULTS, resolveConfig } from './config.js';
import { createWorkBuddyProvider } from './provider.js';

/** Cordis plugin name. */
export const name = 'subagent-workbuddy';
/** Required harness service: the named subagent provider registry. */
export const inject = ['subagents'];
/** Schemastery schema used by the loader. */
export { Config };

/**
 * Register the WorkBuddy provider on `ctx.subagents`. Registration is scoped
 * to this plugin's fiber: unloading the plugin blocks new starts and does not
 * revoke runs already returned to their callers.
 */
export function apply(ctx, config) {
  const resolved = resolveConfig(config);
  ctx.subagents.registerProvider(createWorkBuddyProvider(ctx, resolved));
}

export { WorkBuddyProvider, createWorkBuddyProvider } from './provider.js';
export { WorkBuddyError } from './errors.js';
export { resolveConfig, WORKBUDDY_DEFAULTS };
export const WORKBUDDY_STATUS_EVENT = 'workbuddy/status';
