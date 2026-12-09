/** v0.10.8-05: real MCP status view shows residual audits and remains zero-write. */
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { callTool, connectToolClient } from '../test-setup/mcp-client.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { emptyWatchdogState, writeWatchdogState } from '../engine/watchdog-state.js';
import { payloadOf, type ToolResult } from './protocol.js';
import type { ToolDeps } from './core.js';

let root: string;
let stateRoot: string;
let client: Client;
let close: () => Promise<void>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-status-residual-'));
  stateRoot = join(root, '.crosschat');
  const peerRoot = join(root, 'peers');
  await mkdir(join(stateRoot, 'teams', 'default', 'inbox'), { recursive: true });
  await mkdir(join(peerRoot, 'sessions'), { recursive: true });
  const deps: ToolDeps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: peerRoot } };
  const connection = await connectToolClient(deps);
  client = connection.client;
  close = connection.close;
});

afterEach(async () => {
  await close();
  await rm(root, { recursive: true, force: true });
});

async function snapshot(): Promise<string> {
  const lines: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of (await readdir(dir)).sort()) {
      const path = join(dir, entry);
      const info = await stat(path);
      if (info.isDirectory()) await walk(path);
      else lines.push(`${path}:${(await readFile(path)).toString('base64')}`);
    }
  };
  await walk(root);
  return lines.join('\n');
}

describe('v0.10.8-05 status residual line', () => {
  it('shows one lingering line from audit state and performs zero writes', async () => {
    const now = Date.now();
    await writeTeam(stateRoot, newTeamState({
      teamId: 'default', founderKey: 'lead', now,
      founder: { key: 'lead', sessionId: 'sess-lead', role: 'worker', joinedAt: now, lastSeen: now },
    }));
    const state = emptyWatchdogState();
    state.lingering = { 'wake-lifecycle-bob-1.jsonl': { at: now } };
    state.turns = { 'sess-lead|123': { at: now } };
    await writeWatchdogState(stateRoot, state);
    const before = await snapshot();

    const result = await callTool(client, 'xc_overview', { view: 'status' }) as ToolResult;
    expect(result.isError).toBeFalsy();
    const text = (result.content[0] as { text: string }).text;
    const lines = text.split('\n').filter((line) => line.startsWith('lingering:'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('wake-child 1');
    expect(lines[0]).toContain('turn-unclosed 1');
    expect(payloadOf(result)).toMatchObject({ residualAudit: { lingering: 1, turnUnclosed: 1 } });
    expect(await snapshot()).toBe(before);
  });

  it('omits the line when there are no residual audits', async () => {
    const now = Date.now();
    await writeTeam(stateRoot, newTeamState({
      teamId: 'default', founderKey: 'lead', now,
      founder: { key: 'lead', sessionId: 'sess-lead', role: 'worker', joinedAt: now, lastSeen: now },
    }));
    const result = await callTool(client, 'xc_overview', { view: 'status' }) as ToolResult;
    const text = (result.content[0] as { text: string }).text;
    expect(text.split('\n').some((line) => line.startsWith('lingering:'))).toBe(false);
  });
});
