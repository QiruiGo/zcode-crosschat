import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { createTemporaryFixtureRoot, FixtureFault, isFixtureFault, withFixtureTimeout } from './fixture-fault.js';

export interface IsolatedPeerInput {
  workspace: string;
  stateRoot: string;
  peerRoot: string;
  name: string;
  sessionId: string;
}

export type IsolatedPeerResult =
  | { ok: false; businessError?: Record<string, unknown>; fixtureFault?: string; message?: string }
  | {
      ok: true;
      pid: number;
      name: string;
      sessionId: string;
      sessionKey: string;
      wireRequestId: string | number;
      wireResponseId: string | number;
      wireSha256: string;
      wireMatched: boolean;
    };

export interface IsolatedPeerRunner {
  run(input: IsolatedPeerInput): Promise<Extract<IsolatedPeerResult, { ok: true }>>;
  dispose(): Promise<void>;
}

/** Build once, then give each peer its own child process and explicit state/peer roots. */
export async function createIsolatedPeerRunner(): Promise<IsolatedPeerRunner> {
  const bundleRoot = createTemporaryFixtureRoot('xc-peer-runner-');
  const bundle = join(bundleRoot, 'peer-runner.mjs');
  const entry = fileURLToPath(new URL('./isolated-peer-process-entry.ts', import.meta.url));
  await build({ entryPoints: [entry], outfile: bundle, bundle: true, platform: 'node', target: 'node22', format: 'esm', logLevel: 'silent' });
  return {
    async run(input) {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: join(input.workspace, 'home'),
        USERPROFILE: join(input.workspace, 'home'),
        XC_MESSAGING_DIR: input.peerRoot,
        XC_WAKE_ENABLED: 'false',
        XC_MEM_WAKE_GATE: 'off',
        XC_WATCHDOG_MS: '0',
      };
      delete env['ZCODE_PROJECT_DIR'];
      delete env['CLAUDE_PROJECT_DIR'];
      delete env['CLAUDE_SESSION_ID'];
      const child = spawn(process.execPath, [bundle, JSON.stringify(input)], {
        cwd: input.workspace,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => { stdout += chunk; });
      child.stderr.on('data', (chunk: string) => { stderr += chunk; });
      const completion = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.once('error', (error) => reject(new FixtureFault('process', 'Could not spawn isolated peer process', error)));
        child.once('close', (code, signal) => resolve({ code, signal }));
      });
      try {
        const { code } = await withFixtureTimeout(completion, 20_000, `isolated peer ${input.name}`);
        let parsed: IsolatedPeerResult;
        try {
          parsed = JSON.parse(stdout.trim()) as IsolatedPeerResult;
        } catch (error) {
          throw new FixtureFault('process', `Isolated peer ${input.name} produced no valid result; code=${code}; stderr=${stderr}; stdout=${stdout}`, error);
        }
        if (!parsed.ok) {
          if (parsed.fixtureFault !== undefined) {
            throw new FixtureFault(parsed.fixtureFault as FixtureFault['kind'], parsed.message ?? 'Child fixture failed');
          }
          throw new Error(`Isolated peer business failure: ${JSON.stringify(parsed.businessError ?? parsed.message)}; stderr=${stderr}`);
        }
        if (code !== 0) throw new FixtureFault('process', `Isolated peer exited with ${code}; stderr=${stderr}`);
        return parsed;
      } catch (error) {
        if (isFixtureFault(error) && error.kind === 'timeout') child.kill();
        throw error;
      }
    },
    async dispose() {
      rmSync(bundleRoot, { recursive: true, force: true });
    },
  };
}
