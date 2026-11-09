import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';

export const BSK_FILE_ROOTS_ENV = 'OPENCLI_BSK_FILE_ROOTS';

function isWithin(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative.length === 0
    || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/**
 * Resolve a local file only when it is inside one of the configured roots.
 * Symlinks are resolved before the boundary check so a link cannot escape.
 */
export async function resolveAllowedBskFile(
  filePath: string,
  configuredRoots?: string,
): Promise<string> {
  const requested = path.resolve(filePath);
  const realFile = await realpath(requested);
  const details = await stat(realFile);
  if (!details.isFile()) throw new Error(`BSK file path is not a regular file: ${filePath}`);

  const rawRoots = configuredRoots ?? process.env[BSK_FILE_ROOTS_ENV] ?? process.cwd();
  const candidates = rawRoots.split(path.delimiter).map((root) => root.trim()).filter(Boolean);
  const roots: string[] = [];
  for (const candidate of candidates.length > 0 ? candidates : [process.cwd()]) {
    try {
      const resolved = await realpath(path.resolve(candidate));
      if ((await stat(resolved)).isDirectory()) roots.push(resolved);
    } catch {
      // Ignore missing roots; the configured set is still bounded by the rest.
    }
  }

  if (roots.length === 0) {
    throw new Error(`no valid BSK file roots configured in ${BSK_FILE_ROOTS_ENV}`);
  }
  if (!roots.some((root) => isWithin(root, realFile))) {
    throw new Error(
      `BSK file is outside the allowed roots (${roots.join(', ')}): ${filePath}`,
    );
  }
  return realFile;
}
