import { describe, expect, it } from 'vitest';

import { BskRpcError } from './errors.js';
import { METHODS, type Method } from './methods.js';
import {
  openBskSession,
  resolveBskTransportKind,
  type BskSessionClient,
} from './transport.js';

interface Call {
  method: Method;
  params?: unknown;
}

class RecordingClient implements BskSessionClient {
  readonly calls: Call[] = [];
  closeCount = 0;

  constructor(
    private readonly reply: (method: Method, params?: unknown) => unknown = () => ({}),
  ) {}

  async call<T = unknown>(method: Method, params?: unknown): Promise<T> {
    this.calls.push({ method, params });
    return this.reply(method, params) as T;
  }

  async close(): Promise<void> {
    this.closeCount += 1;
  }
}

describe('resolveBskTransportKind', () => {
  it('defaults to remote and accepts both transports', () => {
    expect(resolveBskTransportKind(undefined)).toBe('remote');
    expect(resolveBskTransportKind('')).toBe('remote');
    expect(resolveBskTransportKind('local')).toBe('local');
    expect(resolveBskTransportKind('remote')).toBe('remote');
  });

  it('rejects an unknown transport instead of falling back', () => {
    expect(() => resolveBskTransportKind('uds')).toThrow(/must be "remote" or "local"/);
  });
});

describe('openBskSession', () => {
  it('uses daemon session methods for local transport', async () => {
    const client = new RecordingClient();
    const transport = await openBskSession(client, 'local', {
      sessionId: 'site:bilibili',
      browserId: 'browser-1',
    });

    expect(transport.sessionId).toBe('site:bilibili');
    expect(client.calls[0]).toMatchObject({
      method: METHODS.sessionStart,
      params: { session_id: 'site:bilibili', browser_instance_id: 'browser-1' },
    });

    await transport.call(METHODS.toolNavigate, { session_id: 'site:bilibili' });
    await transport.close();

    expect(client.calls.at(-1)).toMatchObject({
      method: METHODS.sessionStop,
      params: { session_id: 'site:bilibili', all: false },
    });
    expect(client.closeCount).toBe(1);
  });

  it('uses extension session methods for remote transport', async () => {
    const client = new RecordingClient();
    const transport = await openBskSession(client, 'remote', { sessionId: 'site:zhihu' });

    expect(client.calls[0]).toMatchObject({
      method: METHODS.toolSessionStart,
      params: { session_id: 'site:zhihu' },
    });

    await transport.close();
    expect(client.calls.at(-1)).toMatchObject({
      method: METHODS.toolSessionStop,
      params: { session_id: 'site:zhihu' },
    });
  });

  it('falls back to daemon session methods only for unknown_method', async () => {
    const client = new RecordingClient((method) => {
      if (method === METHODS.toolSessionStart || method === METHODS.toolSessionStop) {
        throw new BskRpcError({ code: 'unknown_method', message: 'not implemented' });
      }
      return {};
    });
    const transport = await openBskSession(client, 'remote', { sessionId: 'legacy' });

    expect(client.calls.map((call) => call.method)).toEqual([
      METHODS.toolSessionStart,
      METHODS.sessionStart,
    ]);

    await transport.close();
    expect(client.calls.slice(-2).map((call) => call.method)).toEqual([
      METHODS.toolSessionStop,
      METHODS.sessionStop,
    ]);
  });

  it('does not fall back on a real remote start failure and still closes the client', async () => {
    const client = new RecordingClient(() => {
      throw new BskRpcError({ code: 'invalid_params', message: 'bad request' });
    });

    await expect(openBskSession(client, 'remote')).rejects.toMatchObject({
      code: 'invalid_params',
    });
    expect(client.closeCount).toBe(1);
  });
});
