import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { BskRpcError } from '../errors.js';
import { discoverLocalDaemon, resolveBskHome } from './discovery.js';

const temporaryHomes: string[] = [];

async function temporaryHome(): Promise<string> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'bsk-discovery-'));
  temporaryHomes.push(home);
  return home;
}

afterEach(async () => {
  await Promise.all(
    temporaryHomes.splice(0).map((home) => fs.rm(home, { recursive: true, force: true })),
  );
});

describe('local daemon discovery', () => {
  it('reads sock_path from daemon.json', async () => {
    const home = await temporaryHome();
    const socketPath = process.platform === 'win32'
      ? String.raw`\\.\pipe\bsk-test-discovery`
      : path.join(home, 'daemon.sock');
    await fs.writeFile(
      path.join(home, 'daemon.json'),
      JSON.stringify({
        pid: 42,
        sock_path: socketPath,
        ws_port: 52800,
        version: '0.4.2',
        started_at_epoch_secs: 1,
      }),
      'utf8',
    );

    const endpoint = await discoverLocalDaemon({ bskHome: home, envHome: '' });

    expect(endpoint).toMatchObject({
      socketPath,
      home,
      source: 'daemon-json',
      info: { pid: 42, ws_port: 52800, version: '0.4.2' },
    });
  });

  it('uses an explicit socket without requiring daemon.json', async () => {
    const home = await temporaryHome();
    const endpoint = await discoverLocalDaemon({
      bskHome: home,
      envHome: '',
      socketPath: process.platform === 'win32'
        ? String.raw`\\.\pipe\bsk-test-explicit`
        : path.join(home, 'explicit.sock'),
    });

    expect(endpoint.source).toBe('explicit-socket');
    expect(endpoint.socketPath).toContain('bsk-test-explicit');
  });

  it('reports a missing daemon as unavailable', async () => {
    const home = await temporaryHome();
    const error = await discoverLocalDaemon({ bskHome: home, envHome: '' }).catch(
      (value: unknown) => value,
    );

    expect(error).toBeInstanceOf(BskRpcError);
    expect((error as BskRpcError).code).toBe('local_daemon_unavailable');
  });

  it('reports malformed daemon.json separately', async () => {
    const home = await temporaryHome();
    await fs.writeFile(path.join(home, 'daemon.json'), '{not json', 'utf8');
    const error = await discoverLocalDaemon({ bskHome: home, envHome: '' }).catch(
      (value: unknown) => value,
    );

    expect(error).toBeInstanceOf(BskRpcError);
    expect((error as BskRpcError).code).toBe('local_daemon_discovery_failed');
  });

  it('resolves BSK_HOME and ~ consistently', () => {
    expect(resolveBskHome({ envHome: '/tmp/bsk-home', homeDir: '/home/user' })).toBe(
      path.resolve('/tmp/bsk-home'),
    );
    expect(resolveBskHome({ bskHome: '~/custom', envHome: '', homeDir: '/home/user' })).toBe(
      path.resolve(path.join('/home/user', 'custom')),
    );
  });
});
