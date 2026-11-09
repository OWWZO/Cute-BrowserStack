/**
 * `bsk <site> <command>` adapter entry.
 *
 * The site adapters themselves are shared with `opencli`; this module only
 * selects the BSK page implementation and exposes the BSK transport flags.
 */

import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command, Option } from 'commander';

import {
  discoverClis,
  discoverPlugins,
  ensureUserAdapters,
  ensureUserCliCompatShims,
} from './discovery.js';
import { getRegistry } from './registry.js';
import { registerAllCommands } from './commanderAdapter.js';
import { findPackageRoot } from './package-paths.js';
import {
  BSK_DAEMON_SOCKET_ENV,
  BSK_HOME_ENV,
  BSK_RELAY_URL_ENV,
  BSK_TRANSPORT_ENV,
  LEGACY_RELAY_URL_ENV,
  RELAY_BROWSER_ID_ENV,
} from './bsk/env.js';
import { BskUsageError } from './bsk/errors.js';

const ADAPTER_ROOT_OPTION_ARITY: Record<string, number> = {
  '--transport': 1,
  '--relay': 1,
  '--bsk-home': 1,
  '--daemon-socket': 1,
  '--browser': 1,
  '--format': 1,
};

export function hoistBskAdapterRootOptions(argv: readonly string[]): string[] {
  const hoisted: string[] = [];
  const rest: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const arity = ADAPTER_ROOT_OPTION_ARITY[token];
    if (arity === undefined) {
      rest.push(token);
      continue;
    }
    hoisted.push(token);
    if (arity === 1) {
      const value = argv[index + 1];
      if (value !== undefined) {
        hoisted.push(value);
        index += 1;
      }
    }
  }
  return [...hoisted, ...rest];
}

function firstPositional(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--') return args[index + 1];
    if (token.startsWith('-')) {
      const arity = ADAPTER_ROOT_OPTION_ARITY[token];
      if (arity === 1) index += 1;
      continue;
    }
    return token;
  }
  return undefined;
}

function removeFirstPositional(args: readonly string[], target: string): string[] {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--') {
      return args[index + 1] === target
        ? [...args.slice(0, index + 1), ...args.slice(index + 2)]
        : [...args];
    }
    if (token.startsWith('-')) {
      const arity = ADAPTER_ROOT_OPTION_ARITY[token];
      if (arity === 1) index += 1;
      continue;
    }
    return token === target
      ? [...args.slice(0, index), ...args.slice(index + 1)]
      : [...args];
  }
  return [...args];
}

function rootOf(command: Command): Command {
  let current = command;
  while (current.parent) current = current.parent;
  return current;
}

function setEnv(name: string, value: unknown): void {
  if (typeof value !== 'string' || value.trim() === '') return;
  process.env[name] = value.trim();
}

function applyBskAdapterRootOptions(command: Command): void {
  const root = rootOf(command);
  const options = root.opts() as Record<string, unknown>;
  const transport = String(options.transport ?? 'remote');
  if (transport !== 'remote' && transport !== 'local') {
    throw new BskUsageError('--transport must be "remote" or "local"');
  }

  if (transport === 'local') {
    if (root.getOptionValueSource('relay') === 'cli') {
      throw new BskUsageError('--relay is only valid with --transport remote');
    }
  } else if (
    root.getOptionValueSource('bskHome') === 'cli'
    || root.getOptionValueSource('daemonSocket') === 'cli'
  ) {
    throw new BskUsageError('--bsk-home and --daemon-socket are only valid with --transport local');
  }

  process.env[BSK_TRANSPORT_ENV] = transport;
  if (root.getOptionValueSource('relay') === 'cli') {
    setEnv(BSK_RELAY_URL_ENV, options.relay);
  }
  if (root.getOptionValueSource('bskHome') === 'cli') {
    setEnv(BSK_HOME_ENV, options.bskHome);
  }
  if (root.getOptionValueSource('daemonSocket') === 'cli') {
    setEnv(BSK_DAEMON_SOCKET_ENV, options.daemonSocket);
  }
  if (root.getOptionValueSource('browser') === 'cli') {
    setEnv(RELAY_BROWSER_ID_ENV, options.browser);
  }
}

