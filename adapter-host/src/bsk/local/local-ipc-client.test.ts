import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';

import { BskRpcError } from '../errors.js';
import { METHODS } from '../methods.js';
import { LocalIpcClient } from './local-ipc-client.js';

interface MockRequest {
  id: string;
  method: string;
  params?: unknown;
}

interface MockResponder {
  request: MockRequest;
  respond(result?: unknown): void;
  fail(error: { code: string; message: string; data?: unknown }): void;
  raw(text: string): void;
  drop(): void;
}

type MockHandler = (request: MockRequest, responder: MockResponder) => void | Promise<void>;

interface MockDaemon {
  socketPath: string;
  requests: MockRequest[];
  onRequest(handler: MockHandler): void;
  close(): Promise<void>;
}

const daemons: MockDaemon[] = [];

function socketPathForTest(): string {
  const id = randomUUID().replaceAll('-', '');
  return process.platform === 'win32'
    ? String.raw`\\.\pipe\bsk-local-test-${id}`
    : path.join(os.tmpdir(), `bsk-local-test-${id}.sock`);
}

async function startMockDaemon(): Promise<MockDaemon> {
  const socketPath = socketPathForTest();
  const requests: MockRequest[] = [];
  const handlers: MockHandler[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const rl = readline.createInterface({ input: socket, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const request = JSON.parse(line) as MockRequest;
      requests.push(request);
      let settled = false;
      const responder: MockResponder = {
        request,
        respond(result?: unknown) {
          if (settled) return;
          settled = true;
          socket.write(`${JSON.stringify({ id: request.id, result: result ?? null })}\n`);
        },
        fail(error) {
          if (settled) return;
          settled = true;
          socket.write(`${JSON.stringify({ id: request.id, error })}\n`);
        },
        raw(text: string) {
          if (settled) return;
          settled = true;
          socket.write(text.endsWith('\n') ? text : `${text}\n`);
        },
        drop() {
          if (settled) return;
          settled = true;
          socket.destroy();
        },
      };
      void (async () => {
        for (const handler of handlers) {
          await handler(request, responder);
          if (settled) return;
        }
        if (request.method === METHODS.cancel) {
          responder.respond({ cancelled: true });
        }
      })();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });

  const daemon: MockDaemon = {
    socketPath,
    requests,
    onRequest(handler) {
      handlers.push(handler);
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (process.platform !== 'win32') {
        await fs.unlink(socketPath).catch(() => undefined);
      }
    },
  };
  daemons.push(daemon);
  return daemon;
}

afterEach(async () => {
  await Promise.all(daemons.splice(0).map((daemon) => daemon.close()));
});

describe('LocalIpcClient', () => {
  it('sends one JSON line and returns the matching result', async () => {
    const daemon = await startMockDaemon();
    daemon.onRequest((request, responder) => {
      if (request.method === METHODS.systemStatus) responder.respond({ ok: true });
    });
    const client = new LocalIpcClient({
      socketPath: daemon.socketPath,
      connectTimeoutMs: 500,
      callTimeoutMs: 1_000,
    });

    const result = await client.call<{ ok: boolean }>(
      METHODS.systemStatus,
      { wait_for_browser_ms: 12 },
    );

    expect(result).toEqual({ ok: true });
    expect(daemon.requests).toHaveLength(1);
    expect(daemon.requests[0]).toMatchObject({
      method: METHODS.systemStatus,
      params: { wait_for_browser_ms: 12 },
    });
    expect(daemon.requests[0].id).toMatch(/^bsk-local-/);
    await client.close();
  });

  it('maps daemon error frames to BskRpcError', async () => {
    const daemon = await startMockDaemon();
    daemon.onRequest((_request, responder) => {
      responder.fail({ code: 'not_found', message: 'session missing', data: { id: 1 } });
    });
    const client = new LocalIpcClient({ socketPath: daemon.socketPath });

    const error = await client.call(METHODS.toolNavigate, {}).catch((value: unknown) => value);

    expect(error).toBeInstanceOf(BskRpcError);
    expect((error as BskRpcError).code).toBe('not_found');
    expect((error as BskRpcError).data).toEqual({ id: 1 });
  });

  it('rejects a response with the wrong correlation id', async () => {
    const daemon = await startMockDaemon();
    daemon.onRequest((_request, responder) => {
      responder.raw(JSON.stringify({ id: 'wrong', result: {} }));
    });
    const client = new LocalIpcClient({ socketPath: daemon.socketPath });

    const error = await client.call(METHODS.toolSnapshot, {}).catch((value: unknown) => value);

    expect(error).toBeInstanceOf(BskRpcError);
    expect((error as BskRpcError).code).toBe('protocol_error');
    expect((error as BskRpcError).message).toContain('id mismatch');
  });

  it('rejects event frames on the CLI IPC channel', async () => {
    const daemon = await startMockDaemon();
    daemon.onRequest((_request, responder) => {
      responder.raw(JSON.stringify({ event: 'session.ended', payload: {} }));
    });
    const client = new LocalIpcClient({ socketPath: daemon.socketPath });

    const error = await client.call(METHODS.toolSnapshot, {}).catch((value: unknown) => value);

    expect(error).toBeInstanceOf(BskRpcError);
    expect((error as BskRpcError).code).toBe('protocol_error');
  });

  it('times out a silent daemon', async () => {
    const daemon = await startMockDaemon();
    const client = new LocalIpcClient({
      socketPath: daemon.socketPath,
      callTimeoutMs: 40,
    });

    const error = await client.call(METHODS.toolSnapshot, {}).catch((value: unknown) => value);

    expect(error).toBeInstanceOf(BskRpcError);
    expect((error as BskRpcError).code).toBe('timeout');
  });

  it('aborts through a fresh cancel connection and settles within the grace window', async () => {
    const daemon = await startMockDaemon();
    daemon.onRequest((request, responder) => {
      if (request.method === METHODS.toolClick) return;
      if (request.method === METHODS.cancel) responder.respond({ cancelled: true });
    });
    const client = new LocalIpcClient({
      socketPath: daemon.socketPath,
      callTimeoutMs: 5_000,
      cancelGraceMs: 120,
    });
    const controller = new AbortController();
    const pending = client.call(METHODS.toolClick, {}, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();

    const error = await pending.catch((value: unknown) => value);

    expect(error).toBeInstanceOf(BskRpcError);
    expect((error as BskRpcError).code).toBe('cancelled');
    expect(daemon.requests.map((request) => request.method)).toEqual([
      METHODS.toolClick,
      METHODS.cancel,
    ]);
    expect(daemon.requests[1].params).toEqual({ rpc_id: daemon.requests[0].id });
  });

  it('maps an IPC disconnect before the response to local_daemon_unavailable', async () => {
    const daemon = await startMockDaemon();
    daemon.onRequest((_request, responder) => responder.drop());
    const client = new LocalIpcClient({ socketPath: daemon.socketPath });

    const error = await client.call(METHODS.toolSnapshot, {}).catch((value: unknown) => value);

    expect(error).toBeInstanceOf(BskRpcError);
    expect((error as BskRpcError).code).toBe('local_daemon_unavailable');
  });
});
