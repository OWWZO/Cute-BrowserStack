/** Tests for the standalone `bsk` Commander adapter. */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BskRpcError } from './bsk/errors.js';
import { METHODS } from './bsk/methods.js';
import type { Method } from './bsk/methods.js';
import { buildBskCli, hoistRootOptions, runBskCli, SIGINT_GRACE_MS, type BskCliClient } from './bsk-cli.js';

const EXPECTED_COMMANDS = [
  'navigate',
  'navigate-back',
  'navigate-forward',
  'reload',
  'click',
  'hover',
  'drag',
  'extract',
  'dialog',
  'operation',
  'cooperate',
  'step',
  'view',
  'video',
  'wheel',
  'scroll-to',
  'focus',
  'blur',
  'fill',
  'press',
  'select',
  'upload',
  'download',
  'snapshot',
  'observe',
  'get-html',
  'evaluate',
  'screenshot',
  'console',
  'network',
  'cookies',
  'frames',
  'cdp',
  'wait-for-navigation',
  'wait-for-element',
  'wait-ms',
  'request-help',
  'session',
  'tab',
  'browsers',
  'status',
  'capabilities',
  'doctor',
  'emulate',
  'window',
] as const;

interface RecordedCall {
  method: string;
  params: unknown;
  options?: { timeoutMs?: number; signal?: AbortSignal };
}

class FakeClient implements BskCliClient {
  readonly calls: RecordedCall[] = [];
  readonly cancels: string[] = [];
  closeCount = 0;
  reply: unknown = { tab_id: 3, reached: 'load', url: 'https://example.test/' };
  onCall?: (method: string, params: unknown, options?: RecordedCall['options']) => Promise<unknown> | unknown;
  /** Emulate `BskClient`: aborting an in-flight call sends `cancel`. */
  emulateAbortCancel = false;
  private counter = 0;

