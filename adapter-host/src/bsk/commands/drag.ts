/** `bsk drag`: one bounded native mouse drag. */

import { BskUsageError } from '../errors.js';
import { METHODS } from '../methods.js';
import type {
  DragMode,
  DragParams,
  DragPoint,
  DragResult,
  DragTarget,
} from '../protocol.js';
import { looksLikeRef, resolveModifiers } from './args.js';
import type { BskCaller, DragArgs } from './types.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_DURATION_MS = 500;

function target(value: string, x = 0, y = 0): DragTarget {
  if (value.trim().length === 0 || !Number.isFinite(x) || !Number.isFinite(y)) {
    throw new BskUsageError('drag target must be nonempty and offsets finite');
  }
  return {
    ...(looksLikeRef(value) ? { ref: value } : { selector: value }),
    ...(x === 0 && y === 0 ? {} : { offset: { x, y } }),
  };
}

function point(x: number, y: number): DragPoint {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new BskUsageError('drag coordinates must be finite numbers');
  }
  return { x, y };
}

export async function drag(client: BskCaller, args: DragArgs): Promise<DragResult> {
  const mode = args.mode ?? 'press-move-release';
  const holdMs = args.holdMs ?? 0;
  const durationMs = args.durationMs ?? DEFAULT_DURATION_MS;
  const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (mode === 'click-move-click' && (args.to === undefined || holdMs !== 0)) {
    throw new BskUsageError('click-move-click requires --to and --hold 0ms');
  }
  if (args.to !== undefined && (args.dx !== undefined || args.dy !== undefined)) {
    throw new BskUsageError('--to conflicts with --dx / --dy');
  }
  if (args.to === undefined && args.dx === undefined && args.dy === undefined) {
    throw new BskUsageError('drag requires --to or at least one of --dx / --dy');
  }
  if ((args.toOffsetX !== undefined || args.toOffsetY !== undefined) && args.to === undefined) {
    throw new BskUsageError('--to-offset-x / --to-offset-y require --to');
  }
  if (!Number.isInteger(holdMs) || holdMs < 0 || holdMs > 5_000) {
    throw new BskUsageError('--hold must be in 0ms..=5000ms');
  }
  if (!Number.isInteger(durationMs) || durationMs < 1 || durationMs > 5_000) {
    throw new BskUsageError('--duration must be in 1ms..=5000ms');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new BskUsageError('--timeout must be a positive duration');
  }
  const delta = args.to === undefined ? point(args.dx ?? 0, args.dy ?? 0) : undefined;
  if (delta?.x === 0 && delta?.y === 0) {
    throw new BskUsageError('drag delta must be non-zero');
  }
  const modifiers = resolveModifiers(args.modifiers) ?? [];
  const params: DragParams = {
    session_id: args.sessionId,
    ...(args.tabId === undefined ? {} : { tab_id: args.tabId }),
    source: target(args.source, args.fromOffsetX, args.fromOffsetY),
    ...(mode === 'click-move-click' ? { mode } : {}),
    ...(args.to === undefined
      ? { delta }
      : {
        target: target(
          args.to,
          args.toOffsetX ?? 0,
          args.toOffsetY ?? 0,
        ),
      }),
    button: args.button ?? 'left',
    modifiers,
    hold_ms: holdMs,
    duration_ms: durationMs,
    timeout_ms: timeoutMs,
  };
  return client.call<DragResult>(METHODS.toolDrag, params, {
    timeoutMs: timeoutMs + 15_000,
  });
}

export type { DragMode };
