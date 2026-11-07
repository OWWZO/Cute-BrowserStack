/**
 * Discover the local BSK daemon without starting it.
 *
 * The Rust daemon writes `daemon.json` atomically. Its `sock_path` is the
 * authoritative CLI endpoint on both Windows (named pipe) and Unix (UDS).
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { BskRpcError } from '../errors.js';
import { BSK_HOME_ENV } from '../env.js';

export interface LocalDaemonInfo {
  pid?: number;
  sock_path: string;
  ws_port?: number;
  version?: string;
  started_at_epoch_secs?: number;
  host_managed?: boolean;
}

export interface LocalDaemonEndpoint {
  /** Named pipe or Unix-domain socket passed to `net.connect`. */
  socketPath: string;
  /** Parsed daemon.json when discovery used it. */
  info?: LocalDaemonInfo;
  /** Resolved home used for diagnostics. */
  home: string;
  source: 'daemon-json' | 'explicit-socket';
}

export interface DiscoverLocalDaemonOptions {
  /** `--bsk-home` value. */
  bskHome?: string;
  /** `--daemon-socket` value, used by tests and custom deployments. */
  socketPath?: string;
  /** Test seam; defaults to `process.env.BSK_HOME`. */
  envHome?: string;
  /** Test seam; defaults to `os.homedir()`. */
  homeDir?: string;
}

function expandHome(value: string, homeDir: string): string {
  if (value === '~') return homeDir;
  if (value.startsWith(`~${path.sep}`) || value.startsWith('~/')) {
    return path.join(homeDir, value.slice(2));
  }
  return value;
}

export function resolveBskHome(options: DiscoverLocalDaemonOptions = {}): string {
  const homeDir = options.homeDir ?? os.homedir();
  const envHome = options.envHome !== undefined
    ? options.envHome
    : process.env[BSK_HOME_ENV];
  const configured =
    options.bskHome?.trim()
    || envHome?.trim();
  return configured
    ? path.resolve(expandHome(configured, homeDir))
    : path.join(homeDir, '.bsk');
}

function unavailable(message: string, data?: unknown): BskRpcError {
  return new BskRpcError({
    code: 'local_daemon_unavailable',
    message,
    ...(data === undefined ? {} : { data }),
  });
}

function discoveryFailed(message: string, data?: unknown): BskRpcError {
  return new BskRpcError({
    code: 'local_daemon_discovery_failed',
    message,
    ...(data === undefined ? {} : { data }),
  });
}

function accessDenied(message: string, data?: unknown): BskRpcError {
  return new BskRpcError({
    code: 'local_daemon_access_denied',
    message,
    ...(data === undefined ? {} : { data }),
  });
}

function parseDaemonInfo(value: unknown, source: string): LocalDaemonInfo {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw discoveryFailed(`${source} must contain a JSON object`);
  }
  const record = value as Record<string, unknown>;
  if (typeof record.sock_path !== 'string' || record.sock_path.trim().length === 0) {
    throw discoveryFailed(`${source} is missing a non-empty sock_path`);
  }
  return {
    sock_path: record.sock_path,
    ...(typeof record.pid === 'number' ? { pid: record.pid } : {}),
    ...(typeof record.ws_port === 'number' ? { ws_port: record.ws_port } : {}),
    ...(typeof record.version === 'string' ? { version: record.version } : {}),
    ...(typeof record.started_at_epoch_secs === 'number'
      ? { started_at_epoch_secs: record.started_at_epoch_secs }
      : {}),
    ...(typeof record.host_managed === 'boolean' ? { host_managed: record.host_managed } : {}),
  };
}

export async function discoverLocalDaemon(
  options: DiscoverLocalDaemonOptions = {},
): Promise<LocalDaemonEndpoint> {
  const home = resolveBskHome(options);
  const explicitSocket = options.socketPath?.trim();
  if (explicitSocket) {
    return {
      socketPath: explicitSocket,
      home,
      source: 'explicit-socket',
    };
  }

  const infoPath = path.join(home, 'daemon.json');
  let raw: string;
  try {
    raw = await fs.readFile(infoPath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw unavailable(
        `local BSK daemon is not running: ${infoPath} does not exist`,
        { bsk_home: home, daemon_json: infoPath },
      );
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw accessDenied(`cannot read local BSK daemon info at ${infoPath}`, {
        bsk_home: home,
        daemon_json: infoPath,
      });
    }
    throw discoveryFailed(
      `cannot read local BSK daemon info at ${infoPath}: ${(error as Error).message}`,
      { bsk_home: home, daemon_json: infoPath },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw discoveryFailed(`cannot parse ${infoPath}: ${(error as Error).message}`, {
      bsk_home: home,
      daemon_json: infoPath,
    });
  }
  const info = parseDaemonInfo(parsed, infoPath);
  return {
    socketPath: info.sock_path,
    info,
    home,
    source: 'daemon-json',
  };
}
