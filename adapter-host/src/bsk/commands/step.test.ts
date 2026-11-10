import { describe, expect, it } from 'vitest';

import { BskRpcError, BskUsageError } from '../errors.js';
import { METHODS } from '../methods.js';
import { prepareStep, step } from './step.js';
import { RecordingCaller } from './test-support.js';

function value(result: Awaited<ReturnType<typeof step>>): Record<string, unknown> {
  return result.value as Record<string, unknown>;
}

describe('prepareStep', () => {
  it('accepts one action and rejects protocol-owned fields', () => {
    expect(prepareStep({
      sessionId: 's1',
      action: 'click',
      params: { ref: '@e1' },
      tabId: 7,
    })).toEqual({
      method: METHODS.toolClick,
      params: { ref: '@e1', session_id: 's1', tab_id: 7 },
    });
    for (const params of [
      { ref: '@e1', selector: '#a' },
      { ref: '@e1', context_id: 'ctx' },
      { ref: '@e1', unexpected: true },
      { ref: '' },
      { ref: '@e1', timeout_ms: 30_001 },
    ]) {
      expect(() => prepareStep({
        sessionId: 's1',
        action: 'click',
        params,
      })).toThrow(BskUsageError);
    }
  });

  it('supports all one-action shapes without turning step into an action list', () => {
    const cases = [
      ['click', { ref: '@e1' }],
      ['press', { key: 'Enter' }],
      ['fill', { ref: '@e1', value: 'hello' }],
      ['hover', { selector: '#menu' }],
      ['select', { ref: '@e1', values: ['a'] }],
      ['drag', { source: { ref: '@e1' }, delta: { x: 10, y: 0 } }],
      ['scroll-to', { ref: '@e1' }],
      ['wheel', { delta_y: 100 }],
      ['navigate', { url: 'https://example.test/' }],
    ] as const;
    for (const [action, params] of cases) {
      expect(prepareStep({ sessionId: 's1', action, params }).method).toBeTruthy();
    }
  });
});

describe('step', () => {
  it('runs action, readiness, and sync serially without replaying the action', async () => {
    const client = new RecordingCaller()
      .reply(METHODS.toolClick, { tab_id: 42, used_ref: '@e1' })
      .reply(METHODS.toolWaitForElement, { satisfied: true, tab_id: 42 })
      .reply(METHODS.toolCooperate, {
        context_id: 'ctx-new',
        control_policy: 'target',
        observation: { text: '@vom 1', observation_id: 'obs-new' },
      });
    const result = await step(client, {
      sessionId: 's1',
      action: 'click',
      params: { ref: '@e1' },
      untilVisible: '#details',
      waitTimeoutMs: 5_000,
      policy: 'auto',
    });
    expect(result.exitCode).toBe(0);
    expect(value(result)).toMatchObject({
      ok: true,
      phase: 'observed',
      action_replayed: false,
      rpc_calls: 3,
      post: { context_id: 'ctx-new' },
    });
    expect(client.last(METHODS.toolWaitForElement).params).toMatchObject({
      tab_id: 42,
      selector: '#details',
      state: 'visible',
    });
    expect(client.last(METHODS.toolCooperate).params).toMatchObject({
      control_policy: 'auto',
      tab_id: 42,
      action: 'sync',
    });
    expect(client.callsOf(METHODS.toolClick)).toHaveLength(1);
  });

  it('keeps the action receipt when readiness times out or post-sync fails', async () => {
    const client = new RecordingCaller()
      .reply(METHODS.toolClick, { tab_id: 42, delivered: true })
      .reply(METHODS.toolWaitForElement, { tab_id: 42, satisfied: false, visible: false })
      .reply(METHODS.toolCooperate, new BskRpcError({
        code: 'permission_denied',
        message: 'human has control',
      }));
    const result = await step(client, {
      sessionId: 's1',
      action: 'click',
      params: { ref: '@e1' },
      untilVisible: '#details',
      policy: 'auto',
    });
    expect(result.exitCode).toBe(1);
    expect(value(result)).toMatchObject({
      ok: false,
      action: { result: { delivered: true } },
      readiness: { satisfied: false },
      action_replayed: false,
    });
    expect(value(result).post_error).toMatchObject({ code: 'permission_denied' });
    expect(client.callsOf(METHODS.toolClick)).toHaveLength(1);
  });

  it('never dispatches wait or sync after the one action fails', async () => {
    const client = new RecordingCaller().reply(
      METHODS.toolClick,
      new BskRpcError({ code: 'timeout', message: 'unknown outcome' }),
    );
    const result = await step(client, {
      sessionId: 's1',
      action: 'click',
      params: { ref: '@e1' },
      untilVisible: '#details',
    });
    expect(result.exitCode).toBe(1);
    expect(value(result)).toMatchObject({
      ok: false,
      phase: 'action',
      action_replayed: false,
      rpc_calls: 1,
    });
    expect(client.calls.map((call) => call.method)).toEqual([METHODS.toolClick]);
  });

  it('refreshes state after a proven no-effect failure without replaying the action', async () => {
    const client = new RecordingCaller()
      .reply(METHODS.toolClick, new BskRpcError({
        code: 'permission_denied',
        message: 'stale target',
        data: { reason: 'control_context_invalid', effect_state: 'none' },
      }))
      .reply(METHODS.toolCooperate, {
        context_id: 'ctx-new',
        control_policy: 'target',
        observation: { text: '@vom 1', observation_id: 'obs-new' },
      });
    const result = await step(client, {
      sessionId: 's1',
      action: 'click',
      params: { ref: '@e1' },
      policy: 'auto',
    });
    expect(result.exitCode).toBe(1);
    expect(value(result)).toMatchObject({
      ok: false,
      phase: 'action',
      action_replayed: false,
      rpc_calls: 2,
      post: { context_id: 'ctx-new' },
    });
    expect(client.calls.map((call) => call.method)).toEqual([
      METHODS.toolClick,
      METHODS.toolCooperate,
    ]);
    expect(client.callsOf(METHODS.toolClick)).toHaveLength(1);
  });

  it('does not refresh after cancellation even when no effect was applied', async () => {
    const client = new RecordingCaller().reply(
      METHODS.toolClick,
      new BskRpcError({
        code: 'cancelled',
        message: 'caller stopped',
        data: { effect_state: 'none' },
      }),
    );
    const result = await step(client, {
      sessionId: 's1',
      action: 'click',
      params: { ref: '@e1' },
    });
    expect(result.exitCode).toBe(130);
    expect(client.calls.map((call) => call.method)).toEqual([METHODS.toolClick]);
  });

  it('rejects an unacknowledged target policy but preserves the delivered action', async () => {
    const client = new RecordingCaller()
      .reply(METHODS.toolClick, { tab_id: 42, delivered: true })
      .reply(METHODS.toolCooperate, { context_id: 'ctx', control_policy: 'strict' });
    const result = await step(client, {
      sessionId: 's1',
      action: 'click',
      params: { ref: '@e1' },
      policy: 'target',
    });
    expect(result.exitCode).toBe(1);
    expect(value(result).action).toMatchObject({ result: { delivered: true } });
    expect(value(result).post_error).toMatchObject({ code: 'unsupported' });
    expect(client.callsOf(METHODS.toolClick)).toHaveLength(1);
  });
});
