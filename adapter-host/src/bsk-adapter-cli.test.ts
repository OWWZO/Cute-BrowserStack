import { describe, expect, it } from 'vitest';

import { buildBskAdapterCli, hoistBskAdapterRootOptions } from './bsk-adapter-cli.js';
import { cli } from './registry.js';

describe('bsk adapter entry', () => {
  it('hoists only BSK transport options and leaves adapter options in place', () => {
    expect(hoistBskAdapterRootOptions([
      'bilibili', 'hot', '--limit', '1', '--transport', 'local', '--format', 'json',
    ])).toEqual([
      '--transport', 'local', '--format', 'json', 'bilibili', 'hot', '--limit', '1',
    ]);
  });

  it('registers shared site adapters with the BSK page backend', () => {
    cli({
      site: '__bsk_adapter_test__',
      name: 'ping',
      description: 'test adapter',
      access: 'read',
      browser: false,
      strategy: undefined,
      args: [],
      func: async () => ({ ok: true }),
    });

    const program = buildBskAdapterCli();
    const site = program.commands.find((command) => command.name() === '__bsk_adapter_test__');
    expect(site?.commands.some((command) => command.name() === 'ping')).toBe(true);
  });
});
