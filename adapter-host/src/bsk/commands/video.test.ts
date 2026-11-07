import { describe, expect, it } from 'vitest';

import { BskUsageError } from '../errors.js';
import { METHODS } from '../methods.js';
import type { VideoRecording } from '../protocol.js';
import {
  assertSavableRecording,
  validRecordingId,
  validateVideoChunk,
  videoCapabilities,
  videoStart,
} from './video.js';
import { RecordingCaller } from './test-support.js';

const RECORDING: VideoRecording = {
  recording_id: `vid_${'a'.repeat(32)}`,
  session_id: 's1',
  tab_id: 7,
  title: 'Task',
  state: 'ready',
  quality: 'standard',
  created_at: 1,
  expires_at: 2,
  max_duration_ms: 60_000,
  duration_ms: 1_000,
  byte_size: 3,
  width: 100,
  height: 100,
  frames: 1,
  dropped_frames: 0,
  exported: false,
};

describe('video command layer', () => {
  it('checks capability version 1 before recording', async () => {
    const client = new RecordingCaller()
      .reply(METHODS.toolVideo, { version: 1 })
      .reply(METHODS.toolVideo, {
        browser: 'b1',
        capability: 'secret',
        recording: RECORDING,
      });
    await videoCapabilities(client, { sessionId: 's1' });
    const grant = await videoStart(client, {
      sessionId: 's1',
      tabId: 7,
      durationMs: 60_000,
      requestId: 'request-1',
    });
    expect(grant.browser).toBe('b1');
    expect(client.last(METHODS.toolVideo).params).toEqual({
      action: 'start',
      session_id: 's1',
      tab_id: 7,
      max_duration_ms: 60_000,
      quality: 'standard',
      request_id: 'request-1',
    });
    await expect(videoCapabilities(
      new RecordingCaller().reply(METHODS.toolVideo, { version: 2 }),
    )).rejects.toThrow(/version 1/);
  });

  it('validates ids, duration, and transfer chunks', () => {
    expect(validRecordingId(`vid_${'a'.repeat(32)}`)).toBe(true);
    expect(validRecordingId('../../escape')).toBe(false);
    expect(validRecordingId(`vid_${'A'.repeat(32)}`)).toBe(false);
    expect(() => assertSavableRecording({ ...RECORDING, state: 'recording' })).toThrow(
      BskUsageError,
    );
    const chunk = {
      recording_id: RECORDING.recording_id,
      offset: 0,
      byte_size: 3,
      next_offset: 3,
      data_base64: 'YWJj',
    };
    expect(validateVideoChunk(chunk, RECORDING.recording_id, 0, 3).toString()).toBe('abc');
    expect(() => validateVideoChunk(
      { ...chunk, next_offset: 2 },
      RECORDING.recording_id,
      0,
      3,
    )).toThrow(/inconsistent/);
  });
});
