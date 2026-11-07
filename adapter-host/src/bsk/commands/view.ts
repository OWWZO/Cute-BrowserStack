/** Historical, local-only projection of a saved observation. */

import { BskUsageError } from '../errors.js';

export interface ViewArgs {
  file: string;
  startLine?: number;
  lineCount?: number;
  find?: string;
}

function linesOf(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function projectObservation(value: unknown, args: ViewArgs): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new BskUsageError('file contains no synchronization reply');
  }
  let reply = value as Record<string, unknown>;
  if (reply.post !== undefined) {
    if (typeof reply.post !== 'object' || reply.post === null || Array.isArray(reply.post)) {
      throw new BskUsageError('file contains no synchronization reply');
    }
    reply = reply.post as Record<string, unknown>;
  }
  const observation = reply.observation;
  if (typeof observation !== 'object' || observation === null || Array.isArray(observation)) {
    throw new BskUsageError('file has no VOM; view its baseline file or synchronize with --baseline');
  }
  const observationRecord = observation as Record<string, unknown>;
  if (typeof observationRecord.text !== 'string') {
    throw new BskUsageError('file has no VOM; view its baseline file or synchronize with --baseline');
  }
  const startLine = args.startLine ?? 1;
  const lineCount = args.lineCount ?? 120;
  if (!Number.isInteger(startLine) || startLine < 1) {
    throw new BskUsageError('--start-line must be a positive integer');
  }
  if (!Number.isInteger(lineCount) || lineCount < 1 || lineCount > 2_000) {
    throw new BskUsageError('--line-count must be in 1..=2000');
  }
  if (args.find !== undefined && args.find.trim().length === 0) {
    throw new BskUsageError('--find must not be empty');
  }
  const lines = linesOf(observationRecord.text);
  const matchingLines = args.find === undefined
    ? []
    : lines.flatMap((line, index) => line.includes(args.find!) ? [index + 1] : []);
  const start = (startLine === 1 && args.find !== undefined
    ? Math.max(0, (matchingLines[0] ?? 1) - Math.min(12, lineCount - 1) - 1)
    : startLine - 1
  );
  const boundedStart = Math.min(start, lines.length);
  const end = Math.min(boundedStart + lineCount, lines.length);
  return {
    historical: true,
    browser_calls: 0,
    source_file: args.file,
    source_context_id: reply.context_id,
    observation_origin: reply.observation_origin,
    observation_id: observationRecord.observation_id,
    tab_id: reply.tab_id,
    capture_truncated: observationRecord.truncated,
    partial_view: boundedStart !== 0 || end !== lines.length,
    total_lines: lines.length,
    start_line: boundedStart + 1,
    end_line: end,
    matching_lines: matchingLines,
    no_match: args.find !== undefined && matchingLines.length === 0,
    changes: reply.changes,
    text: lines.slice(boundedStart, end).join('\n'),
    warning:
      'Historical local view; no new action context. Missing or truncated lines are unknown. '
      + 'Validate live state before acting; a new view does not refresh refs.',
  };
}
