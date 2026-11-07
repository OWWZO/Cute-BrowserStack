/**
 * Local CLI-side client for the Rust BSK daemon.
 *
 * The Rust CLI opens a fresh IPC connection for each call. We mirror that
 * behaviour: a tiny JSON-line request/response exchange over a Windows named
 * pipe or Unix-domain socket, with no daemon-specific session state in this
 * process.
 */

import { randomUUID } from 'node:crypto';
import * as net from 'node:net';
import * as readline from 'node:readline';

import { parseFrame, serializeRequest, type BskCallOptions } from '../client.js';
import {
  BskRpcError,
  type ClientErrorCode,
  type RpcErrorCode,
} from '../errors.js';
import { METHODS, type Method } from '../methods.js';
import { CANCEL_FRAME_TIMEOUT, CANCEL_RESPONSE_GRACE, DEFAULT_CALL_TIMEOUT_MS } from '../client.js';

export const DEFAULT_LOCAL_CONNECT_TIMEOUT_MS = 5_000;

export interface LocalIpcClientOptions {
  socketPath: string;
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
  cancelGraceMs?: number;
  cancelFrameTimeoutMs?: number;
}

function localError(code: ClientErrorCode, message: string, data?: unknown): BskRpcError {
  return new BskRpcError({
    code,
    message,
    ...(data === undefined ? {} : { data }),
  });
}

function mapSocketError(error: Error, socketPath: string): BskRpcError {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'EACCES' || code === 'EPERM') {
    return localError(
      'local_daemon_access_denied',
      `cannot open local BSK daemon IPC endpoint ${socketPath}: ${error.message}`,
      { socket_path: socketPath },
    );
  }
  if (code === 'EBUSY') {
    return localError(
      'local_daemon_busy',
      `local BSK daemon IPC endpoint is busy: ${socketPath}`,
      { socket_path: socketPath },
    );
  }
  if (code === 'ETIMEDOUT') {
    return localError(
      'local_daemon_timeout',
      `local BSK daemon did not accept the IPC connection: ${socketPath}`,
      { socket_path: socketPath },
    );
  }
  if (code === 'ENOENT' || code === 'ECONNREFUSED') {
    return localError(
      'local_daemon_unavailable',
      `local BSK daemon is not listening on ${socketPath}`,
      { socket_path: socketPath },
    );
  }
  return localError(
    'local_daemon_unavailable',
    `cannot connect to local BSK daemon at ${socketPath}: ${error.message}`,
    { socket_path: socketPath },
  );
}

function connectSocket(socketPath: string, timeoutMs: number): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', onError);
      if (error) {
        socket.destroy();
        reject(mapSocketError(error, socketPath));
      } else {
        resolve(socket);
      }
    };
    const onConnect = (): void => finish();
    const onError = (error: Error): void => finish(error);
    const timer = setTimeout(() => {
      const error = new Error(`timed out after ${timeoutMs}ms`);
      (error as NodeJS.ErrnoException).code = 'ETIMEDOUT';
      finish(error);
    }, timeoutMs);
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

interface LocalResponse {
  result?: unknown;
  error?: { code: string; message: string; data?: unknown };
}

export class LocalIpcClient {
  readonly transport = 'local' as const;
  readonly socketPath: string;
  private readonly connectTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly cancelGraceMs: number;
  private readonly cancelFrameTimeoutMs: number;
  private readonly processTag = randomUUID().replaceAll('-', '').slice(0, 8);
  private readonly activeSockets = new Map<string, net.Socket>();
  private counter = 0;
  private closed = false;

  constructor(options: LocalIpcClientOptions) {
    this.socketPath = options.socketPath;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_LOCAL_CONNECT_TIMEOUT_MS;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.cancelGraceMs = options.cancelGraceMs ?? CANCEL_RESPONSE_GRACE;
    this.cancelFrameTimeoutMs = options.cancelFrameTimeoutMs ?? CANCEL_FRAME_TIMEOUT;
  }