  async call<T = unknown>(
    method: Method,
    params?: unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    this.calls.push({ method, params, options });
    const id = `fake-${++this.counter}`;
    if (this.emulateAbortCancel && options?.signal) {
      const signal = options.signal;
      return new Promise<T>((_resolve, reject) => {
        const onAbort = (): void => {
          void this.cancel(id);
          reject(new BskRpcError({ code: 'cancelled', message: 'aborted' }, id));
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    const value = this.onCall ? await this.onCall(method, params, options) : this.reply;
    return value as T;
  }

  async cancel(rpcId: string): Promise<{ cancelled: boolean }> {
    this.cancels.push(rpcId);
    return { cancelled: true };
  }

  async close(): Promise<void> {
    this.closeCount += 1;
  }
}

function findCommand(program: ReturnType<typeof buildBskCli>, name: string) {
  const command = program.commands.find((candidate) => candidate.name() === name);
  if (!command) throw new Error(`missing command ${name}`);
  return command;
}

async function parse(
  program: ReturnType<typeof buildBskCli>,
  argv: string[],
): Promise<void> {
  await program.parseAsync(argv, { from: 'user' });
}

function makeCapture(isTTY = true) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const out = new PassThrough();
  const err = new PassThrough();
  Object.defineProperty(out, 'isTTY', { value: isTTY });
  out.on('data', (chunk: Buffer) => stdout.push(chunk.toString('utf8')));
  err.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')));
  return {
    stdout,
    stderr,
    out,
    err,
    text: () => stdout.join(''),
    errorText: () => stderr.join(''),
  };
}

describe('buildBskCli', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('registers exactly the expected top-level command set', () => {
    const program = buildBskCli({ client: new FakeClient() });
    expect(program.commands.map((command) => command.name()).sort()).toEqual(
      [...EXPECTED_COMMANDS].sort(),
    );
    expect(findCommand(program, 'session').commands.map((command) => command.name()).sort()).toEqual([
      'list',
      'request',
      'start',
      'stop',
    ]);
    expect(findCommand(program, 'tab').commands.map((command) => command.name()).sort()).toEqual([
      'borrow',
      'close',
      'create',
      'list',
      'return',
      'select',
    ]);
    expect(findCommand(program, 'dialog').commands.map((command) => command.name()).sort()).toEqual([
      'accept',
      'dismiss',
      'status',
    ]);
    expect(findCommand(program, 'operation').commands.map((command) => command.name()).sort()).toEqual([
      'await',
      'cancel',
    ]);
    expect(findCommand(program, 'video').commands.map((command) => command.name()).sort()).toEqual([
      'discard',
      'list',
      'save',
      'start',
      'status',
      'stop',
    ]);
  });

  it('passes the exact command-layer result through in --json mode', async () => {
    const result = Object.freeze({
      tab_id: 3,
      url: 'https://example.test/',
      reached: 'load',
      nested: Object.freeze({ exact: true }),
    });
    const commandSpy = vi.fn(
      async (_client: unknown, _args: unknown): Promise<typeof result> => result,
    );
    const client = new FakeClient();
    const capture = makeCapture();
    const program = buildBskCli({
      client,
      commandLayer: { navigate: commandSpy },
      stdout: capture.out,
      stderr: capture.err,
    });

    await parse(program, [
      '--session',
      's1',
      '--tab-id',
      '3',
      '--json',
      'navigate',
      'https://example.test/',
    ]);

    expect(commandSpy).toHaveBeenCalledTimes(1);
    expect(commandSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        call: expect.any(Function),
        cancel: expect.any(Function),
      }),
      {
        sessionId: 's1',
        url: 'https://example.test/',
        tabId: 3,
      },
    );
    expect(capture.text()).toBe(`${JSON.stringify(result, null, 2)}\n`);
    expect(JSON.parse(capture.text())).toEqual(result);
    expect(client.calls).toHaveLength(0);
  });

  it('without --json still reaches the command layer, not a local reimplementation', async () => {
    const result = { tab_id: 9, url: 'https://example.test/', reached: 'commit' };
    const commandSpy = vi.fn(
      async (_client: unknown, _args: unknown): Promise<typeof result> => result,
    );
    const capture = makeCapture();
    const program = buildBskCli({
      client: new FakeClient(),
      commandLayer: { navigate: commandSpy },
      stdout: capture.out,
      stderr: capture.err,
    });

    await parse(program, ['--session', 's9', 'navigate', 'https://example.test/path']);

    expect(commandSpy).toHaveBeenCalledTimes(1);
    expect((commandSpy.mock.calls[0] as unknown[])[1]).toEqual({
      sessionId: 's9',
      url: 'https://example.test/path',
      tabId: undefined,
    });
    // 输出带上实际使用的 session_id，让 agent 能核对操作的是哪个会话。
    expect(capture.text()).toBe('navigate ok session_id=s9 tab_id=9 url=https://example.test/ reached=commit\n');
  });

  it('auto-selects JSON when stdout is not a TTY', async () => {
    const result = { tab_id: 9, url: 'https://example.test/', reached: 'commit' };
    const capture = makeCapture(false);
    const program = buildBskCli({
      client: new FakeClient(),
      commandLayer: { navigate: async () => result },
      stdout: capture.out,
      stderr: capture.err,
    });

    await parse(program, ['--session', 's9', 'navigate', 'https://example.test/path']);

    expect(JSON.parse(capture.text())).toEqual(result);
  });

  it('honours --format text on a non-TTY stream', async () => {
    const result = { tab_id: 9, url: 'https://example.test/', reached: 'commit' };
    const capture = makeCapture(false);
    const program = buildBskCli({
      client: new FakeClient(),
      commandLayer: { navigate: async () => result },
      stdout: capture.out,
      stderr: capture.err,
    });

    await parse(program, [
      '--format', 'text', '--session', 's9', 'navigate', 'https://example.test/path',
    ]);

    expect(capture.text()).toContain('navigate ok session_id=s9');
  });

  it('treats --format json exactly like --json', async () => {
    const result = { tab_id: 9, url: 'https://example.test/', reached: 'commit' };
    const capture = makeCapture();
    const program = buildBskCli({
      client: new FakeClient(),
      commandLayer: { navigate: async () => result },
      stdout: capture.out,
      stderr: capture.err,
    });

    await parse(program, [
      '--format', 'json', '--session', 's9', 'navigate', 'https://example.test/path',
    ]);

    expect(JSON.parse(capture.text())).toEqual(result);
  });

  it('reads BSK_OUTPUT_FORMAT and lets explicit --format win', async () => {
    const previous = process.env.BSK_OUTPUT_FORMAT;
    process.env.BSK_OUTPUT_FORMAT = 'text';
    try {
      const result = { tab_id: 9, url: 'https://example.test/', reached: 'commit' };
      const fromEnv = makeCapture(false);
      const envProgram = buildBskCli({
        client: new FakeClient(),
        commandLayer: { navigate: async () => result },
        stdout: fromEnv.out,
        stderr: fromEnv.err,
      });
      await parse(envProgram, ['--session', 's9', 'navigate', 'https://example.test/']);
      expect(fromEnv.text()).toContain('navigate ok');

      const explicit = makeCapture(false);
      const explicitProgram = buildBskCli({
        client: new FakeClient(),
        commandLayer: { navigate: async () => result },
        stdout: explicit.out,
        stderr: explicit.err,
      });
      await parse(explicitProgram, [
        '--format', 'json', '--session', 's9', 'navigate', 'https://example.test/',
      ]);
      expect(JSON.parse(explicit.text())).toEqual(result);
    } finally {
      if (previous === undefined) delete process.env.BSK_OUTPUT_FORMAT;
      else process.env.BSK_OUTPUT_FORMAT = previous;
    }
  });

  it('lets BSK_AGENT_MODE force JSON even on a TTY', async () => {
    const previous = process.env.BSK_AGENT_MODE;
    process.env.BSK_AGENT_MODE = '1';
    try {
      const result = { tab_id: 9, url: 'https://example.test/', reached: 'commit' };
      const capture = makeCapture();
      const program = buildBskCli({
        client: new FakeClient(),
        commandLayer: { navigate: async () => result },
        stdout: capture.out,
        stderr: capture.err,
      });
      await parse(program, ['--session', 's9', 'navigate', 'https://example.test/']);
      expect(JSON.parse(capture.text())).toEqual(result);
    } finally {
      if (previous === undefined) delete process.env.BSK_AGENT_MODE;
      else process.env.BSK_AGENT_MODE = previous;
    }
  });

  it('renders snapshot text and metadata instead of a bare status line', async () => {
    const client = new FakeClient();
    client.onCall = async () => ({
      tab_id: 4,
      observation_id: 'obs-1',
      ref_count: 2,
      truncated: false,
      text: '@vom 1\nL1 page\n  @e1 button "搜索"',
    });
    const capture = makeCapture();
    const program = buildBskCli({ client, stdout: capture.out, stderr: capture.err });

    await parse(program, ['--session', 'xhs', 'snapshot']);

    expect(capture.text()).toBe(
      'snapshot ok session_id=xhs tab_id=4 observation_id=obs-1 ref_count=2 truncated=false\n'
      + '@vom 1\nL1 page\n  @e1 button "搜索"\n',
    );
  });

  it('uses BSK_SNAPSHOT_PROFILE for agent-mode snapshots', async () => {
    const previous = process.env.BSK_SNAPSHOT_PROFILE;
    process.env.BSK_SNAPSHOT_PROFILE = 'agent';
    try {
      const client = new FakeClient();
      client.onCall = async () => ({
        tab_id: 4,
        ref_count: 1,
        node_count: 3,
        tokens_saved: 120,
        truncated: false,
        text: '@vom 1\nL1 page\n  @e1 button "搜索"',
      });
      const capture = makeCapture();
      const program = buildBskCli({ client, stdout: capture.out, stderr: capture.err });

      await parse(program, ['--session', 'xhs', 'snapshot']);

      expect((client.calls[0]?.params as Record<string, unknown>).profile).toBe('agent');
      expect(capture.text()).toContain('node_count=3 tokens_saved=120');
    } finally {
      if (previous === undefined) delete process.env.BSK_SNAPSHOT_PROFILE;
      else process.env.BSK_SNAPSHOT_PROFILE = previous;
    }
  });

  it('renders cooperate sync ids and observation text', async () => {
    const client = new FakeClient();
    client.onCall = async () => ({
      context_id: 'ctx-1',
      tab_id: 5,
      observation: {
        observation_id: 'obs-1',
        ref_count: 2,
        truncated: false,
        text: '@vom 1\nL1 page\n  @e1 button "打开"',
      },
    });
    const capture = makeCapture();
    const program = buildBskCli({ client, stdout: capture.out, stderr: capture.err });

    await parse(program, ['--session', 'xhs', 'cooperate', 'sync']);

    expect(capture.text()).toBe(
      'cooperate ok session_id=xhs tab_id=5 context_id=ctx-1 observation_id=obs-1 '
      + 'ref_count=2 truncated=false\n'
      + '@vom 1\nL1 page\n  @e1 button "打开"\n',
    );
  });

  it('forwards cooperate settling bounds', async () => {
    const client = new FakeClient();
    client.onCall = async () => ({ context_id: 'ctx-1', stable: true, waited_ms: 215 });
    const program = buildBskCli({ client });

    await parse(program, [
      '--json',
      '--session',
      'xhs',
      'cooperate',
      'sync',
      '--wait-stable-ms',
      '200',
      '--max-wait-ms',
      '2000',
    ]);

    expect(client.calls[0]?.params).toMatchObject({
      wait_stable_ms: 200,
      max_wait_ms: 2000,
    });
  });

  it('dispatches through the shared command library for human output too', async () => {
    const client = new FakeClient();
    const capture = makeCapture();
    const program = buildBskCli({ client, stdout: capture.out, stderr: capture.err });

    await parse(program, ['--session', 's1', '--tab-id', '8', 'navigate', 'https://example.test/']);

    expect(client.calls).toEqual([
      expect.objectContaining({
        method: METHODS.toolNavigate,
        params: {
          session_id: 's1',
          url: 'https://example.test/',
          tab_id: 8,
          wait_until: 'load',
          timeout_ms: 30_000,
        },
      }),
    ]);
    expect(capture.text()).toBe('navigate ok session_id=s1 tab_id=3 url=https://example.test/ reached=load\n');
  });

  it('uses --relay / --browser to create a client only when the command executes', async () => {
    const client = new FakeClient();
    const factory = vi.fn(async () => client);
    const capture = makeCapture();
    const program = buildBskCli({ clientFactory: factory, stdout: capture.out, stderr: capture.err });

    expect(factory).not.toHaveBeenCalled();
    await parse(program, [
      '--relay',
      'wss://relay.example/ws',
      '--browser',
      'browser-1',
      'browsers',
    ]);

    expect(factory).toHaveBeenCalledWith({ url: 'wss://relay.example/ws', browserId: 'browser-1' });
    expect(client.calls[0]?.method).toBe(METHODS.browserList);
  });

  it.each(['upload', 'download'] as const)(
    'registers %s but clearly rejects it before opening the relay',
    async (name) => {
      const factory = vi.fn(async () => new FakeClient());
      const capture = makeCapture();
      const program = buildBskCli({ clientFactory: factory, stdout: capture.out, stderr: capture.err });

      await expect(parse(program, [name])).rejects.toThrow(/unsupported over remote relay/i);
      expect(factory).not.toHaveBeenCalled();
    },
  );

  it('wires session and tab subcommands to the command layer functions', async () => {
    const sessionList = vi.fn(async (_client: unknown) => ({ sessions: [] }));
    const tabList = vi.fn(async (_client: unknown, _args: unknown) => ({ tabs: [] }));
    const capture = makeCapture();
    const program = buildBskCli({
      client: new FakeClient(),
      commandLayer: { sessionList, tabList },
      stdout: capture.out,
      stderr: capture.err,
    });

    await parse(program, ['session', 'list']);
    await parse(program, ['--session', 's1', 'tab', 'list']);

    expect(sessionList).toHaveBeenCalledTimes(1);
    expect(tabList).toHaveBeenCalledTimes(1);
    expect((tabList.mock.calls[0] as unknown[])[1]).toEqual({ sessionId: 's1', scope: 'all' });
  });

  it('passes parsed command options through to the library call', async () => {
    const client = new FakeClient();
    const capture = makeCapture();
    const program = buildBskCli({ client, stdout: capture.out, stderr: capture.err });

    await parse(program, [
      '--session',
      's1',
      'click',
      '@e3',
      '--button',
      'right',
      '--click-count',
      '2',
      '--modifiers',
      'ctrl,shift',
    ]);

    expect(client.calls[0]).toMatchObject({
      method: METHODS.toolClick,
      params: {
        session_id: 's1',
        ref: '@e3',
        button: 'right',
        click_count: 2,
        modifiers: ['ctrl', 'shift'],
      },
    });
  });

  it('aborts an in-flight library call and exits inside the two-second budget', async () => {
    const client = new FakeClient();
    client.emulateAbortCancel = true;
    const capture = makeCapture();
    const program = buildBskCli({ client, stdout: capture.out, stderr: capture.err });

    const started = Date.now();
    const running = parse(program, ['--session', 's1', 'snapshot']);
    await vi.waitFor(() => expect(client.calls).toHaveLength(1));
    process.emit('SIGINT');

    await expect(running).rejects.toMatchObject({ code: 'cancelled' });
    expect(client.calls[0]?.options?.signal?.aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(client.cancels).toEqual([expect.any(String)]);
    expect(SIGINT_GRACE_MS).toBeLessThan(2_000);
  });

  it('validates relay URLs before the client factory is invoked', async () => {
    const factory = vi.fn(async () => new FakeClient());
    const program = buildBskCli({ clientFactory: factory });

    await expect(parse(program, ['--relay', 'https://relay.example', 'browsers'])).rejects.toThrow(
      /must use ws:\/\/ or wss:\/\//,
    );
    expect(factory).not.toHaveBeenCalled();
  });
});

describe('bsk session handling', () => {
  it('hoists root options that the model wrote after the subcommand', () => {
    expect(hoistRootOptions([
      'click',
      '@e3',
      '--session',
      's1',
      '--context',
      'ctx',
      '--depends-on',
      '@e2',
      '--json',
    ])).toEqual([
      '--session',
      's1',
      '--context',
      'ctx',
      '--depends-on',
      '@e2',
      '--json',
      'click',
      '@e3',
    ]);
  });

  it('leaves --url alone because tab create owns that option', () => {
    expect(hoistRootOptions(['tab', 'create', '--url', 'https://example.test'])).toEqual([
      'tab',
      'create',
      '--url',
      'https://example.test',
    ]);
  });

  it('leaves extract output --format with the extract subcommand', () => {
    expect(hoistRootOptions([
      'extract',
      'table',
      '--format',
      'csv',
      '--session',
      's1',
    ])).toEqual([
      '--session',
      's1',
      'extract',
      'table',
      '--format',
      'csv',
    ]);
    expect(hoistRootOptions([
      '--format',
      'text',
      'extract',
      'table',
      '--format',
      'csv',
    ])).toEqual([
      '--format',
      'text',
      'extract',
      'table',
      '--format',
      'csv',
    ]);
  });

  it('accepts focus before or after session start through the root alias', async () => {
    for (const argv of [
      ['--session', 's1', '--foreground', 'session', 'start'],
      hoistRootOptions(['--session', 's1', 'session', 'start', '--focus']),
    ]) {
      const client = new FakeClient();
      client.onCall = async () => ({ agent_window_id: 7 });
      const program = buildBskCli({ client });

      await parse(program, argv);

      expect((client.calls[0]?.params as Record<string, unknown>).focused).toBe(true);
    }
  });

  it('maps root --no-focus to focused=false', async () => {
    const client = new FakeClient();
    client.onCall = async () => ({ agent_window_id: 7 });
    const program = buildBskCli({ client });

    await parse(program, hoistRootOptions([
      '--session', 's1', 'session', 'start', '--no-focus',
    ]));

    expect((client.calls[0]?.params as Record<string, unknown>).focused).toBe(false);
  });

  it('accepts a session written after the subcommand', async () => {
    const client = new FakeClient();
    const program = buildBskCli({ client });

    await parse(program, hoistRootOptions(['click', '@e3', '--session', 's1']));

    const call = client.calls.at(-1);
    expect(call?.method).toBe('tool.click');
    expect((call?.params as { session_id?: string }).session_id).toBe('s1');
  });

  it('reads view files locally without creating a relay client', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bsk-view-'));
    const file = path.join(dir, 'saved.json');
    await fs.promises.writeFile(file, JSON.stringify({
      context_id: 'ctx-1',
      tab_id: 7,
      observation: {
        text: '@vom 1\nL1 page\n  @e1 button "订单号"',
        observation_id: 'obs-1',
        truncated: false,
      },
    }));
    const factory = vi.fn(async () => new FakeClient());
    const capture = makeCapture();
    const program = buildBskCli({
      clientFactory: factory,
      stdout: capture.out,
      stderr: capture.err,
    });

    await parse(program, ['view', file, '--find', '订单号', '--line-count', '2']);

    expect(factory).not.toHaveBeenCalled();
    expect(JSON.parse(capture.text())).toMatchObject({
      historical: true,
      browser_calls: 0,
      source_context_id: 'ctx-1',
      matching_lines: [3],
    });
  });

  it('emits raw CSV for extract without appending a human status line', async () => {
    const client = new FakeClient();
    client.onCall = async () => ({
      schema_version: 1,
      kind: 'table',
      tab_id: 7,
      source: {
        page_url: 'https://example.test/',
        frame_url: 'https://example.test/',
        frame_id: 'main',
        title: 'Orders',
        captured_at: '2026-11-07T00:00:00Z',
      },
      columns: [
        { key: 'c1', name: 'Order', header_path: ['Order'], name_source: 'header' },
      ],
      rows: [{ c1: 'A1' }],
      row_sources: [{ row: 0, source_row: 2, row_kind: 'data', locator: 'tr:nth-child(2)' }],
      spans: [],
      coverage: {
        scope: 'loaded_dom',
        rows_returned: 1,
        truncated: false,
        dataset_complete: 'unknown',
      },
      warnings: [],
    });
    const capture = makeCapture();
    const program = buildBskCli({ client, stdout: capture.out, stderr: capture.err });

    await parse(program, [
      '--session',
      's1',
      'extract',
      'table',
      '--selector',
      '#orders',
      '--format',
      'csv',
    ]);

    expect(capture.text()).toBe(
      'Order,_source_url,_source_frame_url,_source_row\r\n'
      + 'A1,https://example.test/,https://example.test/,2\r\n',
    );
  });

  it('injects global action evidence into wire params before the RPC', async () => {
    const client = new FakeClient();
    const program = buildBskCli({ client });

    await parse(program, [
      '--session',
      's1',
      '--context',
      'ctx-1',
      '--observation',
      'obs-1',
      '--depends-on',
      '@e2',
      '--depends-on',
      '@e5',
      '--expect',
      '[{"target":"#ready","field":"exists","equals":true}]',
      'click',
      '@e1',
    ]);

    expect(client.calls.at(-1)?.params).toMatchObject({
      session_id: 's1',
      ref: '@e1',
      context_id: 'ctx-1',
      observation_id: 'obs-1',
      depends_on: ['@e2', '@e5'],
      expect: [{ target: '#ready', field: 'exists', equals: true }],
    });
  });

  it('rejects invalid --expect before opening the relay', async () => {
    const factory = vi.fn(async () => new FakeClient());
    const program = buildBskCli({ clientFactory: factory });

    await expect(parse(program, [
      '--expect',
      '{}',
      '--session',
      's1',
      'click',
      '@e1',
    ])).rejects.toThrow(/must be a JSON array/);
    expect(factory).not.toHaveBeenCalled();
  });

  it('does not recover from unrelated failures', async () => {
    const client = new FakeClient();
    client.onCall = async () => {
      throw new BskRpcError({ code: 'cdp_failed', message: 'no target' });
    };
    const program = buildBskCli({ client });

    await expect(parse(program, ['--session', 's1', 'click', '@e3'])).rejects.toMatchObject({
      code: 'cdp_failed',
    });
    expect(client.calls.map((call) => call.method)).toEqual(['tool.click']);
  });

  it('re-synchronizes and retries a reversible action once when no effect was applied', async () => {
    const client = new FakeClient();
    let navigationAttempts = 0;
    client.onCall = async (method) => {
      if (method === METHODS.toolNavigateBack) {
        navigationAttempts += 1;
        if (navigationAttempts === 1) {
          throw new BskRpcError({
            code: 'permission_denied',
            message: 'control context is stale',
            data: {
              reason: 'control_context_invalid',
              effect_state: 'none',
            },
          });
        }
        return { tab_id: 3, url: 'https://example.test/previous', reached: 'load' };
      }
      if (method === METHODS.toolCooperate) {
        return {
          context_id: 'ctx-new',
          observation: {
            observation_id: 'obs-new',
            ref_count: 1,
            truncated: false,
            text: '@vom 1\nL1 page',
          },
        };
      }
      throw new Error(`unexpected method ${method}`);
    };
    const program = buildBskCli({ client });

    await parse(program, ['--session', 's1', '--tab-id', '3', 'navigate-back']);

    expect(client.calls.map((call) => call.method)).toEqual([
      METHODS.toolNavigateBack,
      METHODS.toolCooperate,
      METHODS.toolNavigateBack,
    ]);
    expect((client.calls[2]?.params as Record<string, unknown>)).toMatchObject({
      context_id: 'ctx-new',
      observation_id: 'obs-new',
    });
  });

  it('never auto-retries a write even when the failure says effect_state=none', async () => {
    const client = new FakeClient();
    client.onCall = async () => {
      throw new BskRpcError({
        code: 'permission_denied',
        message: 'control context is stale',
        data: {
          reason: 'control_context_invalid',
          effect_state: 'none',
        },
      });
    };
    const program = buildBskCli({ client });

    await expect(parse(program, ['--session', 's1', 'click', '@e3'])).rejects.toMatchObject({
      code: 'permission_denied',
    });
    expect(client.calls.map((call) => call.method)).toEqual([METHODS.toolClick]);
  });

  it('does not auto-retry a reversible action when the effect is unknown', async () => {
    const client = new FakeClient();
    client.onCall = async () => {
      throw new BskRpcError({
        code: 'permission_denied',
        message: 'control context is stale',
        data: {
          reason: 'control_context_invalid',
          effect_state: 'unknown',
        },
      });
    };
    const program = buildBskCli({ client });

    await expect(
      parse(program, ['--session', 's1', 'navigate-back']),
    ).rejects.toMatchObject({ code: 'permission_denied' });
    expect(client.calls.map((call) => call.method)).toEqual([METHODS.toolNavigateBack]);
  });

  it('starts a session through the extension-level method and reports the session id', async () => {
    const client = new FakeClient();
    client.onCall = async () => ({ agent_window_id: 7, interaction: { mode: 'auto' } });
    const capture = makeCapture();
    const program = buildBskCli({ client, stdout: capture.out, stderr: capture.err });

    await parse(program, ['--session', 's1', '--json', 'session', 'start']);

    expect(client.calls.map((call) => call.method)).toEqual(['tool.session_start']);
    expect((client.calls[0]?.params as { session_id?: string }).session_id).toBe('s1');
    expect(JSON.parse(capture.text())).toMatchObject({ session_id: 's1', agent_window_id: 7 });
  });

  it('renders session start metadata in text mode', async () => {
    const client = new FakeClient();
    client.onCall = async () => ({
      agent_window_id: 7,
      browser_instance_id: 'browser-1',
    });
    const capture = makeCapture();
    const program = buildBskCli({ client, stdout: capture.out, stderr: capture.err });

    await parse(program, ['--session', 's1', 'session', 'start']);

    expect(capture.text()).toBe(
      'session start ok session_id=s1 browser_instance_id=browser-1 agent_window_id=7\n',
    );
  });

  it('hoists --relay written after the subcommand', () => {
    expect(hoistRootOptions(['tab', 'list', '--relay', 'wss://relay.example/ws'])).toEqual([
      '--relay',
      'wss://relay.example/ws',
      'tab',
      'list',
    ]);
  });

  it('passes tab create --url to the subcommand instead of the root relay option', async () => {
    const client = new FakeClient();
    const program = buildBskCli({ client });

    await parse(program, ['--session', 's1', 'tab', 'create', '--url', 'https://example.test']);

    expect(client.calls.map((call) => call.method)).toEqual(['tool.tab_create']);
    expect(program.options.map((option) => option.long)).toContain('--relay');
    expect(program.options.map((option) => option.long)).not.toContain('--url');
    // 子命令自己也该有 --url，否则 --url 无处可去。
    const tabCreate = findCommand(program, 'tab').commands.find((c) => c.name() === 'create');
    expect(tabCreate?.options.map((option) => option.long)).toContain('--url');
    expect((client.calls[0]?.params as { url?: string }).url).toBe('https://example.test');
  });

  it('accepts a positional tab id for tab select and tab close', async () => {
    for (const [subcommand, method] of [
      ['select', 'tool.tab_select'],
      ['close', 'tool.tab_close'],
    ] as const) {
      const client = new FakeClient();
      const program = buildBskCli({ client });

      await parse(program, ['--session', 's1', 'tab', subcommand, '2038889396']);

      expect(client.calls.map((call) => call.method)).toEqual([method]);
      expect((client.calls[0]?.params as { tab_id?: number }).tab_id).toBe(2038889396);
    }
  });

  it('wires tab borrow and tab return to their methods', async () => {
    for (const [subcommand, method] of [
      ['borrow', 'tool.tab_borrow'],
      ['return', 'tool.tab_return'],
    ] as const) {
      const client = new FakeClient();
      const program = buildBskCli({ client });

      await parse(program, ['--session', 's1', 'tab', subcommand, '2038889954']);

      expect(client.calls.map((call) => call.method)).toEqual([method]);
      expect((client.calls[0]?.params as { tab_id?: number }).tab_id).toBe(2038889954);
    }
  });

  it('forwards --timeout to confirmation_timeout_ms and budgets the transport for it', async () => {
    const client = new FakeClient();
    const program = buildBskCli({ client });

    await parse(program, ['--session', 's1', 'tab', 'borrow', '7', '--timeout', '90s']);

    expect((client.calls[0]?.params as { confirmation_timeout_ms?: number }).confirmation_timeout_ms)
      .toBe(90_000);
    // 确认等待 + 移动标签的 15s + cancel 2s + 传输余量 5s。
    expect(client.calls[0]?.options?.timeoutMs).toBe(90_000 + 22_000);
  });

  it('warns that --no-confirm has no effect instead of silently ignoring it', async () => {
    const client = new FakeClient();
    const capture = makeCapture();
    const program = buildBskCli({ client, stdout: capture.out, stderr: capture.err });

    await parse(program, ['--session', 's1', 'tab', 'borrow', '7', '--no-confirm']);

    // 仍然照常发请求：这个开关是 legacy，扩展说了算。
    expect(client.calls.map((call) => call.method)).toEqual(['tool.tab_borrow']);
    expect(capture.errorText()).toContain('--no-confirm is deprecated');
  });

  it('rejects an unknown mouse button before any relay call', async () => {
    const client = new FakeClient();
    const program = buildBskCli({ client });

    await expect(parse(program, ['--session', 's1', 'click', '@e3', '--button', 'up'])).rejects.toThrow(
      /--button/,
    );
    expect(client.calls).toEqual([]);
  });

  it('treats an explicit start on an existing id as a no-op instead of restarting', async () => {
    const client = new FakeClient();
    client.onCall = async (method) => {
      if (method === 'tool.session_start') {
        // Java 侧按一次 run 注入固定 session id，重复 start 是常态。
        throw new BskRpcError({
          code: 'protocol_error',
          message: '[bh] session s1 already exists',
        });
      }
      return {};
    };
    const capture = makeCapture();
    const program = buildBskCli({ client, stdout: capture.out, stderr: capture.err });

    await parse(program, ['--session', 's1', '--json', 'session', 'start']);

    // 幂等：不 stop、不重建。session stop 会关掉用户正在看的 Agent Window，
    // 反复调用时会反复关开。
    expect(client.calls.map((call) => call.method)).toEqual(['tool.session_start']);
    expect(JSON.parse(capture.text())).toMatchObject({ session_id: 's1', reused: true });
  });

  it('generates a fresh session id when the agent did not pass --session', async () => {
    const client = new FakeClient();
    client.onCall = async () => ({ agent_window_id: 1 });
    const capture = makeCapture();

    // 模拟 Java 注入的默认会话：来自 env，不是命令行显式给的。
    const previous = process.env.OPENCLI_BSK_SESSION_ID;
    process.env.OPENCLI_BSK_SESSION_ID = 'java-injected';
    try {
      const program = buildBskCli({ client, stdout: capture.out, stderr: capture.err });
      await parse(program, ['--json', 'session', 'start']);
    } finally {
      if (previous === undefined) delete process.env.OPENCLI_BSK_SESSION_ID;
      else process.env.OPENCLI_BSK_SESSION_ID = previous;
    }

    // agent 没指定 → 新建一个，而不是挤进注入的那个会话。
    const sent = (client.calls[0]?.params as { session_id?: string }).session_id;
    expect(sent).toBeDefined();
    expect(sent).not.toBe('java-injected');
    expect(JSON.parse(capture.text()).session_id).toBe(sent);
  });

  it('creates the named session on first use, like OpenCLI leases', async () => {
    const client = new FakeClient();
    let attempts = 0;
    client.onCall = async (method) => {
      if (method === 'tool.click') {
        attempts += 1;
        // 第一次：会话还不存在。
        if (attempts === 1) throw new BskRpcError({ code: 'not_found', message: 'session 小红书 unknown' });
        return { ok: true };
      }
      return { agent_window_id: 7 };
    };
    const program = buildBskCli({ client });

    // agent 直接用名字操作，不需要先 session start。
    await parse(program, ['--session', '小红书', 'click', '@e3']);

    expect(client.calls.map((call) => call.method)).toEqual([
      'tool.click',
      'tool.session_start',
      'tool.click',
    ]);
    // 补建用的是 agent 给的那个名字，不是生成的新 id。
    expect((client.calls[1]?.params as { session_id?: string }).session_id).toBe('小红书');
  });

  it('requires --session on every tool command', async () => {
    const client = new FakeClient();
    const program = buildBskCli({ client });

    // 对齐 OpenCLI 的 <session> 位置参数：会话名是必需的身份。
    await expect(parse(program, ['click', '@e3'])).rejects.toThrow(/requires --session/);
    expect(client.calls).toEqual([]);
  });
});

