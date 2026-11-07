/** Native JavaScript dialog decisions and suspended-operation recovery. */

import { BskUsageError } from '../errors.js';
import { METHODS } from '../methods.js';
import type {
  DialogHandleParams,
  DialogStatusParams,
  DialogStatusResult,
  OperationParams,
} from '../protocol.js';
import type {
  BskCaller,
  DialogHandleArgs,
  DialogStatusArgs,
  OperationAwaitArgs,
  OperationCancelArgs,
} from './types.js';

function requiredId(value: string, label: string): string {
  if (value.trim().length === 0) throw new BskUsageError(`${label} must not be empty`);
  return value;
}

export async function dialogStatus(
  client: BskCaller,
  args: DialogStatusArgs,
): Promise<DialogStatusResult> {
  const params: DialogStatusParams = {
    session_id: args.sessionId,
    ...(args.tabId === undefined ? {} : { tab_id: args.tabId }),
  };
  return client.call<DialogStatusResult>(METHODS.toolDialogStatus, params, { timeoutMs: 10_000 });
}

export async function dialogAccept(
  client: BskCaller,
  args: DialogHandleArgs,
): Promise<Record<string, unknown>> {
  const params: DialogHandleParams = {
    session_id: args.sessionId,
    dialog_id: requiredId(args.dialogId, 'dialog id'),
    ...(args.text === undefined ? {} : { text: args.text }),
  };
  return client.call<Record<string, unknown>>(METHODS.toolDialogAccept, params, {
    timeoutMs: 10_000,
  });
}

export async function dialogDismiss(
  client: BskCaller,
  args: DialogHandleArgs,
): Promise<Record<string, unknown>> {
  const params: DialogHandleParams = {
    session_id: args.sessionId,
    dialog_id: requiredId(args.dialogId, 'dialog id'),
  };
  return client.call<Record<string, unknown>>(METHODS.toolDialogDismiss, params, {
    timeoutMs: 10_000,
  });
}

export async function operationAwait(
  client: BskCaller,
  args: OperationAwaitArgs,
): Promise<Record<string, unknown>> {
  const waitMs = args.waitMs ?? 10_000;
  if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 60_000) {
    throw new BskUsageError('--wait-ms must be in 0..=60000');
  }
  const params: OperationParams = {
    session_id: args.sessionId,
    operation_id: requiredId(args.operationId, 'operation id'),
    wait_ms: waitMs,
  };
  return client.call<Record<string, unknown>>(METHODS.toolOperationAwait, params, {
    timeoutMs: waitMs + 10_000,
  });
}

export async function operationCancel(
  client: BskCaller,
  args: OperationCancelArgs,
): Promise<Record<string, unknown>> {
  const params: OperationParams = {
    session_id: args.sessionId,
    operation_id: requiredId(args.operationId, 'operation id'),
  };
  return client.call<Record<string, unknown>>(METHODS.toolOperationCancel, params, {
    timeoutMs: 10_000,
  });
}