let discoveryPromise: Promise<void> | undefined;

/** Load the same built-in and user adapters that `opencli` uses. */
export async function discoverBskSiteAdapters(): Promise<void> {
  discoveryPromise ??= (async () => {
    const packageRoot = findPackageRoot(fileURLToPath(import.meta.url));
    const builtinClis = path.join(packageRoot, 'clis');
    const userClis = path.join(os.homedir(), '.opencli', 'clis');
    await Promise.all([ensureUserCliCompatShims(), ensureUserAdapters()]);
    await discoverClis(builtinClis, userClis);
    await discoverPlugins();
  })();
  return discoveryPromise;
}

export function hasBskSiteAdapter(site: string): boolean {
  for (const command of getRegistry().values()) {
    if (command.site === site) return true;
  }
  return false;
}

export function buildBskAdapterCli(): Command {
  const program = new Command('bsk');
  program
    .description('browser-skill site adapters (shared OpenCLI adapters, BSK primitives)')
    .exitOverride()
    .enablePositionalOptions()
    .addOption(
      new Option('--transport <transport>', 'transport: remote WebSocket gateway or local Rust daemon IPC')
        .choices(['remote', 'local'])
        .default(process.env[BSK_TRANSPORT_ENV] ?? 'remote'),
    )
    .option(
      '--relay <ws-url>',
      'relay WebSocket URL',
      process.env[BSK_RELAY_URL_ENV] ?? process.env[LEGACY_RELAY_URL_ENV],
    )
    .addOption(
      new Option('--format <fmt>', 'site adapter output format')
        .choices(['table', 'plain', 'json', 'yaml', 'yml', 'md', 'markdown', 'csv']),
    )
    .option('--bsk-home <path>', 'local daemon home containing daemon.json', process.env[BSK_HOME_ENV])
    .option(
      '--daemon-socket <path>',
      'explicit local daemon named pipe or Unix socket path',
      process.env[BSK_DAEMON_SOCKET_ENV],
    )
    .option('--browser <id>', 'browser instance id', process.env[RELAY_BROWSER_ID_ENV])
    .hook('preAction', (thisCommand, actionCommand) => {
      applyBskAdapterRootOptions(actionCommand ?? thisCommand);
    });

  registerAllCommands(program, new Map(), 'bsk');
  return program;
}

/**
 * Run a site adapter through BSK. Returns `null` when the first command is not
 * a registered site, allowing the native BSK CLI to handle the argv instead.
 */
export async function runBskAdapterCli(
  argv: readonly string[],
  output: { stderr?: { write(chunk: string): unknown } } = {},
): Promise<number | null> {
  let args = hoistBskAdapterRootOptions(argv);
  const explicitAdapter = firstPositional(args) === 'adapter';
  if (explicitAdapter) args = removeFirstPositional(args, 'adapter');

  await discoverBskSiteAdapters();
  const site = firstPositional(args);
  if (!site || !hasBskSiteAdapter(site)) {
    if (explicitAdapter) {
      const message = site
        ? `unknown site adapter: ${site}`
        : 'adapter requires a site name';
      (output.stderr ?? process.stderr).write(`error: ${message}\n`);
      return 2;
    }
    return null;
  }

  const program = buildBskAdapterCli();
  const previousExitCode = process.exitCode;
  process.exitCode = 0;
  try {
    await program.parseAsync(args, { from: 'user' });
    return typeof process.exitCode === 'number' ? process.exitCode : 0;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'commander.helpDisplayed' || code === 'commander.version') return 0;
    const message = error instanceof Error ? error.message : String(error);
    (output.stderr ?? process.stderr).write(`error: ${message}\n`);
    return 2;
  } finally {
    process.exitCode = previousExitCode;
  }
}