describe('bsk browser primitives (extension-only methods)', () => {
  it('sends cookies scoped by --domain', async () => {
    const client = new FakeClient();
    const program = buildBskCli({ client });

    await parse(program, ['--session', 's1', 'cookies', '--domain', 'example.test']);

    expect(client.calls).toEqual([
      expect.objectContaining({
        method: 'tool.cookies',
        params: { session_id: 's1', domain: 'example.test' },
      }),
    ]);
  });

  it('sends frames with just the session', async () => {
    const client = new FakeClient();
    const program = buildBskCli({ client });

    await parse(program, ['--session', 's1', 'frames']);

    expect(client.calls).toEqual([
      expect.objectContaining({ method: 'tool.frames', params: { session_id: 's1' } }),
    ]);
  });

  it('parses --params as a JSON object for cdp', async () => {
    const client = new FakeClient();
    const program = buildBskCli({ client });

    await parse(program, [
      '--session',
      's1',
      'cdp',
      'Page.getLayoutMetrics',
      '--params',
      '{"a":1}',
    ]);

    expect(client.calls).toEqual([
      expect.objectContaining({
        method: 'tool.cdp',
        params: { session_id: 's1', method: 'Page.getLayoutMetrics', params: { a: 1 } },
      }),
    ]);
  });

  it('rejects --params that is not a JSON object', async () => {
    const client = new FakeClient();
    const program = buildBskCli({ client });

    await expect(
      parse(program, ['--session', 's1', 'cdp', 'DOM.getDocument', '--params', '[1,2]']),
    ).rejects.toThrow(/must be a JSON object/);
    expect(client.calls).toEqual([]);
  });

  it('recognises the extension-only methods as known', async () => {
    const { isMethod } = await import('./bsk/methods.js');
    expect(isMethod('tool.cookies')).toBe(true);
    expect(isMethod('tool.frames')).toBe(true);
    expect(isMethod('tool.cdp')).toBe(true);
  });
});

