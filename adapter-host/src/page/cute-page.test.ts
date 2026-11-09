/**
 * CutePage — bsk mapping tests (spec 021, Phase 4).
 *
 * `BskSessionHandle` is a recording stub so these tests assert on the exact
 * wire method + params CutePage produces, without a daemon or extension.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { NotImplementedError, CutePage, type BskSessionHandle } from './cute-page.js';
import { BSK_FILE_ROOTS_ENV } from '../bsk/local-file-policy.js';

interface RecordedCall {
  method: string;
  params: unknown;
}

/** Recording `BskSessionHandle`: replies come from a per-method fixture map. */
function makeHandle(
  replies: Record<string, unknown> = {},
  transportKind?: 'local' | 'remote',
): {
  handle: BskSessionHandle;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const handle: BskSessionHandle = {
    sessionId: 'test-session',
    ...(transportKind === undefined ? {} : { transportKind }),
    call: async <T>(method: string, params: unknown): Promise<T> => {
      calls.push({ method, params });
      if (Object.prototype.hasOwnProperty.call(replies, method)) return replies[method] as T;
      throw new Error(`unexpected bsk call: ${method}`);
    },
  };
  return { handle, calls };
}

function paramsOf(calls: RecordedCall[]): Record<string, unknown> {
  return calls[0].params as Record<string, unknown>;
}

describe('CutePage core method mapping', () => {
  it('goto issues tool.navigate with the session and url', async () => {
    const { handle, calls } = makeHandle({
      'tool.navigate': { tab_id: 1, url: 'https://example.com', reached: 'load' },
    });
    await new CutePage(handle).goto('https://example.com');

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('tool.navigate');
    expect(paramsOf(calls)).toMatchObject({ session_id: 'test-session', url: 'https://example.com' });
  });

  it('evaluate issues tool.evaluate and unwraps result.value', async () => {
    const { handle, calls } = makeHandle({
      'tool.evaluate': { ok: true, tab_id: 1, value: { a: 1 } },
    });
    const value = await new CutePage(handle).evaluate<{ a: number }>('({ a: 1 })');

    expect(calls[0].method).toBe('tool.evaluate');
    expect(paramsOf(calls)).toMatchObject({ session_id: 'test-session', expression: '({ a: 1 })' });
    expect(value).toEqual({ a: 1 });
  });

  it('evaluate throws with error.text when ok is false', async () => {
    const { handle } = makeHandle({
      'tool.evaluate': { ok: false, tab_id: 1, error: { text: 'boom' } },
    });
    await expect(new CutePage(handle).evaluate('throw new Error("x")')).rejects.toThrow(/boom/);
  });

  it('snapshot issues tool.snapshot without a second call', async () => {
    const { handle, calls } = makeHandle({
      'tool.snapshot': { text: 'snapshot', ref_count: 3, tab_id: 1, truncated: false },
    });
    const result = await new CutePage(handle).snapshot();

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('tool.snapshot');
    expect(result).toMatchObject({ text: 'snapshot', ref_count: 3 });
  });

  it('click issues tool.click and synthesizes the resolver envelope', async () => {
    const { handle, calls } = makeHandle({
      'tool.click': { tab_id: 1, used_ref: '@e1', x: 10, y: 20 },
    });
    const result = await new CutePage(handle).click('@e1');

    expect(calls[0].method).toBe('tool.click');
    expect(paramsOf(calls)).toMatchObject({ session_id: 'test-session', ref: '@e1' });
    // bsk reports only the resolved target; IPage promises resolution metadata.
    expect(result.matches_n).toBe(1);
    expect(result.match_level).toBe('exact');
    expect(result.click_method).toBe('cdp');
  });

  it('fillText issues tool.fill and reports verified', async () => {
    const { handle, calls } = makeHandle({
      'tool.fill': { tab_id: 1, used_ref: '@e2', value_length: 5 },
    });
    const result = await new CutePage(handle).fillText('@e2', 'hello');

    expect(calls[0].method).toBe('tool.fill');
    expect(paramsOf(calls)).toMatchObject({ session_id: 'test-session', ref: '@e2', value: 'hello' });
    // clis/midjourney/generate.js gates on `filled && verified`.
    expect(result.filled).toBe(true);
    expect(result.verified).toBe(true);
    expect(result.expected).toBe('hello');
    expect(result.actual).toBe('hello');
    expect(result.length).toBe(5);
    expect(result.matches_n).toBe(1);
    expect(result.match_level).toBe('exact');
  });

  it('typeText appends: never sends a clear flag to tool.fill', async () => {
    const { handle, calls } = makeHandle({
      'tool.fill': { tab_id: 1, used_ref: '@e2', value_length: 3 },
    });
    const result = await new CutePage(handle).typeText('@e2', 'abc');

    expect(calls[0].method).toBe('tool.fill');
    const params = paramsOf(calls);
    // bsk fill clears by default; `clear_before: false` is what makes it append.
    expect(params.clear_before).toBe(false);
    expect(result.matches_n).toBe(1);
  });

  it('pressKey issues tool.press with the raw key', async () => {
    const { handle, calls } = makeHandle({ 'tool.press': { tab_id: 1, key: 'Enter', code: 'Enter' } });
    await new CutePage(handle).pressKey('Enter');

    expect(calls[0].method).toBe('tool.press');
    expect(paramsOf(calls)).toMatchObject({ session_id: 'test-session', key: 'Enter' });
  });

  it('screenshot returns a base64 string, not the bsk envelope', async () => {
    const { handle, calls } = makeHandle({
      'tool.screenshot': { image_base64: 'aGk=', width: 10, height: 20, format: 'png', tab_id: 1 },
    });
    const result = await new CutePage(handle).screenshot();

    expect(calls[0].method).toBe('tool.screenshot');
    expect(typeof result).toBe('string');
    expect(result).toBe('aGk=');
  });
});

