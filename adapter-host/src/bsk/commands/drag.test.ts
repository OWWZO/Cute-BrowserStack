import { describe, expect, it } from 'vitest';

import { BskUsageError } from '../errors.js';
import { METHODS } from '../methods.js';
import { drag } from './drag.js';
import { RecordingCaller } from './test-support.js';

describe('drag', () => {
  it('maps element-to-element press-move-release', async () => {
    const client = new RecordingCaller().reply(METHODS.toolDrag, {
      tab_id: 7,
      source: { x: 1, y: 2 },
      target: { x: 3, y: 4 },
    });
    await drag(client, {
      sessionId: 's1',
      source: '@e1',
      to: '#drop',
      fromOffsetX: 2,
      toOffsetY: -3,
      modifiers: 'ctrl',
    });
    expect(client.last(METHODS.toolDrag).params).toEqual({
      session_id: 's1',
      source: { ref: '@e1', offset: { x: 2, y: 0 } },
      target: { selector: '#drop', offset: { x: 0, y: -3 } },
      button: 'left',
      modifiers: ['ctrl'],
      hold_ms: 0,
      duration_ms: 500,
      timeout_ms: 30_000,
    });
    expect(client.last(METHODS.toolDrag).options?.timeoutMs).toBe(45_000);
  });

  it('maps a relative delta and explicit click-move-click target', async () => {
    const client = new RecordingCaller().reply(METHODS.toolDrag, {
      tab_id: 7,
      source: { x: 1, y: 2 },
      target: { x: 3, y: 4 },
    });
    await drag(client, {
      sessionId: 's1',
      source: '.card',
      dx: 100,
      dy: -20,
      tabId: 7,
    });
    expect(client.last(METHODS.toolDrag).params).toMatchObject({
      source: { selector: '.card' },
      delta: { x: 100, y: -20 },
      tab_id: 7,
    });

    await drag(client, {
      sessionId: 's1',
      source: '@e1',
      to: '@e2',
      mode: 'click-move-click',
      durationMs: 250,
    });
    expect(client.last(METHODS.toolDrag).params).toMatchObject({
      mode: 'click-move-click',
      target: { ref: '@e2' },
      duration_ms: 250,
    });
  });

  it('rejects ambiguous and invalid gestures before dispatch', async () => {
    const client = new RecordingCaller();
    for (const args of [
      { sessionId: 's1', source: '@e1' },
      { sessionId: 's1', source: '@e1', to: '@e2', dx: 10 },
      { sessionId: 's1', source: '@e1', to: '@e2', mode: 'click-move-click' as const, holdMs: 10 },
      { sessionId: 's1', source: '@e1', dx: 0, dy: 0 },
      { sessionId: 's1', source: '@e1', to: '@e2', durationMs: 0 },
      { sessionId: 's1', source: '@e1', to: '@e2', modifiers: 'hyper' },
    ]) {
      await expect(drag(client, args)).rejects.toThrow(BskUsageError);
    }
    expect(client.calls).toHaveLength(0);
  });
});