describe('bsk local transport', () => {
  it('uses system.status for local status', async () => {
    const client = new FakeClient();
    client.onCall = async (method) => {
      expect(method).toBe(METHODS.systemStatus);
      return { daemon_version: '0.4.2', browsers: [] };
    };
    const capture = makeCapture();
    const program = buildBskCli({ client, stdout: capture.out, stderr: capture.err });

    await parse(program, ['--transport', 'local', '--json', 'status']);

    expect(JSON.parse(capture.text())).toMatchObject({ daemon_version: '0.4.2' });
    expect(client.calls[0]).toMatchObject({
      method: METHODS.systemStatus,
      params: undefined,
    });
  });

  it('selects the local factory options without requiring a relay URL', async () => {
    const factory = vi.fn(async () => new FakeClient());
    const program = buildBskCli({ clientFactory: factory });

    await parse(program, [
      '--transport',
      'local',
      '--daemon-socket',
      String.raw`\\.\pipe\bsk-test-cli`,
      'browsers',
    ]);

    expect(factory).toHaveBeenCalledWith({
      transport: 'local',
      daemonSocket: String.raw`\\.\pipe\bsk-test-cli`,
    });
  });

  it('starts a local session with session.start and returns the daemon id', async () => {
    const client = new FakeClient();
    client.onCall = async (method) => {
      expect(method).toBe(METHODS.sessionStart);
      return {
        session_id: 'daemon-s1',
        browser_instance_id: 'browser-1',
        agent_window_id: 7,
      };
    };
    const capture = makeCapture();
    const program = buildBskCli({ client, stdout: capture.out, stderr: capture.err });

    await parse(program, ['--transport', 'local', '--json', 'session', 'start']);

    expect((client.calls[0]?.params as Record<string, unknown>)).not.toHaveProperty('session_id');
    expect(JSON.parse(capture.text())).toMatchObject({
      session_id: 'daemon-s1',
      browser_instance_id: 'browser-1',
    });
  });

  it('forwards a caller-chosen session id on local session start', async () => {
    const client = new FakeClient();
    client.onCall = async (method) => {
      expect(method).toBe(METHODS.sessionStart);
      return {
        session_id: 'task-alpha',
        browser_instance_id: 'browser-1',
        agent_window_id: 7,
      };
    };
    const program = buildBskCli({ client });

    await parse(program, [
      '--transport', 'local', '--session', 'task-alpha', 'session', 'start',
    ]);

    expect(client.calls[0]?.params).toMatchObject({ session_id: 'task-alpha' });
  });

  it('uses daemon-level session.stop locally', async () => {
    const client = new FakeClient();
    client.onCall = async (method) => {
      expect(method).toBe(METHODS.sessionStop);
      return { stopped: ['s1'] };
    };
    const program = buildBskCli({ client });

    await parse(program, ['--transport', 'local', '--session', 's1', 'session', 'stop']);

    expect(client.calls.map((call) => call.method)).toEqual([METHODS.sessionStop]);
    expect(client.calls[0]?.params).toEqual({ session_id: 's1', all: false });
  });

  it('rejects extension-only primitives locally before any RPC', async () => {
    const client = new FakeClient();
    const program = buildBskCli({ client });

    await expect(
      parse(program, ['--transport', 'local', '--session', 's1', 'cookies']),
    ).rejects.toThrow(/only available with --transport remote/);
    expect(client.calls).toEqual([]);
  });

  it('reports local capabilities without opening a client', async () => {
    const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bsk-capabilities-'));
    const factory = vi.fn(async () => new FakeClient());
    const capture = makeCapture();
    const program = buildBskCli({
      clientFactory: factory,
      stdout: capture.out,
      stderr: capture.err,
    });

    try {
      await parse(program, [
        '--transport',
        'local',
        '--bsk-home',
        home,
        '--json',
        'capabilities',
      ]);
    } finally {
      await fs.promises.rm(home, { recursive: true, force: true });
    }

    expect(factory).not.toHaveBeenCalled();
    expect(JSON.parse(capture.text())).toMatchObject({
      transport: 'local',
      commands: {
        snapshot: true,
        upload: true,
        cookies: false,
        cdp: false,
      },
      unsupported_reason: {
        cookies: 'remote_only_security',
      },
    });
  });

  it('diagnoses an offline local daemon without opening a client', async () => {
    const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bsk-doctor-'));
    const socketPath = path.join(home, 'missing.sock');
    await fs.promises.writeFile(
      path.join(home, 'daemon.json'),
      JSON.stringify({ sock_path: socketPath, version: '0.4.2', pid: 123 }),
    );
    const factory = vi.fn(async () => new FakeClient());
    const capture = makeCapture();
    const program = buildBskCli({
      clientFactory: factory,
      stdout: capture.out,
      stderr: capture.err,
    });

    try {
      await parse(program, [
        '--transport',
        'local',
        '--bsk-home',
        home,
        '--json',
        'doctor',
      ]);
    } finally {
      await fs.promises.rm(home, { recursive: true, force: true });
    }

    expect(factory).not.toHaveBeenCalled();
    expect(JSON.parse(capture.text())).toMatchObject({
      transport: 'local',
      healthy: false,
      daemon_json: { exists: true },
      daemon_version: '0.4.2',
    });
  });

  it('rejects --relay together with local transport before opening a client', async () => {
    const factory = vi.fn(async () => new FakeClient());
    const program = buildBskCli({ clientFactory: factory });

    await expect(
      parse(program, ['--transport', 'local', '--relay', 'wss://relay.example', 'browsers']),
    ).rejects.toThrow(/only valid with --transport remote/);
    expect(factory).not.toHaveBeenCalled();
  });

  it('uploads local files through the daemon transfer methods', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bsk-local-upload-'));
    const file = path.join(dir, 'note.txt');
    await fs.promises.writeFile(file, 'hello');
    const client = new FakeClient();
    client.onCall = async (method, params) => {
      if (method === METHODS.transferBegin) return { transfer_id: 'tr-1', chunk_size: 3 };
      if (method === METHODS.transferChunk) {
        return { next_offset: (params as { offset: number }).offset + 3 };
      }
      if (method === METHODS.transferFinish) return {};
      if (method === METHODS.toolUpload) return { tab_id: 4, file_names: ['note.txt'] };
      return {};
    };
    const program = buildBskCli({ client });

    await parse(program, [
      '--transport', 'local', '--session', 's1', 'upload', '#drop', '--file', file,
    ]);

    expect(client.calls.map((call) => call.method)).toEqual([
      METHODS.transferBegin,
      METHODS.transferChunk,
      METHODS.transferChunk,
      METHODS.transferFinish,
      METHODS.toolUpload,
    ]);
    expect(client.calls.at(-1)?.params).toMatchObject({
      session_id: 's1',
      selector: '#drop',
      files: [{ transfer_id: 'tr-1', name: 'note.txt' }],
    });
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  it('downloads local files and writes --out through transfer.read', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bsk-local-download-'));
    const out = path.join(dir, 'download.bin');
    const client = new FakeClient();
    client.onCall = async (method) => {
      if (method === METHODS.toolDownload) return { transfer_id: 'tr-2' };
      if (method === METHODS.transferRead) {
        return {
          next_offset: 5,
          eof: true,
          data_base64: Buffer.from('hello').toString('base64'),
        };
      }
      if (method === METHODS.transferRelease) return { released: true };
      return {};
    };
    const program = buildBskCli({ client });

    await parse(program, [
      '--transport', 'local', '--session', 's1', 'download', '#link', '--out', out,
    ]);

    expect(await fs.promises.readFile(out, 'utf8')).toBe('hello');
    expect(client.calls.map((call) => call.method)).toEqual([
      METHODS.toolDownload,
      METHODS.transferRead,
      METHODS.transferRelease,
    ]);
    await fs.promises.rm(dir, { recursive: true, force: true });
  });
});