describe('CutePage waits stay client-side', () => {
  it('wait(0.5) sends no RPC and completes after roughly 500ms', async () => {
    const { handle, calls } = makeHandle();
    const started = Date.now();
    await new CutePage(handle).wait(0.5);
    const elapsed = Date.now() - started;

    // `tool.wait_ms` is daemon-only; the extension answers unknown_method.
    expect(calls).toEqual([]);
    expect(elapsed).toBeGreaterThanOrEqual(450);
  });

  it('sleep(0.2) sends no RPC', async () => {
    const { handle, calls } = makeHandle();
    await new CutePage(handle).sleep(0.2);
    expect(calls).toEqual([]);
  });

  it('wait({text}) polls through tool.evaluate only', async () => {
    const { handle, calls } = makeHandle({
      'tool.evaluate': { ok: true, tab_id: 1, value: true },
    });
    await new CutePage(handle).wait({ text: 'Ready' });

    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.method === 'tool.evaluate')).toBe(true);
    const expression = String((calls[0].params as Record<string, unknown>).expression);
    expect(expression).toContain('Ready');
    expect(expression).toContain('innerText');
  });

  it('wait({selector}) stops polling once the selector appears', async () => {
    let attempts = 0;
    const calls: RecordedCall[] = [];
    const handle: BskSessionHandle = {
      sessionId: 'test-session',
      call: async <T>(method: string, params: unknown): Promise<T> => {
        calls.push({ method, params });
        attempts += 1;
        return { ok: true, tab_id: 1, value: attempts >= 3, error: undefined } as unknown as T;
      },
    };
    await new CutePage(handle).wait({ selector: '#ready', timeout: 5 });

    expect(attempts).toBe(3);
    expect(calls[0].method).toBe('tool.evaluate');
    expect(String((calls[0].params as Record<string, unknown>).expression)).toContain('#ready');
  });
});

