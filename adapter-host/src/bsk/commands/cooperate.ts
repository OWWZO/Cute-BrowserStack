/** Shared-tab cooperation and explicit action-context synchronization. */

import { BskUsageError } from '../errors.js';
import { METHODS } from '../methods.js';
import type { CooperateParams, CooperateResult } from '../protocol.js';
import type { BskCaller, CooperateArgs } from './types.js';

export async function cooperate(
  client: BskCaller,
  args: CooperateArgs,
): Promise<CooperateResult> {
  if (!['enable', 'status', 'sync', 'wait'].includes(args.action)) {
    throw new BskUsageError('cooperate action must be enable, status, sync, or wait');
  }
  if (args.policy !== undefined && args.action !== 'sync' && args.action !== 'enable') {
    throw new BskUsageError('--policy requires cooperate sync or enable');
  }
  if (
    args.timeoutMs !== undefined
    && (!Number.isInteger(args.timeoutMs) || args.timeoutMs < 0 || args.timeoutMs > 25_000)
  ) {
    throw new BskUsageError('--timeout-ms must be in 0..=25000');
  }
  if (
    args.maxTokens !== undefined
    && (!Number.isInteger(args.maxTokens) || args.maxTokens < 1)
  ) {
    throw new BskUsageError('--max-tokens must be a positive integer');
  }
  const params: CooperateParams = {
    ...(args.action === 'sync' || args.action === 'enable'
      ? { control_policy: args.policy ?? 'auto' }
      : {}),
    session_id: args.sessionId,
    action: args.action,
    ...(args.tabId === undefined ? {} : { tab_id: args.tabId }),
    ...(args.timeoutMs === undefined ? {} : { timeout_ms: args.timeoutMs }),
    ...(args.maxTokens === undefined ? {} : { max_tokens: args.maxTokens }),
  };
  return client.call<CooperateResult>(METHODS.toolCooperate, params, {
    timeoutMs: Math.max(35_000, (args.timeoutMs ?? 0) + 10_000),
  });
}