describe('bsk failure rendering', () => {
  async function runWithFailure(error: unknown) {
    const client = new FakeClient();
    client.onCall = async () => {
      throw error;
    };
    const capture = makeCapture();
    const code = await runBskCli(
      ['node', 'bsk', '--session', 's1', 'click', '@e3'],
      { client, stdout: capture.out, stderr: capture.err },
    );
    return { code, text: capture.errorText() };
  }

  it('keeps the original first line and appends hint + retry', async () => {
    const { BskRpcError } = await import('./bsk/errors.js');
    const { text } = await runWithFailure(
      new BskRpcError({ code: 'cdp_failed', message: 'Detached while handling command' }),
    );

    const lines = text.trimEnd().split('\n');
    // Nothing that parsed the old single-line format may break.
    expect(lines[0]).toBe('Error: cdp_failed: Detached while handling command');
    expect(lines[1]).toMatch(/^Hint: .+/);
    expect(lines[2]).toBe('Retry: unsafe_to_retry');
  });

  it('marks a stale ref as retry-after-fix', async () => {
    const { BskRpcError } = await import('./bsk/errors.js');
    const { text } = await runWithFailure(
      new BskRpcError({ code: 'not_found', message: 'ref @e3 unknown for tab 4 in session s1' }),
    );

    expect(text).toContain('Retry: retry_after_fix');
    expect(text).toMatch(/observe again/);
  });

  it('marks an attach failure as safe to retry', async () => {
    const { BskRpcError } = await import('./bsk/errors.js');
    const { text } = await runWithFailure(
      new BskRpcError({ code: 'cdp_failed', message: 'attach failed' }),
    );

    expect(text).toContain('Retry: safe_to_retry');
  });

  it('always emits all three lines, even for an unexpected error', async () => {
    const { text } = await runWithFailure(new Error('boom'));

    const lines = text.trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('Error: boom');
    expect(lines[1]).toMatch(/^Hint: /);
    expect(lines[2]).toBe('Retry: fatal');
  });

  it('emits a structured envelope when --json is set', async () => {
    const { BskRpcError } = await import('./bsk/errors.js');
    const client = new FakeClient();
    client.onCall = async () => {
      throw new BskRpcError({ code: 'cdp_failed', message: 'Detached while handling command' });
    };
    const capture = makeCapture();

    await runBskCli(
      ['node', 'bsk', '--json', '--session', 's1', 'click', '@e3'],
      { client, stdout: capture.out, stderr: capture.err },
    );

    const parsed = JSON.parse(capture.errorText()) as { error: Record<string, unknown> };
    expect(parsed.error).toMatchObject({
      code: 'cdp_failed',
      message: 'Detached while handling command',
      retry: 'unsafe_to_retry',
    });
    expect(String(parsed.error.hint)).toMatch(/Inspect the page state/);
    // The human-readable three-line form must not leak into JSON mode.
    expect(capture.errorText()).not.toContain('Error:');
  });

  it('preserves rpc data and id in JSON failures', async () => {
    const { BskRpcError } = await import('./bsk/errors.js');
    const client = new FakeClient();
    client.onCall = async () => {
      throw new BskRpcError({
        code: 'permission_denied',
        message: 'This action requires a valid control context',
        data: {
          reason: 'control_context_invalid',
          phase: 'precondition',
          effect_state: 'none',
          recovery: 'auto_sync',
        },
      }, 'rpc-123');
    };
    const capture = makeCapture(false);

    await runBskCli(
      ['node', 'bsk', '--format', 'json', '--session', 's1', 'click', '@e3'],
      { client, stdout: capture.out, stderr: capture.err },
    );

    expect(JSON.parse(capture.errorText())).toMatchObject({
      error: {
        code: 'permission_denied',
        rpc_id: 'rpc-123',
        data: {
          reason: 'control_context_invalid',
          effect_state: 'none',
        },
        reason: 'control_context_invalid',
        retry: 'retry_after_fix',
      },
    });
  });

  it('uses the conflict error rather than silently preferring --json or --format text', async () => {
    const capture = makeCapture();
    const code = await runBskCli(
      ['node', 'bsk', '--json', '--format', 'text', '--session', 's1', 'click', '@e3'],
      { client: new FakeClient(), stdout: capture.out, stderr: capture.err },
    );

    expect(code).toBe(2);
    expect(JSON.parse(capture.errorText())).toMatchObject({
      error: {
        message: '--json conflicts with --format text',
        retry: 'retry_after_fix',
      },
    });
  });
});

