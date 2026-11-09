/**
 * Session transport shared by the BSK page factory and site adapters.
 *
 * Remote sessions live on the extension and use `tool.session_*`; local
 * sessions live in the Rust daemon and use `session.*`. Callers should not
 * need to know which wire method starts or stops the session.
 */

import { randomUUID } from 'node:crypto';

import { BskClient, type BskCallOptions } from './client.js';
import {
  BSK_DAEMON_SOCKET_ENV,
  BSK_TRANSPORT_ENV,
  RELAY_BROWSER_ID_ENV,
} from './env.js';
import { BskUsageError } from './errors.js';
import { discoverLocalDaemon } from './local/discovery.js';
import { LocalIpcClient } from './local/local-ipc-client.js';
import { METHODS, type Method } from './methods.js';
import { resolveEndpoint } from './endpoint.js';

export type BskTransportKind = 'local' | 'remote';

export interface BskSessionClient {
  call<T = unknown>(
    method: Method,
    params?: unknown,
    options?: BskCallOptions,
  ): Promise<T>;
  close(): Promise<void>;
}

export interface BskSessionTransport {
  readonly kind: BskTransportKind;
  readonly sessionId: string;
  call<T = unknown>(
    method: Method,
    params?: unknown,
    options?: BskCallOptions,
  ): Promise<T>;
  close(): Promise<void>;
}

export interface ConnectBskSessionOptions {
  /** Defaults to `OPENCLI_BSK_TRANSPORT`, then `remote`. */
  transport?: BskTransportKind;
  /** Optional caller-chosen id. A generated id is used when omitted. */
  sessionId?: string;
  browserId?: string;
  url?: string;
  bskHome?: string;
  socketPath?: string;
  callTimeoutMs?: number;
}

export function resolveBskTransportKind(
  raw: string | undefined = process.env[BSK_TRANSPORT_ENV],
): BskTransportKind {
  const value = raw?.trim();
  if (value === undefined || value === '') return 'remote';
  if (value === 'remote' || value === 'local') return value;
  throw new BskUsageError(
    `OPENCLI_BSK_TRANSPORT must be "remote" or "local" (got "${value}")`,
  );
}

function isUnknownMethodError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'unknown_method' || code === 'method_not_found') return true;
  const message = error instanceof Error ? error.message : String(error);
  return /unknown method|method not found|unsupported method/i.test(message);
}

function sessionIdFrom(result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null) return undefined;
  const record = result as Record<string, unknown>;
  const value = record.session_id ?? record.sessionId;
  return typeof value === 'string' && value.trim() ? value : undefined;
}

async function startSession(
  client: BskSessionClient,
  kind: BskTransportKind,
  requestedSessionId: string,
  browserId?: string,
): Promise<string> {
  const browser = browserId?.trim();
  if (kind === 'local') {
    const result = await client.call<Record<string, unknown>>(METHODS.sessionStart, {
      session_id: requestedSessionId,
      ...(browser ? { browser_instance_id: browser } : {}),
    });
    return sessionIdFrom(result) ?? requestedSessionId;
  }

  try {
    const result = await client.call<Record<string, unknown>>(METHODS.toolSessionStart, {
      session_id: requestedSessionId,
      ...(browser ? { browser_instance_id: browser } : {}),
    });
    return sessionIdFrom(result) ?? requestedSessionId;
  } catch (error) {
    if (!isUnknownMethodError(error)) throw error;
    const result = await client.call<Record<string, unknown>>(METHODS.sessionStart, {
      session_id: requestedSessionId,
      ...(browser ? { browser_instance_id: browser } : {}),
    });
    return sessionIdFrom(result) ?? requestedSessionId;
  }
}

async function stopSession(
  client: BskSessionClient,
  kind: BskTransportKind,
  sessionId: string,
): Promise<void> {
  if (kind === 'local') {
    await client.call(METHODS.sessionStop, { session_id: sessionId, all: false });
    return;
  }

  try {
    await client.call(METHODS.toolSessionStop, { session_id: sessionId });
  } catch (error) {
    if (!isUnknownMethodError(error)) throw error;
    await client.call(METHODS.sessionStop, { session_id: sessionId, all: false });
  }
}

/**
 * Wrap an already-connected client in a session transport. Exported so tests
 * can exercise the remote/local method choice without opening a socket.
 */
export async function openBskSession(
  client: BskSessionClient,
  kind: BskTransportKind,
  options: { sessionId?: string; browserId?: string } = {},
): Promise<BskSessionTransport> {
  const requestedSessionId = options.sessionId?.trim() || `bsk-${randomUUID()}`;
  let sessionId: string;
  try {
    sessionId = await startSession(client, kind, requestedSessionId, options.browserId);
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }

  let closed = false;
  return {
    kind,
    sessionId,
    call: <T = unknown>(
      method: Method,
      params?: unknown,
      callOptions?: BskCallOptions,
    ) => client.call<T>(method, params, callOptions),
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        await stopSession(client, kind, sessionId);
      } finally {
        await client.close().catch(() => undefined);
      }
    },
  };
}

/** Connect to the selected transport and start one session. */
export async function connectBskSession(
  options: ConnectBskSessionOptions = {},
): Promise<BskSessionTransport> {
  const kind = options.transport ?? resolveBskTransportKind();
  let client: BskSessionClient;
  let browserId = options.browserId?.trim() || process.env[RELAY_BROWSER_ID_ENV]?.trim();

  if (kind === 'local') {
    const endpoint = await discoverLocalDaemon({
      bskHome: options.bskHome,
      socketPath: options.socketPath ?? process.env[BSK_DAEMON_SOCKET_ENV],
    });
    client = new LocalIpcClient({
      socketPath: endpoint.socketPath,
      ...(options.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs }),
    });
  } else {
    const endpoint = resolveEndpoint();
    client = await BskClient.connect({
      url: options.url?.trim() || endpoint.wsUrl,
      ...(browserId || endpoint.browserId ? { browserId: browserId || endpoint.browserId } : {}),
      ...(options.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs }),
    });
    browserId = browserId || endpoint.browserId;
  }

  return openBskSession(client, kind, {
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    ...(browserId === undefined ? {} : { browserId }),
  });
}