  async call<T = unknown>(
    method: Method,
    params?: unknown,
    options: BskCallOptions = {},
  ): Promise<T> {
    if (this.closed) {
      throw localError('local_daemon_unavailable', 'local BSK client is closed');
    }
    if (options.signal?.aborted) {
      throw new BskRpcError({ code: 'cancelled', message: 'rpc aborted before dispatch' });
    }

    const id = this.nextId('rpc');
    const timeoutMs = options.timeoutMs ?? this.callTimeoutMs;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;

    const settle = (result: { value?: unknown; error?: unknown }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(graceTimer);
      options.signal?.removeEventListener('abort', onAbort);
      if (result.error !== undefined) {
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        reject(result.error);
      } else {
        resolve(result.value as T);
      }
    };

    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });

    const onAbort = (): void => {
      void this.cancel(id).catch(() => undefined);
      if (graceTimer !== undefined) return;
      graceTimer = setTimeout(() => {
        this.closeRequest(id);
        settle({
          error: new BskRpcError(
            { code: 'cancelled', message: 'rpc did not respond within cancel grace window' },
            id,
          ),
        });
      }, this.cancelGraceMs);
    };

    options.signal?.addEventListener('abort', onAbort, { once: true });
    void this.request(id, method, params, timeoutMs).then(
      (value) => settle({ value }),
      (error) => settle({ error }),
    );
    return promise;
  }

  async cancel(rpcId: string): Promise<unknown> {
    const id = this.nextId('cancel');
    return this.request(
      id,
      METHODS.cancel,
      { rpc_id: rpcId },
      this.cancelFrameTimeoutMs,
    );
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const socket of this.activeSockets.values()) socket.destroy();
    this.activeSockets.clear();
  }

  private nextId(kind: 'rpc' | 'cancel'): string {
    this.counter += 1;
    return `bsk-local-${this.processTag}-${kind}-${this.counter}`;
  }

  private closeRequest(id: string): void {
    const socket = this.activeSockets.get(id);
    if (!socket) return;
    this.activeSockets.delete(id);
    socket.destroy();
  }

  private async request(
    id: string,
    method: Method,
    params: unknown,
    timeoutMs: number,
  ): Promise<unknown> {
    const socket = await connectSocket(this.socketPath, this.connectTimeoutMs);
    if (this.closed) {
      socket.destroy();
      throw localError('local_daemon_unavailable', 'local BSK client is closed');
    }
    this.activeSockets.set(id, socket);

    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const rl = readline.createInterface({ input: socket, crlfDelay: Infinity });
      const cleanup = (): void => {
        clearTimeout(timer);
        socket.removeListener('error', onError);
        socket.removeListener('close', onClose);
        rl.removeAllListeners();
        this.activeSockets.delete(id);
      };
      const finish = (error?: unknown, value?: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.destroy();
        if (error !== undefined) reject(error);
        else resolve(value);
      };
      const onError = (error: Error): void => {
        finish(mapSocketError(error, this.socketPath));
      };
      const onClose = (): void => {
        finish(localError(
          'local_daemon_unavailable',
          `local BSK daemon closed the IPC connection before responding: ${this.socketPath}`,
          { socket_path: this.socketPath },
        ));
      };
      const onLine = (line: string): void => {
        const parsed = parseFrame(line.trim());
        if (parsed.type === 'invalid') {
          finish(new BskRpcError(
            { code: 'protocol_error', message: `invalid local IPC response: ${parsed.reason}` },
            id,
          ));
          return;
        }
        if (parsed.type !== 'response') {
          finish(new BskRpcError(
            { code: 'protocol_error', message: `unexpected local IPC frame: ${parsed.type}` },
            id,
          ));
          return;
        }
        if (parsed.id !== id) {
          finish(new BskRpcError(
            {
              code: 'protocol_error',
              message: `local IPC response id mismatch: expected ${id}, got ${parsed.id}`,
            },
            id,
          ));
          return;
        }
        if (parsed.error) {
          finish(new BskRpcError(
            {
              code: parsed.error.code as RpcErrorCode,
              message: parsed.error.message,
              data: parsed.error.data,
            },
            id,
          ));
          return;
        }
        finish(undefined, parsed.result);
      };
      const timer = setTimeout(() => {
        finish(new BskRpcError(
          { code: 'timeout', message: `local IPC call ${id} timed out after ${timeoutMs}ms` },
          id,
        ));
      }, timeoutMs);

      socket.once('error', onError);
      socket.once('close', onClose);
      rl.once('line', onLine);
      try {
        socket.write(`${serializeRequest({ id, method, params })}\n`);
      } catch (error) {
        finish(error);
      }
    });
  }
}
