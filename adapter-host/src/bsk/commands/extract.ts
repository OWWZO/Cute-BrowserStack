/** Bounded, passive structured extraction from the loaded DOM. */

import { BskUsageError } from '../errors.js';
import { METHODS } from '../methods.js';
import type {
  ExtractAction,
  ExtractField,
  ExtractParams,
  ExtractRead,
  ExtractResult,
} from '../protocol.js';
import type { BskCaller, ExtractArgs } from './types.js';

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_FIELDS_BYTES = 262_144;

export function validateExtractFields(input: unknown): ExtractField[] {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new BskUsageError('extraction fields must be a JSON object');
  }
  const record = input as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some((key) => key !== 'fields') || !Array.isArray(record.fields)) {
    throw new BskUsageError('extraction fields must have the shape {"fields":[...]}');
  }
  return record.fields.map((raw, index) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new BskUsageError(`fields[${index}] must be an object`);
    }
    const item = raw as Record<string, unknown>;
    const allowed = new Set(['key', 'name', 'selector', 'read', 'attribute']);
    for (const key of Object.keys(item)) {
      if (!allowed.has(key)) throw new BskUsageError(`fields[${index}] has unknown field '${key}'`);
    }
    if (typeof item.key !== 'string' || item.key.trim().length === 0) {
      throw new BskUsageError(`fields[${index}].key must not be empty`);
    }
    if (item.name !== undefined && (typeof item.name !== 'string' || item.name.trim().length === 0)) {
      throw new BskUsageError(`fields[${index}].name must not be empty`);
    }
    if (typeof item.selector !== 'string' || item.selector.trim().length === 0) {
      throw new BskUsageError(`fields[${index}].selector must not be empty`);
    }
    if (!['text', 'href', 'attribute'].includes(String(item.read))) {
      throw new BskUsageError(`fields[${index}].read must be text, href, or attribute`);
    }
    if (item.read === 'attribute') {
      if (typeof item.attribute !== 'string' || item.attribute.trim().length === 0) {
        throw new BskUsageError(`fields[${index}].attribute is required for attribute reads`);
      }
    } else if (item.attribute !== undefined) {
      throw new BskUsageError(`fields[${index}].attribute is only valid for attribute reads`);
    }
    return {
      key: item.key,
      ...(typeof item.name === 'string' ? { name: item.name } : {}),
      selector: item.selector,
      read: item.read as ExtractRead,
      ...(typeof item.attribute === 'string' ? { attribute: item.attribute } : {}),
    };
  });
}

export function parseExtractFieldsJson(value: string): ExtractField[] {
  if (Buffer.byteLength(value, 'utf8') > MAX_FIELDS_BYTES) {
    throw new BskUsageError('fields JSON exceeds 256 KiB');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new BskUsageError(
      `parse extraction fields: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return validateExtractFields(parsed);
}

function validateOptionalRange(
  value: number | undefined,
  min: number,
  max: number,
  label: string,
): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new BskUsageError(`${label} must be in ${min}..=${max}`);
  }
}

export async function extract(client: BskCaller, args: ExtractArgs): Promise<ExtractResult> {
  const targetCount = [args.selector, args.ref, args.targetId].filter(
    (value) => value !== undefined,
  ).length;
  if (targetCount > 1) {
    throw new BskUsageError('pass at most one of --selector, --ref, or --target');
  }
  if (args.action === 'discover' && (args.ref !== undefined || args.targetId !== undefined)) {
    throw new BskUsageError('discover accepts a selector scope only');
  }
  if (args.action !== 'list' && (args.itemSelector !== undefined || args.fields !== undefined)) {
    throw new BskUsageError('--fields-json and --item-selector require list extraction');
  }
  const fields = args.fields === undefined ? undefined : validateExtractFields({ fields: args.fields });
  validateOptionalRange(args.maxRows, 1, 5_000, '--max-rows');
  validateOptionalRange(args.maxColumns, 1, 200, '--max-columns');
  validateOptionalRange(args.maxBytes, 1_024, 4_194_304, '--max-bytes');
  validateOptionalRange(args.timeoutMs, 100, 15_000, '--timeout-ms');
  const params: ExtractParams = {
    session_id: args.sessionId,
    action: args.action,
    ...(args.tabId === undefined ? {} : { tab_id: args.tabId }),
    ...(args.selector === undefined ? {} : { selector: args.selector }),
    ...(args.ref === undefined ? {} : { ref: args.ref }),
    ...(args.targetId === undefined ? {} : { target_id: args.targetId }),
    ...(args.itemSelector === undefined ? {} : { item_selector: args.itemSelector }),
    ...(fields === undefined ? {} : { fields }),
    ...(args.maxRows === undefined ? {} : { max_rows: args.maxRows }),
    ...(args.maxColumns === undefined ? {} : { max_columns: args.maxColumns }),
    ...(args.maxBytes === undefined ? {} : { max_bytes: args.maxBytes }),
    ...(args.timeoutMs === undefined ? {} : { timeout_ms: args.timeoutMs }),
  };
  return client.call<ExtractResult>(METHODS.toolExtract, params, {
    timeoutMs: Math.max(args.timeoutMs ?? DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS) + 30_000,
  });
}

export interface ExtractCsvResult {
  csv: string;
  metadata: Record<string, unknown>;
}

function formulaLike(value: string): boolean {
  const trimmed = value.trimStart();
  return /^[\t\r\n]/.test(value) || /^[=+\-@]/.test(trimmed);
}

function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function extractToCsv(
  result: ExtractResult,
  safe: boolean,
  sha256: (value: string) => string,
): ExtractCsvResult {
  const reserved = ['_source_url', '_source_frame_url', '_source_row'];
  const used = new Set(reserved);
  const columnHeaders = result.columns.map((column) => {
    const base = column.name.length > 0 ? column.name : column.key;
    let name = base;
    let suffix = 2;
    while (used.has(name)) {
      name = `${base} (${suffix})`;
      suffix += 1;
    }
    used.add(name);
    return name;
  });
  const escapedCells: Array<Record<string, unknown>> = [];
  const headers = [...columnHeaders, ...reserved].map((value, column) => {
    if (!safe || !formulaLike(value)) return value;
    escapedCells.push({ header: column, original: value });
    return `'${value}`;
  });
  const nullCells: Array<{ row: number; column: string }> = [];
  const rows = result.rows.map((row, index) => {
    const cells = result.columns.map((column) => {
      const value = row[column.key];
      if (value === null || value === undefined) {
        nullCells.push({ row: index, column: column.key });
      }
      const text = value ?? '';
      if (safe && formulaLike(text)) {
        escapedCells.push({ row: index, column: column.key, original: text });
        return `'${text}`;
      }
      return text;
    });
    cells.push(result.source.page_url);
    cells.push(result.source.frame_url);
    cells.push(String(result.row_sources[index]?.source_row ?? index + 1));
    return cells;
  });
  const csv = [headers, ...rows]
    .map((row) => row.map((cell) => csvCell(String(cell))).join(','))
    .join('\r\n') + '\r\n';
  return {
    csv,
    metadata: {
      schema_version: result.schema_version,
      kind: result.kind,
      source: result.source,
      columns: result.columns,
      coverage: result.coverage,
      warnings: result.warnings,
      null_cells: nullCells,
      escaped_cells: escapedCells,
      csv_sha256: sha256(csv),
    },
  };
}

export type { ExtractAction };
