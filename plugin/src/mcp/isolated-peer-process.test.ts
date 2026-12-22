import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readTeam } from '../core/teamstate.js';
import { createTemporaryFixtureRoot } from '../test-setup/fixture-fault.js';
import { createIsolatedPeerRunner } from '../test-setup/isolated-peer-process.js';

it('runs multiple peers in isolated processes with independent explicit roots', async () => {
  const roots = [createTemporaryFixtureRoot('xc-peer-process-a-'), createTemporaryFixtureRoot('xc-peer-process-b-')];
  const runner = await createIsolatedPeerRunner();
  try {
    const inputs = roots.map((root, index) => ({
      workspace: root,
      stateRoot: join(root, '.crosschat'),
      peerRoot: join(root, 'peers'),
      name: `isolated-peer-${index}`,
      sessionId: `sess_isolated_peer_${index}`,
    }));
    const results = await Promise.all(inputs.map((input) => runner.run(input)));
    expect(results[0]!.pid).not.toBe(process.pid);
    expect(results[1]!.pid).not.toBe(process.pid);
    expect(results[0]!.pid).not.toBe(results[1]!.pid);
    for (const [index, result] of results.entries()) {
      const input = inputs[index]!;
      expect(result).toMatchObject({
        ok: true,
        name: input.name,
        sessionId: input.sessionId,
        sessionKey: `xc:default:${input.name}`,
        wireMatched: true,
      });
      expect(result.wireResponseId).toBe(result.wireRequestId);
      expect(result.wireSha256).toMatch(/^[a-f0-9]{64}$/);
      const team = await readTeam(input.stateRoot, 'default');
      expect(team?.members.map((member) => member.key)).toEqual([input.name]);
      expect(readdirSync(join(input.peerRoot, 'base')).filter((file) => file.endsWith('.json'))).toEqual([`${input.sessionId}.json`]);
    }
    expect(results[0]!.wireSha256).not.toBe(results[1]!.wireSha256);
  } finally {
    await runner.dispose();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
}, 60000);
