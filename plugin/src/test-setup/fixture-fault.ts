import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type FixtureFaultKind = 'registration' | 'missing-tool' | 'temp-root' | 'timeout' | 'wire' | 'process';

/** Setup/observation failures are never evidence that a business regression reproduced. */
export class FixtureFault extends Error {
  constructor(readonly kind: FixtureFaultKind, message: string, readonly cause?: unknown) {
    super(`[fixture:${kind}] ${message}`, cause === undefined ? undefined : { cause });
    this.name = 'FixtureFault';
  }
}

export function isFixtureFault(error: unknown): error is FixtureFault {
  return error instanceof FixtureFault;
}

/** Assertion gate for deliberate fault injection: wrong classifications stay red. */
export async function expectFixtureFault(kind: FixtureFaultKind, operation: () => unknown | Promise<unknown>): Promise<void> {
  try {
    await operation();
  } catch (error) {
    if (!isFixtureFault(error)) throw error;
    if (error.kind !== kind) throw new Error(`Expected fixture fault ${kind}, received ${error.kind}: ${error.message}`);
    return;
  }
  throw new Error(`Expected fixture fault ${kind}, but operation succeeded`);
}

/** Every fixture-owned temporary root is explicitly created under the system temp directory. */
export function createTemporaryFixtureRoot(prefix: string, baseDir: string = tmpdir()): string {
  try {
    if (!statSync(baseDir).isDirectory()) throw new Error('base path is not a directory');
    return mkdtempSync(join(baseDir, prefix));
  } catch (error) {
    throw new FixtureFault('temp-root', `Could not create explicit temporary root under ${baseDir}`, error);
  }
}

/** Bounded wait for fixture setup/child-process work; the timer is always cleared. */
export async function withFixtureTimeout<T>(operation: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new FixtureFault('timeout', `Invalid timeout for ${label}`);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new FixtureFault('timeout', `${label} exceeded ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
