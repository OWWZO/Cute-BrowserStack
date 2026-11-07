import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';

import { buildBskCli } from '../../bsk-cli.js';
import { METHODS } from '../methods.js';

interface LocalDaemonFixture {
  home: string;
  socketPath: string;
  requests: Array<{ id: string; method: string; params?: unknown }>;
  close(): Promise<void>;
}

const fixtures: LocalDaemonFixture[] = [];

async function startDaemon(): Promise<LocalDaemonFixture> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'bsk-cli-local-'));
  const id = randomUUID().replaceAll('-', '');
  const socketPath = process.platform === 'win32'
    ? String.raw`\\.\pipe\bsk-cli-local-${id}`
    : path.join(home, 'daemon.sock');
  const requests: LocalDaemonFixture['requests'] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const rl = readline.createInterface({ input: socket, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const request = JSON.parse(line) as { id: string; method: string; params?: unknown };
      requests.push(request);
      if (request.method === METHODS.browserList) {
        socket.write(`${JSON.stringify({
          id: request.id,
          result: { browsers: [{ instance_id: 'local-1', label: 'Local Edge' }] },
        })}\n`);
      } else if (request.method === METHODS.sessionStart) {
        socket.write(`${JSON.stringify({
          id: request.id,
          result: {
            session_id: 'daemon-session',
            browser_instance_id: 'local-1',
            agent_window_id: 9,
          },
        })}\n`);
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  await fs.writeFile(
    path.join(home, 'daemon.json'),
    JSON.stringify({ pid: process.pid, sock_path: socketPath, ws_port: 52800, version: '0.4.2' }),
    'utf8',
  );

  const fixture: LocalDaemonFixture = {
    home,
    socketPath,
    requests,
    async close() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(home, { recursive: true, force: true });
    },
  };
  fixtures.push(fixture);
  return fixture;
}

function capture() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const out = new PassThrough();
  const err = new PassThrough();
  out.on('data', (chunk: Buffer) => stdout.push(chunk.toString('utf8')));
  err.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')));
  return {
    out,
    err,
    text: () => stdout.join(''),
    errorText: () => stderr.join(''),
  };
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.close()));
});

describe('bsk-cli local transport integration', () => {
  it('discovers daemon.json and answers browsers over IPC', async () => {
    const daemon = await startDaemon();
    const output = capture();
    const program = buildBskCli({ stdout: output.out, stderr: output.err });

    await program.parseAsync(
      ['--transport', 'local', '--bsk-home', daemon.home, '--json', 'browsers'],
      { from: 'user' },
    );

    expect(JSON.parse(output.text())).toEqual({
      browsers: [{ instance_id: 'local-1', label: 'Local Edge' }],
    });
    expect(daemon.requests.map((request) => request.method)).toEqual([METHODS.browserList]);
  });

  it('uses session.start through the same CLI command tree', async () => {
    const daemon = await startDaemon();
    const output = capture();
    const program = buildBskCli({ stdout: output.out, stderr: output.err });

    await program.parseAsync(
      ['--transport', 'local', '--bsk-home', daemon.home, '--json', 'session', 'start'],
      { from: 'user' },
    );

    expect(JSON.parse(output.text())).toMatchObject({
      session_id: 'daemon-session',
      browser_instance_id: 'local-1',
    });
    expect(daemon.requests.map((request) => request.method)).toEqual([METHODS.sessionStart]);
    expect(daemon.requests[0].params).not.toHaveProperty('session_id');
  });
});
