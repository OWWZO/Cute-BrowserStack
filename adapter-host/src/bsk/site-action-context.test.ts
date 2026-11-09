import { describe, expect, it } from 'vitest';

import { BskRpcError } from './errors.js';
import { METHODS, type Method } from './methods.js';
import { BskSiteActionContext } from './site-action-context.js';

interface Call {
  method: Method;
  params: unknown;
}

function fixture(replies: Array<unknown | Error> = []) {
  const calls: Call[] = [];
  const client = {
    call: async <T>(method: Method, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply as T;
    },
  };
  return { calls, context: new BskSiteActionContext(client, 'session-1') };
}

describe('BskSiteActionContext', () => {
  it('uses the blank-tab bootstrap for the first navigation, then syncs actions', async () => {
    const { calls, context } = fixture([
      { tab_id: 1 },
      { context_id: 'ctx-1', observation_id: 'obs-1' },
      { tab_id: 1, value: true },
    ]);

    await context.call(METHODS.toolNavigate, { session_id: 'session-1', url: 'https://example.com' });
    await context.call(METHODS.toolEvaluate, { session_id: 'session-1', expression: 'true' });

    expect(calls.map((call) => call.method)).toEqual([
      METHODS.toolNavigate,
      METHODS.toolCooperate,
      METHODS.toolEvaluate,
    ]);
    expect(calls[0].params).not.toHaveProperty('context_id');
    expect(calls[1].params).toMatchObject({
      session_id: 'session-1',
      action: 'sync',
      control_policy: 'strict',
    });
    expect(calls[2].params).toMatchObject({ context_id: 'ctx-1', observation_id: 'obs-1' });
  });

  it('does not synchronize passive reads', async () => {
    const { calls, context } = fixture([{ entries: [] }]);

    await context.call(METHODS.toolNetwork, { session_id: 'session-1' });

    expect(calls).toEqual([{
      method: METHODS.toolNetwork,
      params: { session_id: 'session-1' },
    }]);
  });

  it('renews the receipt after navigation', async () => {
    const { calls, context } = fixture([
      { tab_id: 1 },
      { context_id: 'ctx-1', observation: { observation_id: 'obs-1' } },
      { ok: true, value: true },
      { tab_id: 1 },
      { context_id: 'ctx-2', observation: { observation_id: 'obs-2' } },
      { ok: true, value: true },
    ]);

    await context.call(METHODS.toolNavigate, { session_id: 'session-1', url: 'https://example.com' });
    await context.call(METHODS.toolEvaluate, { session_id: 'session-1', expression: 'true' });
    await context.call(METHODS.toolNavigate, { session_id: 'session-1', url: 'https://example.com/next' });
    await context.call(METHODS.toolEvaluate, { session_id: 'session-1', expression: 'true' });

    expect(calls.map((call) => call.method)).toEqual([
      METHODS.toolNavigate,
      METHODS.toolCooperate,
      METHODS.toolEvaluate,
      METHODS.toolNavigate,
      METHODS.toolCooperate,
      METHODS.toolEvaluate,
    ]);
    expect(calls[2].params).toMatchObject({ context_id: 'ctx-1', observation_id: 'obs-1' });
    expect(calls[5].params).toMatchObject({ context_id: 'ctx-2', observation_id: 'obs-2' });
  });

  it('resyncs and retries only when the failed action had no effect', async () => {
    const { calls, context } = fixture([
      { context_id: 'ctx-1' },
      new BskRpcError({
        code: 'permission_denied',
        message: 'stale context',
        data: { reason: 'control_context_invalid', effect_state: 'none' },
      }),
      { context_id: 'ctx-2', observation_id: 'obs-2' },
      { tab_id: 1, used_ref: '@e1' },
    ]);

    await context.call(METHODS.toolClick, { session_id: 'session-1', ref: '@e1' });

    expect(calls.map((call) => call.method)).toEqual([
      METHODS.toolCooperate,
      METHODS.toolClick,
      METHODS.toolCooperate,
      METHODS.toolClick,
    ]);
    expect(calls[3].params).toMatchObject({ context_id: 'ctx-2', observation_id: 'obs-2' });
  });

  it('never retries after an action may already have been applied', async () => {
    const { calls, context } = fixture([
      { context_id: 'ctx-1' },
      new BskRpcError({
        code: 'permission_denied',
        message: 'document changed during the action',
        data: { reason: 'document_changed', effect_state: 'committed' },
      }),
    ]);

    await expect(
      context.call(METHODS.toolClick, { session_id: 'session-1', ref: '@e1' }),
    ).rejects.toMatchObject({ code: 'permission_denied' });

    expect(calls.map((call) => call.method)).toEqual([
      METHODS.toolCooperate,
      METHODS.toolClick,
    ]);
  });

  it('syncs before navigating when the session tab is not in bootstrap state', async () => {
    const { calls, context } = fixture([
      new BskRpcError({
        code: 'permission_denied',
        message: 'This action requires the context returned by the latest cooperate sync',
        data: { reason: 'control_context_invalid', effect_state: 'none' },
      }),
      { context_id: 'ctx-1' },
      { tab_id: 1 },
    ]);

    await context.call(METHODS.toolNavigate, { session_id: 'session-1', url: 'https://example.com' });

    expect(calls.map((call) => call.method)).toEqual([
      METHODS.toolNavigate,
      METHODS.toolCooperate,
      METHODS.toolNavigate,
    ]);
    expect(calls[2].params).toMatchObject({ context_id: 'ctx-1' });
  });

  it('refreshes target-policy observations between untargeted actions', async () => {
    const { calls, context } = fixture([
      { tab_id: 1 },
      { context_id: 'ctx-1', observation_id: 'obs-1', control_policy: 'target' },
      { ok: true, value: true },
      { context_id: 'ctx-2', observation_id: 'obs-2', control_policy: 'target' },
      { ok: true, value: true },
    ]);

    await context.call(METHODS.toolNavigate, { session_id: 'session-1', url: 'https://example.com' });
    await context.call(METHODS.toolEvaluate, { session_id: 'session-1', expression: 'true' });
    await context.call(METHODS.toolEvaluate, { session_id: 'session-1', expression: 'true' });

    expect(calls.map((call) => call.method)).toEqual([
      METHODS.toolNavigate,
      METHODS.toolCooperate,
      METHODS.toolEvaluate,
      METHODS.toolCooperate,
      METHODS.toolEvaluate,
    ]);
    expect(calls[2].params).toMatchObject({ context_id: 'ctx-1', observation_id: 'obs-1' });
    expect(calls[4].params).toMatchObject({ context_id: 'ctx-2', observation_id: 'obs-2' });
  });
});
