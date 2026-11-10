/**
 * One browser action, one optional readiness wait, then one read-only sync.
 * A proven no-effect failure also refreshes state for replanning, but the
 * command never performs a business sequence and never replays an action.
 */

import { BskRpcError, BskUsageError } from '../errors.js';
import { METHODS } from '../methods.js';
import type { Method } from '../methods.js';
import type { ControlPolicy, CooperateParams, CooperateResult } from '../protocol.js';
import { BskCommandExit } from './outcome.js';
import type { BskCaller, StepAction, StepArgs } from './types.js';
import { waitForElement } from './waits.js';

const DEFAULT_ACTION_TIMEOUT_MS = 30_000;
const DEFAULT_WAIT_TIMEOUT_MS = 5_000;
const REJECTED_PARAM_KEYS = new Set([
  'session_id',
  'tab_id',
  'context_id',
  'depends_on',
  'expect',
  'observation_id',
]);

const ACTION_METHODS: Record<StepAction, Method> = {
  click: METHODS.toolClick,
  press: METHODS.toolPress,
  fill: METHODS.toolFill,
  hover: METHODS.toolHover,
  select: METHODS.toolSelect,
  drag: METHODS.toolDrag,
  'scroll-to': METHODS.toolScrollTo,
  wheel: METHODS.toolWheel,
  navigate: METHODS.toolNavigate,
};

const ACTION_KEYS: Record<StepAction, ReadonlySet<string>> = {
  click: new Set([
    'ref', 'selector', 'capture_id', 'image_x', 'image_y', 'button',
    'click_count', 'modifiers', 'timeout_ms',
  ]),
  press: new Set(['key', 'ref', 'selector', 'modifiers', 'hold_ms', 'timeout_ms']),
  fill: new Set(['ref', 'selector', 'value', 'clear_before', 'timeout_ms']),
  hover: new Set(['ref', 'selector', 'modifiers', 'settle_ms', 'timeout_ms']),
  select: new Set(['ref', 'selector', 'values', 'timeout_ms']),
  drag: new Set([
    'source', 'target', 'delta', 'mode', 'button', 'modifiers', 'hold_ms',
    'duration_ms', 'timeout_ms',
  ]),
  'scroll-to': new Set(['ref', 'selector', 'timeout_ms']),
  wheel: new Set(['ref', 'selector', 'delta_x', 'delta_y', 'modifiers', 'timeout_ms']),
  navigate: new Set(['url', 'wait_until', 'timeout_ms']),
};

function targetPair(params: Record<string, unknown>, required: boolean): void {
  const count = ['ref', 'selector'].filter((key) => params[key] !== undefined).length;
  if ((required && count !== 1) || (!required && count > 1)) {
    throw new BskUsageError(
      required
        ? 'action requires exactly one ref or selector'
        : 'action accepts at most one ref or selector',
    );
  }
  for (const key of ['ref', 'selector']) {
    const value = params[key];
    if (value !== undefined && (typeof value !== 'string' || value.trim().length === 0)) {
      throw new BskUsageError(`${key} must be a nonempty string`);
    }
  }
}

function validateDrag(params: Record<string, unknown>): void {
  const source = params.source;
  if (typeof source !== 'object' || source === null || Array.isArray(source)) {
    throw new BskUsageError('drag source must be an object');
  }
  targetPair(source as Record<string, unknown>, true);
  if ((params.target === undefined) === (params.delta === undefined)) {
    throw new BskUsageError('drag requires exactly one target or delta');
  }
  if (params.target !== undefined) {
    if (typeof params.target !== 'object' || params.target === null || Array.isArray(params.target)) {
      throw new BskUsageError('drag target must be an object');
    }
    targetPair(params.target as Record<string, unknown>, true);
  }
  if (params.mode !== undefined && !['press-move-release', 'click-move-click'].includes(String(params.mode))) {
    throw new BskUsageError('drag mode must be press-move-release or click-move-click');
  }
}

