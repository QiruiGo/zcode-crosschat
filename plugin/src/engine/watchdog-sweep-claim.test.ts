/** v0.10.8: shared five-minute claims for expensive watchdog sweeps. */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, describe, expect, it } from 'vitest';
import { claimRegistryPruneSweep, REGISTRY_PRUNE_INTERVAL_MS } from '../core/registry-prune.js';
import { readWatchdogState, writeWatchdogState, emptyWatchdogState } from './watchdog-state.js';
import { claimResidualAuditSweep, RESIDUAL_AUDIT_INTERVAL_MS } from './residual-audit.js';

const pluginRoot = fileURLToPath(new URL('../../', import.meta.url));
const dirs: string[] = [];
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'xc-sweep-claim-'));
  dirs.push(dir);
  return dir;
}
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

describe('watchdog sweep claims', () => {
  it('claims immediately without a field, skips within the interval, and claims at expiry', async () => {
    const dir = root();
    const now = Date.now();
    expect(await claimResidualAuditSweep(dir, now)).toBe(true);
    expect(await claimResidualAuditSweep(dir, now + RESIDUAL_AUDIT_INTERVAL_MS - 1)).toBe(false);
    expect((await readWatchdogState(dir)).residualAuditAt).toBe(now);
    expect(await claimResidualAuditSweep(dir, now + RESIDUAL_AUDIT_INTERVAL_MS)).toBe(true);
    expect(await claimRegistryPruneSweep(dir, now)).toBe(true);
    expect(await claimRegistryPruneSweep(dir, now + REGISTRY_PRUNE_INTERVAL_MS - 1)).toBe(false);
    expect(await claimRegistryPruneSweep(dir, now + REGISTRY_PRUNE_INTERVAL_MS)).toBe(true);
  });

  it('old state files without either field are immediately claimable', async () => {
    const dir = root();
    await writeWatchdogState(dir, emptyWatchdogState());
    expect(await claimResidualAuditSweep(dir, 1_000)).toBe(true);
    expect(await claimRegistryPruneSweep(dir, 1_000)).toBe(true);
    const state = await readWatchdogState(dir);
    expect(state.residualAuditAt).toBe(1_000);
    expect(state.registryPruneAt).toBe(1_000);
  });

  it('two processes claiming the same round produce exactly one winner', async () => {
    const dir = root();
    const bundle = join(dir, 'claim-worker.mjs');
    await build({
      entryPoints: [join(pluginRoot, 'src', 'engine', 'watchdog-sweep-claim.ts')],
      outfile: bundle, bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent',
    });
    const run = (): Promise<string> => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e',
        `import { claimWatchdogSweep } from ${JSON.stringify(new URL(`file://${bundle.replaceAll('\\', '/')}`).href)}; console.log(String(await claimWatchdogSweep(process.argv[1], 'residualAuditAt', Date.now())));`,
        dir], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += String(chunk); });
      child.stderr.on('data', (chunk) => { stderr += String(chunk); });
      child.once('error', reject);
      child.once('exit', (code) => code === 0 ? resolve(stdout.trim()) : reject(new Error(`worker exit ${code}: ${stderr}`)));
    });
    expect((await Promise.all([run(), run()])).sort()).toEqual(['false', 'true']);
  }, 20_000);
});
