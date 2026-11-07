/** Browser-owned video artifacts: start, inspect, stop, read, list, discard. */

import { BskUsageError } from '../errors.js';
import { METHODS } from '../methods.js';
import type {
  VideoGrant,
  VideoParams,
  VideoReadResult,
  VideoRecording,
} from '../protocol.js';
import type {
  BskCaller,
  VideoReadArgs,
  VideoSelectorArgs,
  VideoStartArgs,
} from './types.js';

const VIDEO_TIMEOUT_MS = 35_000;
const MAX_VIDEO_BYTES = 256 * 1024 * 1024;
const MAX_CHUNK_BYTES = 256 * 1024;

export interface VideoCapabilities {
  version?: number;
  [key: string]: unknown;
}

export interface CachedVideoGrant extends VideoGrant {
  browser: string;
}

export interface VideoStatusResult {
  recording: VideoRecording;
}

export interface VideoListResult {
  browser: string;
  recordings: VideoGrant[];
}

export function validRecordingId(value: string | undefined): value is string {
  return typeof value === 'string'
    && /^vid_[0-9a-f]{32}$/.test(value);
}

function call<T>(client: BskCaller, params: VideoParams, timeoutMs = VIDEO_TIMEOUT_MS): Promise<T> {
  return client.call<T>(METHODS.toolVideo, params, { timeoutMs });
}

export async function videoCapabilities(
  client: BskCaller,
  args: { browser?: string; sessionId?: string } = {},
): Promise<VideoCapabilities> {
  const result = await call<VideoCapabilities>(client, {
    action: 'capabilities',
    ...(args.browser === undefined ? {} : { browser: args.browser }),
    ...(args.sessionId === undefined ? {} : { session_id: args.sessionId }),
  });
  if (result.version !== 1) {
    throw new BskUsageError('Video protocol version 1 is required; update the extension');
  }
  return result;
}

export async function videoStart(
  client: BskCaller,
  args: VideoStartArgs,
): Promise<CachedVideoGrant> {
  if (
    !Number.isInteger(args.durationMs)
    || args.durationMs < 1_000
    || args.durationMs > 600_000
  ) {
    throw new BskUsageError('video duration must be 1s..10m');
  }
  if (args.requestId.trim().length === 0) {
    throw new BskUsageError('video start requires a request id');
  }
  const quality = args.quality ?? 'standard';
  if (!['standard', 'clear'].includes(quality)) {
    throw new BskUsageError('video quality must be standard or clear');
  }
  return call<CachedVideoGrant>(client, {
    action: 'start',
    session_id: args.sessionId,
    ...(args.tabId === undefined ? {} : { tab_id: args.tabId }),
    max_duration_ms: args.durationMs,
    quality,
    request_id: args.requestId,
  });
}

export async function videoStatus(
  client: BskCaller,
  args: VideoReadArgs,
): Promise<VideoStatusResult> {
  return call<VideoStatusResult>(client, {
    action: 'status',
    browser: args.browser,
    recording_id: args.recordingId,
    capability: args.capability,
  });
}

export async function videoStop(
  client: BskCaller,
  args: VideoReadArgs,
): Promise<VideoStatusResult> {
  return call<VideoStatusResult>(client, {
    action: 'stop',
    browser: args.browser,
    recording_id: args.recordingId,
    capability: args.capability,
  });
}

export async function videoRead(
  client: BskCaller,
  args: VideoReadArgs,
): Promise<VideoReadResult> {
  if (!Number.isSafeInteger(args.offset) || args.offset < 0) {
    throw new BskUsageError('video read offset must be a non-negative integer');
  }
  return call<VideoReadResult>(client, {
    action: 'read',
    browser: args.browser,
    recording_id: args.recordingId,
    capability: args.capability,
    offset: args.offset,
  });
}

export async function videoList(
  client: BskCaller,
  args: { browser?: string } = {},
): Promise<VideoListResult> {
  return call<VideoListResult>(client, {
    action: 'list',
    ...(args.browser === undefined ? {} : { browser: args.browser }),
  });
}

export async function videoDiscard(
  client: BskCaller,
  args: VideoReadArgs,
): Promise<Record<string, unknown>> {
  return call<Record<string, unknown>>(client, {
    action: 'discard',
    browser: args.browser,
    recording_id: args.recordingId,
    capability: args.capability,
  });
}

export async function videoExported(
  client: BskCaller,
  args: VideoReadArgs,
): Promise<Record<string, unknown>> {
  return call<Record<string, unknown>>(client, {
    action: 'exported',
    browser: args.browser,
    recording_id: args.recordingId,
    capability: args.capability,
  });
}

export function validateVideoChunk(
  chunk: VideoReadResult,
  recordingId: string,
  offset: number,
  byteSize: number,
): Buffer {
  if (chunk.data_base64.length > 349_528) {
    throw new BskUsageError('video chunk exceeds 256 KiB');
  }
  const bytes = Buffer.from(chunk.data_base64, 'base64');
  if (
    chunk.recording_id !== recordingId
    || chunk.offset !== offset
    || chunk.byte_size !== byteSize
    || bytes.length === 0
    || bytes.length > MAX_CHUNK_BYTES
    || chunk.next_offset !== offset + bytes.length
    || chunk.next_offset > byteSize
  ) {
    throw new BskUsageError('video transfer returned inconsistent chunk metadata');
  }
  return bytes;
}

export function assertSavableRecording(recording: VideoRecording): void {
  if (recording.state !== 'ready') {
    throw new BskUsageError('recording is not ready; stop it before saving');
  }
  if (recording.byte_size <= 0 || recording.byte_size > MAX_VIDEO_BYTES) {
    throw new BskUsageError('invalid video artifact size');
  }
}

export type { VideoSelectorArgs };