function validateAction(action: StepAction, input: Record<string, unknown>): void {
  for (const key of Object.keys(input)) {
    if (!ACTION_KEYS[action].has(key)) {
      throw new BskUsageError(`unknown ${action} action parameter: ${key}`);
    }
  }
  if (input.timeout_ms !== undefined) {
    const value = input.timeout_ms;
    if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 30_000) {
      throw new BskUsageError('action timeout_ms must be 1..=30000');
    }
  }
  switch (action) {
    case 'click':
      if (input.capture_id === undefined) targetPair(input, true);
      else if (input.image_x === undefined || input.image_y === undefined) {
        throw new BskUsageError('capture click requires image_x and image_y');
      }
      break;
    case 'press':
      if (typeof input.key !== 'string' || input.key.length === 0) {
        throw new BskUsageError('press requires a nonempty key');
      }
      targetPair(input, false);
      break;
    case 'fill':
      if (typeof input.value !== 'string') throw new BskUsageError('fill requires value');
      targetPair(input, true);
      break;
    case 'hover':
    case 'scroll-to':
      targetPair(input, true);
      break;
    case 'select':
      targetPair(input, true);
      if (!Array.isArray(input.values) || input.values.length === 0) {
        throw new BskUsageError('select requires a nonempty values array');
      }
      break;
    case 'drag':
      validateDrag(input);
      break;
    case 'wheel':
      targetPair(input, false);
      if (
        (input.delta_x === undefined || input.delta_x === 0)
        && (input.delta_y === undefined || input.delta_y === 0)
      ) {
        throw new BskUsageError('wheel requires a non-zero delta_x or delta_y');
      }
      break;
    case 'navigate':
      if (typeof input.url !== 'string' || input.url.length === 0) {
        throw new BskUsageError('navigate requires url');
      }
      break;
  }
}

export function prepareStep(args: StepArgs): { method: Method; params: Record<string, unknown> } {
  if (!(args.action in ACTION_METHODS)) {
    throw new BskUsageError('unsupported step action');
  }
  if (args.untilVisible !== undefined && args.untilVisible.trim().length === 0) {
    throw new BskUsageError('--until-visible must not be empty');
  }
  const waitTimeoutMs = args.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  if (!Number.isInteger(waitTimeoutMs) || waitTimeoutMs < 1 || waitTimeoutMs > 25_000) {
    throw new BskUsageError('--wait-timeout-ms must be in 1..=25000');
  }
  for (const key of REJECTED_PARAM_KEYS) {
    if (Object.hasOwn(args.params, key)) {
      throw new BskUsageError(`${key} must be supplied with CLI flags, not --params`);
    }
  }
  validateAction(args.action, args.params);
  return {
    method: ACTION_METHODS[args.action],
    params: {
      ...args.params,
      session_id: args.sessionId,
      ...(args.tabId === undefined ? {} : { tab_id: args.tabId }),
    },
  };
}

function failure(error: unknown): Record<string, unknown> {
  if (error instanceof BskRpcError) {
    return {
      message: error.message,
      code: error.code,
      ...(error.data === undefined ? {} : { data: error.data }),
      exit_code: error.code === 'cancelled' ? 130 : 1,
    };
  }
  return {
    message: error instanceof Error ? error.message : String(error),
    exit_code: 1,
  };
}

function exitCodeFor(error: unknown): number {
  return error instanceof BskRpcError && error.code === 'cancelled' ? 130 : 1;
}

function noEffect(error: unknown): boolean {
  if (!(error instanceof BskRpcError)) return false;
  if (error.code === 'cancelled' || error.code === 'user_aborted') return false;
  const data = error.data;
  return (
    typeof data === 'object' &&
    data !== null &&
    !Array.isArray(data) &&
    (data as Record<string, unknown>).effect_state === 'none'
  );
}

function verifyPolicy(reply: CooperateResult, policy: ControlPolicy): void {
  if (reply.context_id === undefined) return;
  if (policy === 'target' && reply.control_policy !== 'target') {
    throw new BskRpcError({
      code: 'unsupported',
      message: 'Control policy was not acknowledged; update the extension and retry',
      data: { reason: 'unsupported_feature', requested_policy: policy },
    });
  }
  if (
    policy === 'auto'
    && reply.control_policy !== 'strict'
    && reply.control_policy !== 'target'
  ) {
    throw new BskRpcError({
      code: 'unsupported',
      message: 'Control policy was not acknowledged; update the extension and retry',
      data: { reason: 'unsupported_feature', requested_policy: policy },
    });
  }
}

