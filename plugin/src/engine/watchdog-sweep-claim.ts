/** v0.10.8: cross-process interval claims for expensive watchdog sweeps. */
import { resolve } from 'node:path';
import { LockBusyError, withFileLock, withProcessLock } from '../core/lock.js';
import { readWatchdogState, writeWatchdogState, type WatchdogState } from './watchdog-state.js';

export const WATCHDOG_SWEEP_INTERVAL_MS = 5 * 60_000;
const WATCHDOG_STATE_LOCK = 'watchdog-state';
const WATCHDOG_STATE_WAIT_MS = 2_000;
export type WatchdogSweepClaimField = 'residualAuditAt' | 'registryPruneAt';

/** Shared by both claims and the residual audit's deduplicated state updates. */
export function withStateLock<T>(stateRoot: string, fn: () => Promise<T>): Promise<T> {
  return withProcessLock(`watchdog-state:${resolve(stateRoot)}`, () =>
    withFileLock(stateRoot, WATCHDOG_STATE_LOCK, fn, { waitMs: WATCHDOG_STATE_WAIT_MS }));
}

/** Only read/compare/write the timestamp under the lock; scanning stays outside. */
export async function claimWatchdogSweep(
  stateRoot: string,
  field: WatchdogSweepClaimField,
  now: number = Date.now(),
): Promise<boolean> {
  try {
    return await withStateLock(stateRoot, async () => {
      const state = await readWatchdogState(stateRoot);
      const previous = state[field];
      if (previous !== undefined && now - previous < WATCHDOG_SWEEP_INTERVAL_MS) return false;
      (state as WatchdogState)[field] = now;
      await writeWatchdogState(stateRoot, state);
      return true;
    });
  } catch (error) {
    if (error instanceof LockBusyError) return false;
    throw error;
  }
}
