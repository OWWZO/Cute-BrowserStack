/** Explicit process outcome returned by commands that need evidence and a non-zero exit. */

export class BskCommandExit {
  constructor(
    readonly value: unknown,
    readonly exitCode: number,
  ) {}
}

export function isBskCommandExit(value: unknown): value is BskCommandExit {
  return value instanceof BskCommandExit;
}
