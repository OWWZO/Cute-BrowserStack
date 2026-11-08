import { describe, expect, it } from 'vitest';

import { BskUsageError } from '../errors.js';
import { METHODS } from '../methods.js';
import { cooperate } from './cooperate.js';
import { RecordingCaller } from './test-support.js';

describe('cooperate', () => {
  it('negotiates auto by default and reuses the returned context verbatim', async () => {
    const client = new RecordingCaller().reply(METHODS.toolCooperate, {
      context_id: 'ctx-1',
      observation_id: 'obs-1',
      control_policy: 'target',
    });
    const result = await cooperate(client, {
      sessionId: 's1',
      action: 'sync',
      tabId: 7,
      timeoutMs: 5_000,
      maxTokens: 8_000,
      profile: 'agent',
      waitStableMs: 200,
      maxWaitMs: 2_000,
    });
    expect(result.context_id).toBe('ctx-1');
    expect(client.last(METHODS.toolCooperate).params).toEqual({
      control_policy: 'auto',
      session_id: 's1',
      action: 'sync',
      tab_id: 7,
      timeout_ms: 5_000,
      max_tokens: 8_000,
      profile: 'agent',
      wait_stable_ms: 200,
      max_wait_ms: 2_000,
    });
  });

  it('maps strict and target policies only for sync/enable', async () => {
    const client = new RecordingCaller().reply(METHODS.toolCooperate, {});
    await cooperate(client, { sessionId: 's1', action: 'enable', policy: 'strict' });
    expect(client.last(METHODS.toolCooperate).params).toMatchObject({
      action: 'enable',
      control_policy: 'strict',
    });
    await cooperate(client, { sessionId: 's1', action: 'status' });
    expect(client.last(METHODS.toolCooperate).params).not.toHaveProperty('control_policy');
  });

  it('rejects invalid policy, timeout, and max-token combinations locally', async () => {
    const client = new RecordingCaller();
    for (const args of [
      { sessionId: 's1', action: 'wait' as const, policy: 'target' as const },
      { sessionId: 's1', action: 'wait' as const, timeoutMs: 25_001 },
      { sessionId: 's1', action: 'sync' as const, maxTokens: 0 },
      { sessionId: 's1', action: 'sync' as const, waitStableMs: -1 },
      { sessionId: 's1', action: 'sync' as const, maxWaitMs: 100, waitStableMs: 200 },
    ]) {
      await expect(cooperate(client, args)).rejects.toThrow(BskUsageError);
    }
    expect(client.calls).toHaveLength(0);
  });
});