describe('CutePage tab and diagnostic methods', () => {
  it('tabs issues tool.tab_list and returns the tab array', async () => {
    const { handle, calls } = makeHandle({
      'tool.tab_list': { tabs: [{ tab_id: 1, active: true, url: 'https://example.com' }] },
    });
    const tabs = await new CutePage(handle).tabs();

    expect(calls[0].method).toBe('tool.tab_list');
    expect(Array.isArray(tabs)).toBe(true);
    expect(tabs).toHaveLength(1);
  });

  it('newTab issues tool.tab_create and returns a string tab id', async () => {
    const { handle, calls } = makeHandle({
      'tool.tab_create': { tab_id: 7, window_id: 1, url: 'https://example.com' },
    });
    const id = await new CutePage(handle).newTab('https://example.com');

    expect(calls[0].method).toBe('tool.tab_create');
    expect(paramsOf(calls)).toMatchObject({ url: 'https://example.com' });
    expect(typeof id).toBe('string');
    expect(id).toBe('7');
  });

  it('selectTab issues tool.tab_select with a numeric tab id', async () => {
    const { handle, calls } = makeHandle({ 'tool.tab_select': { tab_id: 3, window_id: 1 } });
    await new CutePage(handle).selectTab(3);

    expect(calls[0].method).toBe('tool.tab_select');
    expect(paramsOf(calls)).toMatchObject({ tab_id: 3 });
  });

  it('closeTab resolves the active tab before issuing tool.tab_close', async () => {
    const { handle, calls } = makeHandle({
      'tool.tab_list': { tabs: [{ tab_id: 4, active: true }] },
      'tool.tab_close': { tab_id: 4 },
    });
    await new CutePage(handle).closeTab();

    expect(calls.map((c) => c.method)).toEqual(['tool.tab_list', 'tool.tab_close']);
    expect(calls[1].params).toMatchObject({ tab_id: 4 });
  });

  it('networkRequests issues tool.network and filters static entries', async () => {
    const { handle, calls } = makeHandle({
      'tool.network': {
        tab_id: 1,
        next_since: 0,
        truncated: false,
        entries: [
          { sequence: 1, kind: 'response', resource_type: 'xhr', truncated: false },
          { sequence: 2, kind: 'response', resource_type: 'script', truncated: false },
        ],
      },
    });
    const entries = await new CutePage(handle).networkRequests(false);

    expect(calls[0].method).toBe('tool.network');
    expect(entries).toHaveLength(1);
  });

  it('consoleMessages issues tool.console', async () => {
    const { handle, calls } = makeHandle({
      'tool.console': { tab_id: 1, entries: [{ sequence: 1, level: 'error', text: 'x', truncated: false }], next_since: 0, truncated: false },
    });
    const messages = await new CutePage(handle).consoleMessages('error');

    expect(calls[0].method).toBe('tool.console');
    expect(messages).toHaveLength(1);
  });

  it('scroll issues tool.wheel with a direction delta', async () => {
    const { handle, calls } = makeHandle({ 'tool.wheel': { tab_id: 1, delta_x: 0, delta_y: 100 } });
    await new CutePage(handle).scroll('down', 100);

    expect(calls[0].method).toBe('tool.wheel');
    expect(paramsOf(calls)).toMatchObject({ delta_y: 100 });
  });

  it('scrollTo issues tool.scroll_to and preserves the resolution envelope', async () => {
    const { handle, calls } = makeHandle({
      'tool.scroll_to': { tab_id: 1, used_ref: '@e1', x: 0, y: 10, width: 1, height: 2 },
    });
    const result = await new CutePage(handle).scrollTo('@e1');

    expect(calls[0].method).toBe('tool.scroll_to');
    expect(result).toMatchObject({ y: 10, matches_n: 1, match_level: 'exact' });
  });

  it('hover, focus and dblClick map to their bsk commands', async () => {
    const { handle, calls } = makeHandle({
      'tool.hover': { tab_id: 1, used_ref: '@e1', x: 1, y: 2 },
      'tool.focus': { tab_id: 1, used_ref: '@e1', focused: true },
      'tool.click': { tab_id: 1, used_ref: '@e1', x: 1, y: 2 },
    });
    const page = new CutePage(handle);
    const hover = await page.hover('@e1');
    const focus = await page.focus('@e1');
    const dblClick = await page.dblClick('@e1');

    expect(calls.map((c) => c.method)).toEqual(['tool.hover', 'tool.focus', 'tool.click']);
    expect((calls[2].params as Record<string, unknown>).click_count).toBe(2);
    expect(hover.matches_n).toBe(1);
    expect(focus.focused).toBe(true);
    expect(dblClick.match_level).toBe('exact');
  });

  it('getCurrentUrl reads location.href through evaluate', async () => {
    const { handle, calls } = makeHandle({
      'tool.evaluate': { ok: true, tab_id: 1, value: 'https://example.com/now' },
    });
    const url = await new CutePage(handle).getCurrentUrl();

    expect(calls[0].method).toBe('tool.evaluate');
    expect(url).toBe('https://example.com/now');
  });

  it('fetchJson performs an in-page fetch with page credentials', async () => {
    const { handle, calls } = makeHandle({
      'tool.evaluate': { ok: true, tab_id: 1, value: { ok: true, status: 200, statusText: 'OK', text: '{"a":1}', url: 'https://example.com/api' } },
    });
    const data = await new CutePage(handle).fetchJson('https://example.com/api');

    expect(calls[0].method).toBe('tool.evaluate');
    expect(String((calls[0].params as Record<string, unknown>).expression)).toContain("credentials: 'include'");
    expect(data).toEqual({ a: 1 });
  });

  it('getCookies maps the bsk cookie wire shape onto BrowserCookie', async () => {
    const { handle, calls } = makeHandle({
      'tool.cookies': {
        tab_id: 1,
        scope: 'example.test',
        cookies: [
          {
            name: 'sid',
            value: 'abc',
            domain: '.example.test',
            path: '/',
            secure: true,
            http_only: true,
            expiration_date: 1_700_000_000,
          },
          // Session cookies carry no expiration_date; it must stay absent
          // rather than become `undefined` on the wire shape.
          { name: 'temp', value: '1', domain: '.example.test', path: '/', secure: false, http_only: false },
        ],
      },
    });

    const cookies = await new CutePage(handle).getCookies({ domain: 'example.test' });

    expect(calls[0].method).toBe('tool.cookies');
    expect(calls[0].params).toMatchObject({ domain: 'example.test' });
    expect(cookies).toEqual([
      {
        name: 'sid',
        value: 'abc',
        domain: '.example.test',
        path: '/',
        secure: true,
        httpOnly: true,
        expirationDate: 1_700_000_000,
      },
      {
        name: 'temp',
        value: '1',
        domain: '.example.test',
        path: '/',
        secure: false,
        httpOnly: false,
      },
    ]);
  });

  it('getCookies rejects a malformed result instead of returning an empty list', async () => {
    const { handle } = makeHandle({ 'tool.cookies': { tab_id: 1 } });
    await expect(new CutePage(handle).getCookies()).rejects.toThrow(/invalid result/);
  });
});

