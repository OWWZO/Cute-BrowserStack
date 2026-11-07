import { describe, expect, it } from 'vitest';

import { BskUsageError } from '../errors.js';
import { METHODS } from '../methods.js';
import {
  dialogAccept,
  dialogDismiss,
  dialogStatus,
  operationAwait,
  operationCancel,
} from './dialog.js';
import { RecordingCaller } from './test-support.js';

describe('native dialog commands', () => {
  it('maps status and preserves an explicitly empty prompt value', async () => {
    const client = new RecordingCaller()
      .reply(METHODS.toolDialogStatus, { dialogs: [] })
      .reply(METHODS.toolDialogAccept, { session_id: 's1', dialog: {} });
    await dialogStatus(client, { sessionId: 's1', tabId: 7 });
    await dialogAccept(client, { sessionId: 's1', dialogId: 'dialog-1', text: '' });
    expect(client.last(METHODS.toolDialogStatus).params).toEqual({
      session_id: 's1',
      tab_id: 7,
    });
    expect(client.last(METHODS.toolDialogAccept).params).toEqual({
      session_id: 's1',
      dialog_id: 'dialog-1',
      text: '',
    });
  });

  it('omits prompt text on dismiss and rejects empty ids', async () => {
    const client = new RecordingCaller().reply(METHODS.toolDialogDismiss, {});
    await dialogDismiss(client, { sessionId: 's1', dialogId: 'dialog-1' });
    expect(client.last(METHODS.toolDialogDismiss).params).toEqual({
      session_id: 's1',
      dialog_id: 'dialog-1',
    });
    await expect(dialogAccept(client, { sessionId: 's1', dialogId: ' ' })).rejects.toThrow(
      BskUsageError,
    );
  });
});

describe('operation recovery commands', () => {
  it('retrieves the original op without issuing the browser action again', async () => {
    const client = new RecordingCaller()
      .reply(METHODS.toolOperationAwait, { state: 'completed', result: { ok: true } })
      .reply(METHODS.toolOperationCancel, { state: 'cancelled' });
    await operationAwait(client, { sessionId: 's1', operationId: 'op-1', waitMs: 5_000 });
    await operationCancel(client, { sessionId: 's1', operationId: 'op-1' });
    expect(client.calls.map((call) => call.method)).toEqual([
      METHODS.toolOperationAwait,
      METHODS.toolOperationCancel,
    ]);
    expect(client.last(METHODS.toolOperationAwait).params).toEqual({
      session_id: 's1',
      operation_id: 'op-1',
      wait_ms: 5_000,
    });
    expect(client.last(METHODS.toolOperationAwait).options?.timeoutMs).toBe(15_000);
  });

  it('bounds wait time and requires an operation id', async () => {
    const client = new RecordingCaller();
    await expect(operationAwait(client, {
      sessionId: 's1',
      operationId: 'op-1',
      waitMs: 60_001,
    })).rejects.toThrow(BskUsageError);
    await expect(operationCancel(client, {
      sessionId: 's1',
      operationId: ' ',
    })).rejects.toThrow(BskUsageError);
    expect(client.calls).toHaveLength(0);
  });
});
