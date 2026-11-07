import { describe, expect, it } from 'vitest';

import { BskUsageError } from '../errors.js';
import { METHODS } from '../methods.js';
import type { ExtractResult } from '../protocol.js';
import { extract, extractToCsv, parseExtractFieldsJson, validateExtractFields } from './extract.js';
import { RecordingCaller } from './test-support.js';

const RESULT: ExtractResult = {
  schema_version: 1,
  kind: 'table',
  tab_id: 3,
  source: {
    page_url: 'https://example.test/',
    frame_url: 'https://example.test/',
    frame_id: 'main',
    title: 'Orders',
    captured_at: '2026-11-07T00:00:00Z',
  },
  columns: [
    { key: 'c1', name: 'Order', header_path: ['Order'], name_source: 'header' },
    { key: 'c2', name: 'Amount', header_path: ['Amount'], name_source: 'header' },
  ],
  rows: [
    { c1: '000123', c2: '=1+1' },
    { c1: null, c2: '中文, "quoted"' },
  ],
  row_sources: [
    { row: 0, source_row: 2, row_kind: 'data', locator: 'tr:nth-child(2)' },
    { row: 1, source_row: 3, row_kind: 'data', locator: 'tr:nth-child(3)' },
  ],
  spans: [],
  coverage: {
    scope: 'loaded_dom',
    rows_returned: 2,
    truncated: false,
    dataset_complete: 'unknown',
  },
  warnings: [],
  targets: [],
};

describe('extract', () => {
  it('maps table and list requests without inventing targets', async () => {
    const client = new RecordingCaller().reply(METHODS.toolExtract, RESULT);
    await extract(client, {
      sessionId: 's1',
      action: 'table',
      selector: '#orders',
      maxRows: 50,
      timeoutMs: 2_000,
    });
    expect(client.last(METHODS.toolExtract).params).toEqual({
      session_id: 's1',
      action: 'table',
      selector: '#orders',
      max_rows: 50,
      timeout_ms: 2_000,
    });

    await extract(client, {
      sessionId: 's1',
      action: 'list',
      selector: '.cards',
      itemSelector: '.card',
      fields: [{ key: 'title', selector: 'a', read: 'text' }],
    });
    expect(client.last(METHODS.toolExtract).params).toMatchObject({
      action: 'list',
      selector: '.cards',
      item_selector: '.card',
      fields: [{ key: 'title', selector: 'a', read: 'text' }],
    });
  });

  it('rejects conflicting targets and list-only options before dispatch', async () => {
    const client = new RecordingCaller();
    for (const args of [
      { sessionId: 's1', action: 'table' as const, selector: '#a', ref: '@e1' },
      { sessionId: 's1', action: 'table' as const, selector: '#a', fields: [] },
      { sessionId: 's1', action: 'discover' as const, targetId: 'target-1' },
      { sessionId: 's1', action: 'table' as const, maxRows: 0 },
    ]) {
      await expect(extract(client, args)).rejects.toThrow(BskUsageError);
    }
    expect(client.calls).toHaveLength(0);
  });
});

describe('extraction fields and CSV', () => {
  it('validates field definitions and parses inline JSON', () => {
    expect(parseExtractFieldsJson(JSON.stringify({
      fields: [
        { key: 'title', selector: 'a', read: 'text' },
        { key: 'href', selector: 'a', read: 'attribute', attribute: 'href' },
      ],
    }))).toHaveLength(2);
    for (const value of [
      {},
      { fields: [{ key: 'x', selector: 'a', read: 'attribute' }] },
      { fields: [{ key: 'x', selector: 'a', read: 'text', extra: true }] },
    ]) {
      expect(() => validateExtractFields(value)).toThrow(BskUsageError);
    }
  });

  it('preserves coverage and records null and formula-safe CSV evidence', () => {
    const output = extractToCsv(RESULT, true, () => 'hash');
    expect(output.csv).toContain('000123');
    expect(output.csv).not.toContain("'000123");
    expect(output.csv).toContain('"中文, ""quoted"""');
    expect(output.csv).toContain("'=1+1");
    expect(output.metadata).toMatchObject({
      coverage: RESULT.coverage,
      csv_sha256: 'hash',
      null_cells: [{ row: 1, column: 'c1' }],
    });
    expect((output.metadata.escaped_cells as unknown[]).length).toBe(1);
  });
});
