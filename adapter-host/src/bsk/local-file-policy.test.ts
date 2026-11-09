import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { resolveAllowedBskFile } from './local-file-policy.js';

describe('resolveAllowedBskFile', () => {
  it('accepts a regular file inside the configured root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bsk-file-root-'));
    try {
      const file = join(root, 'input.txt');
      await writeFile(file, 'ok');
      await expect(resolveAllowedBskFile(file, root)).resolves.toBe(file);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects a file outside every configured root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bsk-file-root-'));
    const outside = await mkdtemp(join(tmpdir(), 'bsk-file-outside-'));
    try {
      const file = join(outside, 'secret.txt');
      await writeFile(file, 'no');
      await expect(resolveAllowedBskFile(file, root)).rejects.toThrow(/outside the allowed roots/);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('rejects symlinks that escape the configured root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bsk-file-root-'));
    const outside = await mkdtemp(join(tmpdir(), 'bsk-file-outside-'));
    try {
      const outsideFile = join(outside, 'secret.txt');
      await writeFile(outsideFile, 'no');
      const link = join(root, 'link.txt');
      try {
        await symlink(outsideFile, link);
      } catch (error) {
        // Windows commonly denies symlink creation without developer mode.
        if ((error as NodeJS.ErrnoException).code === 'EPERM') return;
        throw error;
      }
      await expect(resolveAllowedBskFile(link, root)).rejects.toThrow(/outside the allowed roots/);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
});
