/**
 * `bsk wait-for-navigation` / `bsk wait-for-element` / `bsk wait-ms`.
 * Mirrors `crates/bsk-cli/src/cli/waits.rs`.
 */

import { BskUsageError } from '../errors.js';
import { METHODS } from '../methods.js';
import type {
  ElementState,
  WaitForNavigationParams,
  WaitForNavigationResult,
  WaitForElementParams,
  WaitForElementResult,
  WaitMsParams,
  WaitMsResult,
} from '../protocol.js';
import { splitTarget } from './args.js';
import type {
  BskCaller,
  WaitForElementArgs,
  WaitForNavigationArgs,
  WaitMsArgs,
} from './types.js';

const WAIT_NAVIGATION_TIMEOUT_MS = 30_000;
const WAIT_ELEMENT_TIMEOUT_MS = 10_000;
const WAIT_ELEMENT_POLL_MS = 100;

export async function waitForNavigation(
  client: BskCaller,
  args: WaitForNavigationArgs,
): Promise<WaitForNavigationResult> {
  const timeoutMs = args.timeoutMs ?? WAIT_NAVIGATION_TIMEOUT_MS;
  const params: WaitForNavigationParams = {
    session_id: args.sessionId,
    ...(args.tabId === undefined ? {} : { tab_id: args.tabId }),
    wait_until: args.waitUntil ?? 'load',
    timeout_ms: timeoutMs,
  };
  return client.call<WaitForNavigationResult>(METHODS.toolWaitForNavigation, params, {
    timeoutMs,
  });
}

export async function waitMs(client: BskCaller, args: WaitMsArgs): Promise<WaitMsResult> {
  const params: WaitMsParams = { duration_ms: args.durationMs };
  // The daemon sleeps for the requested duration; give the call 15s of slack
  // so a long wait is not cut off by the client timeout.
  return client.call<WaitMsResult>(METHODS.toolWaitMs, params, {
    timeoutMs: args.durationMs + 15_000,
  });
}

export async function waitForElement(
  client: BskCaller,
  args: WaitForElementArgs,
): Promise<WaitForElementResult> {
  const target = splitTarget(args.target, args.ref, args.selector);
  const state = (args.state ?? 'visible') as ElementState;
  if (!['visible', 'hidden', 'attached', 'detached'].includes(state)) {
    throw new BskUsageError('--state must be visible, hidden, attached, or detached');
  }
  const timeoutMs = args.timeoutMs ?? WAIT_ELEMENT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
    throw new BskUsageError('--timeout must be in 1ms..=5m');
  }
  const pollMs = args.pollMs ?? WAIT_ELEMENT_POLL_MS;
  if (!Number.isInteger(pollMs) || pollMs < 16 || pollMs > 2_000) {
    throw new BskUsageError('--poll-ms must be in 16..=2000');
  }
  const params: WaitForElementParams = {
    session_id: args.sessionId,
    ...(target.ref === undefined ? {} : { ref: target.ref }),
    ...(target.selector === undefined ? {} : { selector: target.selector }),
    state,
    ...(args.tabId === undefined ? {} : { tab_id: args.tabId }),
    timeout_ms: timeoutMs,
    poll_ms: pollMs,
  };
  return client.call<WaitForElementResult>(METHODS.toolWaitForElement, params, {
    timeoutMs: timeoutMs + 15_000,
  });
}
