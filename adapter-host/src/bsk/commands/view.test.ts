import { describe, expect, it } from 'vitest';

import { BskUsageError } from '../errors.js';
import { projectObservation } from './view.js';

const SAVED = {
  context_id: 'ctx-1',
  tab_id: 42,
  observation: {
    text: '@vom 1\nL1 page\n  @e1 button "A"\n  @e2 button "A"\n  alert "changed"',
    truncated: false,
    observation_id: 'obs-1',
  },
  observation_origin: { kind: 'capture', session_id: 's1' },
};

describe('view', () => {
  it('projects a bounded historical window with all duplicate matches', () => {
    const value = projectObservation(SAVED, {
      file: 'saved.json',
      find: 'button "A"',
      lineCount: 3,
    });
    expect(value).toMatchObject({
      historical: true,
      browser_calls: 0,
      source_context_id: 'ctx-1',
      observation_id: 'obs-1',
      matching_lines: [3, 4],
      total_lines: 5,
      partial_view: true,
    });
    expect(value).not.toHaveProperty('context_id');
    expect(String(value.text).split('\n').length).toBeLessThanOrEqual(3);
  });

  it('reads a step result from its post section and reports no-match', () => {
    const value = projectObservation({ action: {}, post: SAVED }, {
      file: 'step.json',
      find: 'missing',
    });
    expect(value.source_context_id).toBe('ctx-1');
    expect(value.no_match).toBe(true);
  });

  it('rejects invalid files and bounds', () => {
    expect(() => projectObservation({}, { file: 'x.json' })).toThrow(BskUsageError);
    expect(() => projectObservation(SAVED, { file: 'x.json', lineCount: 0 })).toThrow(
      BskUsageError,
    );
    expect(() => projectObservation(SAVED, { file: 'x.json', find: ' ' })).toThrow(
      BskUsageError,
    );
  });
});