async function syncState(
  client: BskCaller,
  args: StepArgs,
  tabId: number | undefined,
): Promise<CooperateResult> {
  const policy = args.policy ?? 'auto';
  const reply = await client.call<CooperateResult>(
    METHODS.toolCooperate,
    {
      control_policy: policy,
      session_id: args.sessionId,
      action: 'sync',
      ...(tabId === undefined ? {} : { tab_id: tabId }),
      timeout_ms: 1_000,
    } satisfies CooperateParams,
    { timeoutMs: 35_000 },
  );
  verifyPolicy(reply, policy);
  return reply;
}

export async function step(client: BskCaller, args: StepArgs): Promise<BskCommandExit> {
  const prepared = prepareStep(args);
  const started = Date.now();
  let actionResult: Record<string, unknown>;
  try {
    actionResult = await client.call<Record<string, unknown>>(
      prepared.method,
      prepared.params,
      {
        timeoutMs: typeof prepared.params.timeout_ms === 'number'
          ? prepared.params.timeout_ms + 15_000
          : DEFAULT_ACTION_TIMEOUT_MS + 15_000,
      },
    );
  } catch (error) {
    const result: Record<string, unknown> = {
      ok: false,
      phase: 'action',
      action: { error: failure(error) },
      action_replayed: false,
      rpc_calls: 1,
      elapsed_ms: Date.now() - started,
    };
    // A refusal proven not to have dispatched leaves the old refs stale after
    // navigation. Refresh once so the caller can replan without a separate
    // cooperate command. Never repeat the failed action here.
    if (noEffect(error)) {
      result.rpc_calls = 2;
      try {
        result.post = await syncState(client, args, args.tabId);
      } catch (syncError) {
        result.post_error = failure(syncError);
      }
      result.elapsed_ms = Date.now() - started;
    }
    return new BskCommandExit(result, exitCodeFor(error));
  }
  const actionMs = Date.now() - started;
  const tabId = typeof actionResult.tab_id === 'number' ? actionResult.tab_id : args.tabId;
  let exitCode = args.action === 'navigate' && actionResult.reached === 'timeout' ? 1 : 0;
  let rpcCalls = 1;
  const result: Record<string, unknown> = {
    ok: false,
    action: { result: actionResult },
    action_replayed: false,
  };

  if (args.untilVisible !== undefined) {
    rpcCalls += 1;
    try {
      const readiness = await waitForElement(client, {
        sessionId: args.sessionId,
        tabId,
        selector: args.untilVisible,
        state: 'visible',
        timeoutMs: args.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
        pollMs: 100,
      });
      result.readiness = readiness;
      if (!readiness.satisfied) exitCode = Math.max(exitCode, 1);
    } catch (error) {
      result.readiness = { error: failure(error) };
      exitCode = Math.max(exitCode, exitCodeFor(error));
      if (exitCodeFor(error) === 130) {
        result.phase = 'readiness';
        result.rpc_calls = rpcCalls;
        result.elapsed_ms = Date.now() - started;
        return new BskCommandExit(result, exitCode);
      }
    }
  } else {
    result.readiness = { requested: false };
  }
  const readinessMs = Date.now() - started - actionMs;

  rpcCalls += 1;
  try {
    const post = await syncState(client, args, tabId);
    result.post = post;
    if (post.context_id === undefined) exitCode = Math.max(exitCode, 1);
  } catch (error) {
    result.post_error = failure(error);
    exitCode = Math.max(exitCode, exitCodeFor(error));
  }
  const totalMs = Date.now() - started;
  result.phase = exitCode === 0 ? 'observed' : 'needs_attention';
  result.ok = exitCode === 0;
  result.rpc_calls = rpcCalls;
  result.timing_ms = {
    action: actionMs,
    readiness: readinessMs,
    sync: Math.max(0, totalMs - actionMs - readinessMs),
    total: totalMs,
  };
  return new BskCommandExit(result, exitCode);
}