describe('CutePage page-level capabilities', () => {
  it('autoScroll runs the shared lazy-load scroll helper through evaluate', async () => {
    const { handle, calls } = makeHandle({
      'tool.evaluate': { ok: true, tab_id: 1, value: undefined },
    });
    await new CutePage(handle).autoScroll({ times: 2, delayMs: 50 });

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('tool.evaluate');
    const expression = String(paramsOf(calls).expression);
    expect(expression).toContain('document.body.scrollHeight');
    expect(expression).toContain('MutationObserver');
  });

  it('getFormState reads the shared form-state expression', async () => {
    const { handle, calls } = makeHandle({
      'tool.evaluate': { ok: true, tab_id: 1, value: { forms: [], orphanFields: [] } },
    });
    const state = await new CutePage(handle).getFormState();

    expect(calls[0].method).toBe('tool.evaluate');
    expect(String(paramsOf(calls).expression)).toContain('document.forms');
    expect(state).toEqual({ forms: [], orphanFields: [] });
  });

  it('install, read and wait use the same interceptor buffer', async () => {
    const { handle, calls } = makeHandle({
      'tool.evaluate': { ok: true, tab_id: 1, value: [] },
    });
    const page = new CutePage(handle);

    await page.installInterceptor('/api/search');
    await page.getInterceptedRequests();
    await page.waitForCapture(1);

    expect(calls.map((call) => call.method)).toEqual([
      'tool.evaluate',
      'tool.evaluate',
      'tool.evaluate',
    ]);
    expect(String((calls[0].params as Record<string, unknown>).expression)).toContain('__opencli_interceptor_patched');
    expect(String((calls[1].params as Record<string, unknown>).expression)).toContain('__opencli_xhr');
    expect(String((calls[2].params as Record<string, unknown>).expression)).toContain('No network capture');
  });

  it('setChecked asks bsk to reach and verify the requested checked state', async () => {
    const { handle, calls } = makeHandle({
      'tool.click': {
        tab_id: 1,
        used_ref: '@e4',
        x: 10,
        y: 20,
        checked: true,
        changed: true,
        kind: 'checkbox',
      },
    });
    const result = await new CutePage(handle).setChecked('@e4', true);

    expect(calls[0].method).toBe('tool.click');
    expect(calls[0].params).toMatchObject({ desired_checked: true });
    expect(result).toMatchObject({
      checked: true,
      changed: true,
      kind: 'checkbox',
      matches_n: 1,
      match_level: 'exact',
    });
  });

  it('drag maps source and target refs to tool.drag', async () => {
    const { handle, calls } = makeHandle({
      'tool.drag': { tab_id: 1, source: { x: 1, y: 2 }, target: { x: 3, y: 4 } },
    });
    const result = await new CutePage(handle).drag('@e1', '@e2');

    expect(calls[0].method).toBe('tool.drag');
    expect(calls[0].params).toMatchObject({
      session_id: 'test-session',
      source: { ref: '@e1' },
      target: { ref: '@e2' },
    });
    expect(result).toMatchObject({ dragged: true, source_matches_n: 1, target_matches_n: 1 });
  });

  it('frames maps the bsk frame graph to IPage indices', async () => {
    const { handle, calls } = makeHandle({
      'tool.frames': {
        tab_id: 1,
        root_frame_id: 'root',
        frames: [
          { frame_id: 'root', url: 'https://example.com', out_of_process: false },
          { frame_id: 'child', parent_frame_id: 'root', url: 'https://frame.test', out_of_process: true },
        ],
        unavailable_frames: [],
      },
    });
    const frames = await new CutePage(handle).frames();

    expect(calls[0].method).toBe('tool.frames');
    expect(frames).toEqual([
      { index: 0, frameId: 'root', url: 'https://example.com', name: '' },
      { index: 1, frameId: 'child', url: 'https://frame.test', name: '' },
    ]);
  });

  it('evaluateInFrame resolves the index and sends frame_id', async () => {
    const calls: RecordedCall[] = [];
    const handle: BskSessionHandle = {
      sessionId: 'test-session',
      call: async <T>(method: string, params: unknown): Promise<T> => {
        calls.push({ method, params });
        if (method === 'tool.frames') {
          return {
            tab_id: 1,
            root_frame_id: 'root',
            frames: [
              { frame_id: 'root', out_of_process: false },
              { frame_id: 'child', out_of_process: true },
            ],
            unavailable_frames: [],
          } as T;
        }
        if (method === 'tool.evaluate') return { ok: true, tab_id: 1, value: 'frame text' } as T;
        throw new Error(`unexpected bsk call: ${method}`);
      },
    };

    const value = await new CutePage(handle).evaluateInFrame('document.body.innerText', 1);

    expect(calls.map((call) => call.method)).toEqual(['tool.frames', 'tool.evaluate']);
    expect(calls[1].params).toMatchObject({ frame_id: 'child' });
    expect(value).toBe('frame text');
  });

  it('cdp unwraps the raw CDP result and native input composes allowlisted commands', async () => {
    const { handle, calls } = makeHandle({
      'tool.cdp': { tab_id: 1, method: 'Input.insertText', result: { ok: true } },
    });
    const page = new CutePage(handle);

    const result = await page.cdp('Input.insertText', { text: 'hello' });
    await page.nativeType('world');
    await page.insertText('!');
    await page.nativeClick(10, 20);
    await page.nativeKeyPress('a', ['Ctrl', 'Shift']);
    await page.handleJavaScriptDialog(true, 'answer');

    expect(result).toEqual({ ok: true });
    expect(calls.map((call) => call.method)).toEqual(Array(9).fill('tool.cdp'));
    expect(calls[0].params).toMatchObject({ method: 'Input.insertText', params: { text: 'hello' } });
    expect(calls[6].params).toMatchObject({
      method: 'Input.dispatchKeyEvent',
      params: { type: 'keyDown', key: 'a', modifiers: 10 },
    });
    expect(calls[8].params).toMatchObject({
      method: 'Page.handleJavaScriptDialog',
      params: { accept: true, promptText: 'answer' },
    });
  });

  it('network capture uses tool.network cursors and applies the URL filter', async () => {
    const calls: RecordedCall[] = [];
    let networkCall = 0;
    const handle: BskSessionHandle = {
      sessionId: 'test-session',
      call: async <T>(method: string, params: unknown): Promise<T> => {
        calls.push({ method, params });
        if (method !== 'tool.network') throw new Error(`unexpected bsk call: ${method}`);
        networkCall += 1;
        if (networkCall === 1) {
          return { tab_id: 1, entries: [], next_since: 4, truncated: false } as T;
        }
        return {
          tab_id: 1,
          next_since: 6,
          truncated: false,
          entries: [
            { sequence: 5, kind: 'response', url: 'https://example.com/api/jobs', method: 'POST', status: 200, mime_type: 'application/json', timestamp: 1.5, response_preview: '{"items":[]}', response_body_full_size: 12, truncated: false },
            { sequence: 6, kind: 'response', url: 'https://example.com/other', method: 'GET', status: 200, truncated: false },
          ],
        } as T;
      },
    };
    const page = new CutePage(handle);

    await expect(page.startNetworkCapture('/api/')).resolves.toBe(true);
    const entries = await page.readNetworkCapture();

    expect(calls[0].params).toEqual({ session_id: 'test-session' });
    expect(calls[1].params).toMatchObject({ session_id: 'test-session', since: 4 });
    expect(entries).toEqual([{
      url: 'https://example.com/api/jobs',
      method: 'POST',
      responseStatus: 200,
      responseContentType: 'application/json',
      timestamp: 1500,
      responsePreview: '{"items":[]}',
      responseBodyFullSize: 12,
    }]);
  });

  it('tracks the active tab and closeWindow closes it', async () => {
    const { handle, calls } = makeHandle({
      'tool.tab_create': { tab_id: 7, window_id: 1, url: 'https://example.com' },
      'tool.tab_close': { tab_id: 7 },
    });
    const page = new CutePage(handle);

    await page.newTab('https://example.com');
    expect(page.getActivePage()).toBe('7');
    page.setActivePage('8');
    expect(page.getActivePage()).toBe('8');
    await page.closeWindow();

    expect(calls.map((call) => call.method)).toEqual(['tool.tab_create', 'tool.tab_close']);
    expect(calls[1].params).toMatchObject({ tab_id: 8 });
    expect(page.getActivePage()).toBeUndefined();
  });

  it('uploads allowed local files through daemon transfers', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cute-page-upload-'));
    const previousRoots = process.env[BSK_FILE_ROOTS_ENV];
    process.env[BSK_FILE_ROOTS_ENV] = directory;
    try {
      const file = join(directory, 'note.txt');
      await writeFile(file, 'hello');
      const { handle, calls } = makeHandle({
        'transfer.begin': { transfer_id: 'transfer-1', chunk_size: 1024 },
        'transfer.chunk': { next_offset: 5, eof: true },
        'transfer.finish': { transfer_id: 'transfer-1', byte_size: 5 },
        'tool.upload': { tab_id: 1, used_ref: '@e1', file_names: ['note.txt'] },
      }, 'local');

      const result = await new CutePage(handle).uploadFiles('@e1', [file]);

      expect(calls.map((call) => call.method)).toEqual([
        'transfer.begin',
        'transfer.chunk',
        'transfer.finish',
        'tool.upload',
      ]);
      expect(calls[3].params).toMatchObject({
        session_id: 'test-session',
        ref: '@e1',
        files: [{ transfer_id: 'transfer-1', name: 'note.txt' }],
      });
      expect(result).toMatchObject({
        uploaded: true,
        files: 1,
        file_names: ['note.txt'],
        target: '@e1',
      });
    } finally {
      if (previousRoots === undefined) delete process.env[BSK_FILE_ROOTS_ENV];
      else process.env[BSK_FILE_ROOTS_ENV] = previousRoots;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('sets a file input through local CDP with an allowed absolute path', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cute-page-file-input-'));
    const previousRoots = process.env[BSK_FILE_ROOTS_ENV];
    process.env[BSK_FILE_ROOTS_ENV] = directory;
    try {
      const file = join(directory, 'avatar.png');
      await writeFile(file, 'png');
      const calls: RecordedCall[] = [];
      const handle: BskSessionHandle = {
        sessionId: 'test-session',
        transportKind: 'local',
        call: async <T>(wire: string, params: unknown): Promise<T> => {
          calls.push({ method: wire, params });
          const cdpMethod = (params as Record<string, unknown>).method;
          if (cdpMethod === 'DOM.getDocument') return { result: { root: { nodeId: 1 } } } as T;
          if (cdpMethod === 'DOM.querySelector') return { result: { nodeId: 2 } } as T;
          return { result: null } as T;
        },
      };

      await new CutePage(handle).setFileInput([file], '#avatar');

      const setFiles = calls.find((call) =>
        (call.params as Record<string, unknown>).method === 'DOM.setFileInputFiles');
      expect(setFiles?.params).toMatchObject({
        method: 'DOM.setFileInputFiles',
        params: { files: [file], nodeId: 2 },
      });
    } finally {
      if (previousRoots === undefined) delete process.env[BSK_FILE_ROOTS_ENV];
      else process.env[BSK_FILE_ROOTS_ENV] = previousRoots;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('downloads a clicked target through local daemon transfers', async () => {
    const { handle, calls } = makeHandle({
      'tool.download': {
        tab_id: 1,
        used_selector: '#export',
        suggested_filename: 'result.mp4',
        byte_size: 4,
        mime: 'video/mp4',
        transfer_id: 'download-1',
      },
      'transfer.read': {
        next_offset: 4,
        eof: true,
        data_base64: Buffer.from('mp4!').toString('base64'),
      },
      'transfer.release': { released: true },
    }, 'local');

    const result = await new CutePage(handle).download('#export', { timeoutMs: 5_000 });

    expect(calls.map((call) => call.method)).toEqual([
      'tool.download',
      'transfer.read',
      'transfer.release',
    ]);
    expect(calls[0].params).toMatchObject({
      session_id: 'test-session',
      selector: '#export',
      timeout_ms: 5_000,
    });
    expect(result).toMatchObject({
      downloaded: true,
      mime: 'video/mp4',
      totalBytes: 4,
      state: 'complete',
    });
    await expect(readFile(result.filename!, 'utf8')).resolves.toBe('mp4!');
    await rm(dirname(result.filename!), { recursive: true, force: true });
  });
});

const NOT_IMPLEMENTED = [
  'waitForDownload', 'annotatedScreenshot',
] as const;

describe('CutePage unimplemented surface', () => {
  it.each(NOT_IMPLEMENTED)('%s throws NotImplementedError naming the method', async (method) => {
    const { handle, calls } = makeHandle();
    const page = new CutePage(handle) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;

    await expect(page[method]()).rejects.toBeInstanceOf(NotImplementedError);
    await expect(page[method]()).rejects.toThrow(new RegExp(`IPage\\.${method}`));
    // A stub must never issue a doomed RPC.
    expect(calls).toEqual([]);
  });

  it('never resolves an unimplemented method to an empty value', async () => {
    const { handle } = makeHandle();
    const page = new CutePage(handle) as unknown as Record<string, () => Promise<unknown>>;
    for (const method of NOT_IMPLEMENTED) {
      await expect(page[method]()).rejects.toBeInstanceOf(Error);
    }
  });
});