describe('bsk screenshot file output', () => {
  const PNG_BYTES = Buffer.from('fake-png-bytes');

  it('writes the viewport capture to --out and reports it as a relative artifact', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bsk-shot-'));
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    const client = new FakeClient();
    const capture = makeCapture();
    const program = buildBskCli({
      client,
      stdout: capture.out,
      stderr: capture.err,
      commandLayer: {
        screenshot: async () => ({
          image_base64: PNG_BYTES.toString('base64'),
          width: 10,
          height: 20,
          format: 'png',
          tab_id: 7,
        }),
      },
    });

    try {
      await parse(program, ['--json', '--session', 's1', 'screenshot', '--out', 'shots/a.png']);

      expect(await fs.promises.readFile(path.join(dir, 'shots/a.png'))).toEqual(PNG_BYTES);
      const parsed = JSON.parse(capture.text()) as Record<string, unknown>;
      // 协议层只认相对路径：绝对路径会被 CliArtifactCandidateParser 直接丢弃。
      expect(parsed.path).toBe('shots/a.png');
      expect(parsed.byte_size).toBe(PNG_BYTES.length);
      expect(parsed.artifacts).toEqual([
        { relativePath: 'shots/a.png', size: PNG_BYTES.length, mime: 'image/png' },
      ]);
    } finally {
      cwdSpy.mockRestore();
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it('defaults to a cwd-relative file when --out is omitted', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bsk-shot-'));
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    const client = new FakeClient();
    const capture = makeCapture();
    const program = buildBskCli({
      client,
      stdout: capture.out,
      stderr: capture.err,
      commandLayer: {
        screenshot: async () => ({
          image_base64: PNG_BYTES.toString('base64'),
          width: 1,
          height: 1,
          format: 'png',
          tab_id: 1,
        }),
      },
    });

    try {
      await parse(program, ['--json', '--session', 's1', 'screenshot']);

      const parsed = JSON.parse(capture.text()) as Record<string, unknown>;
      // 时间戳 + 序号：序号保证同毫秒的连续截图不互相覆盖。
      expect(parsed.path).toMatch(/^screenshot-\d+-\d+\.png$/);
      expect(parsed.byte_size).toBe(PNG_BYTES.length);
      expect(await fs.promises.readFile(path.join(dir, String(parsed.path)))).toEqual(PNG_BYTES);
    } finally {
      cwdSpy.mockRestore();
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it('stitches a full-page capture into one file and releases the capture', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bsk-shot-'));
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    const client = new FakeClient();
    const capture = makeCapture();
    const half = PNG_BYTES.subarray(0, 4);
    const rest = PNG_BYTES.subarray(4);
    const readCalls: number[] = [];
    const program = buildBskCli({
      client,
      stdout: capture.out,
      stderr: capture.err,
      commandLayer: {
        screenshotFullPage: async () => ({
          capture_id: 'cap-1',
          width: 10,
          height: 20,
          format: 'png',
          tab_id: 7,
          byte_size: PNG_BYTES.length,
        }),
        screenshotRead: async (_client, args) => {
          readCalls.push(args.offset);
          const first = args.offset === 0;
          return {
            data_base64: (first ? half : rest).toString('base64'),
            next_offset: first ? half.length : PNG_BYTES.length,
            eof: !first,
          };
        },
        screenshotRelease: async () => ({ released: true }),
      },
    });

    try {
      await parse(program, ['--json', '--session', 's1', 'screenshot', '--full-page', '--out', 'full.png']);

      expect(await fs.promises.readFile(path.join(dir, 'full.png'))).toEqual(PNG_BYTES);
      expect(readCalls).toEqual([0, half.length]);
      expect(JSON.parse(capture.text())).toMatchObject({
        path: 'full.png',
        byte_size: PNG_BYTES.length,
        artifacts: [{ relativePath: 'full.png', size: PNG_BYTES.length, mime: 'image/png' }],
      });
    } finally {
      cwdSpy.mockRestore();
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('bsk get-html file output', () => {
  const HTML = '<html><body><p>hello</p></body></html>';

  it('writes the page to --out and reports a receipt without echoing html', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bsk-html-'));
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    const capture = makeCapture();
    const program = buildBskCli({
      client: new FakeClient(),
      stdout: capture.out,
      stderr: capture.err,
      commandLayer: {
        getHtml: async () => ({
          html: HTML,
          truncated: false,
          byte_size: HTML.length,
          tab_id: 7,
        }),
      },
    });

    try {
      await parse(program, ['--json', '--session', 's1', 'get-html', '--out', 'snap/page.html']);

      expect(await fs.promises.readFile(path.join(dir, 'snap/page.html'), 'utf8')).toBe(HTML);
      const parsed = JSON.parse(capture.text()) as Record<string, unknown>;
      expect(parsed.html).toBeUndefined();
      expect(parsed.path).toBe('snap/page.html');
      expect(parsed.byte_size).toBe(HTML.length);
      expect(parsed.tab_id).toBe(7);
      expect(parsed.artifacts).toEqual([
        { relativePath: 'snap/page.html', size: Buffer.byteLength(HTML), mime: 'text/html' },
      ]);
    } finally {
      cwdSpy.mockRestore();
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it('still prints the page when --out is omitted', async () => {
    const capture = makeCapture();
    const program = buildBskCli({
      client: new FakeClient(),
      stdout: capture.out,
      stderr: capture.err,
      commandLayer: {
        getHtml: async () => ({
          html: HTML,
          truncated: false,
          byte_size: HTML.length,
          tab_id: 7,
        }),
      },
    });

    await parse(program, ['--json', '--session', 's1', 'get-html']);

    const parsed = JSON.parse(capture.text()) as Record<string, unknown>;
    expect(parsed.html).toBe(HTML);
    expect(parsed.path).toBeUndefined();
  });
});

describe('bsk screenshot write failures', () => {
  const PNG_BYTES = Buffer.from('fake-png-bytes');

  it('reports an unwritable --out as a fixable usage error, not a capture failure', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bsk-shot-fail-'));
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    const capture = makeCapture();
    // 把一个普通文件当目录用，mkdir 才会真的失败（空目录下 recursive mkdir 会成功）。
    await fs.promises.writeFile(path.join(dir, 'screenshot.png'), 'not-a-dir');
    // 必须走 runBskCli：buildBskCli + parse 只解析，不渲染失败。
    await runBskCli(
      ['node', 'bsk', '--json', '--session', 's1', 'screenshot', '--out', 'screenshot.png/shot.png'],
      {
        client: new FakeClient(),
        stdout: capture.out,
        stderr: capture.err,
        commandLayer: {
          screenshot: async () => ({
            image_base64: PNG_BYTES.toString('base64'),
            width: 1, height: 1, format: 'png', tab_id: 1,
          }),
        },
      },
    );

    const text = capture.errorText();
    expect(text).toContain('could not be written to');
    expect(text).toContain('--out');
    // 模型必须能看出「图截到了，只是没写下去」，而不是笼统的截图失败。
    expect(text).toContain(`captured (${PNG_BYTES.length} bytes)`);
    // Hint 行必须指向可执行的下一步，而不是「重试没意义」。
    expect(JSON.parse(text).error).toMatchObject({ retry: 'retry_after_fix' });
    cwdSpy.mockRestore();
    await fs.promises.rm(dir, { recursive: true, force: true });
  });
});

describe('bsk 0.4.2 command exit semantics', () => {
  it('returns exit 1 with the action receipt when step action fails', async () => {
    const client = new FakeClient();
    client.onCall = async (method) => {
      if (method === METHODS.toolClick) {
        throw new BskRpcError({ code: 'timeout', message: 'unknown outcome' });
      }
      throw new Error(`unexpected ${method}`);
    };
    const capture = makeCapture();
    const code = await runBskCli([
      'node',
      'bsk',
      '--json',
      '--session',
      's1',
      'step',
      '--action',
      'click',
      '--params',
      '{"ref":"@e1"}',
    ], {
      client,
      stdout: capture.out,
      stderr: capture.err,
    });

    expect(code).toBe(1);
    expect(JSON.parse(capture.text())).toMatchObject({
      ok: false,
      phase: 'action',
      action_replayed: false,
      rpc_calls: 1,
    });
    expect(client.calls.map((call) => call.method)).toEqual([METHODS.toolClick]);
  });

  it('keeps wait-for-element timeout at exit 0', async () => {
    const client = new FakeClient();
    client.onCall = async () => ({
      tab_id: 7,
      satisfied: false,
      attached: true,
      visible: false,
      elapsed_ms: 10_000,
    });
    const capture = makeCapture();
    const code = await runBskCli([
      'node',
      'bsk',
      '--json',
      '--session',
      's1',
      'wait-for-element',
      '#mask',
      '--state',
      'hidden',
    ], {
      client,
      stdout: capture.out,
      stderr: capture.err,
    });

    expect(code).toBe(0);
    expect(JSON.parse(capture.text())).toMatchObject({ satisfied: false });
  });
});
