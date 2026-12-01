import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendMailbox, createMessage } from '../core/mailbox.js';
import { engineLogFile } from '../core/paths.js';
import { writeNames, writeSession, readSession } from '../core/registry.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import * as shared from './shared.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Stop strict mailbox read', () => {
  it('mixed malformed line blocks, reports the count, and never marks idle', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'xc-stop-malformed-'));
    roots.push(workspace);
    const stateRoot = join(workspace, '.crosschat');
    const now = Date.now();
    const team = newTeamState({ teamId: 'default', founderKey: 'lead', now,
      founder: { key: 'lead', sessionId: 'sid', role: 'peer', joinedAt: now, lastSeen: now } });
    await writeTeam(stateRoot, team);
    await writeNames(stateRoot, { lead: { sessionId: 'sid', role: 'peer', registeredAt: now } });
    await writeSession(stateRoot, { sessionId: 'sid', cwd: workspace, startedAt: now, lastSeen: now,
      liveness: 'running', livenessTs: now });
    await appendMailbox(stateRoot, 'default', 'lead', createMessage('alice', 'lead', 'valid message'));
    const mailbox = join(stateRoot, 'teams', 'default', 'inbox', 'lead.jsonl');
    mkdirSync(join(stateRoot, 'teams', 'default', 'inbox'), { recursive: true });
    appendFileSync(mailbox, '{broken json\n');

    vi.stubEnv('ZCODE_PROJECT_DIR', workspace);
    vi.stubEnv('CLAUDE_SESSION_ID', '');
    vi.spyOn(shared, 'readStdinPayload').mockReturnValue(undefined);
    const { runStopHook } = await import('./stop.js');
    vi.stubEnv('CLAUDE_SESSION_ID', 'sid');
    expect(await shared.boundNamesForSession(stateRoot, 'sid')).toEqual(['lead']);
    expect(shared.resolveHookContext('Stop', undefined).sessionId).toBe('sid');
    expect(shared.resolveHookContext('Stop', undefined).stateRoot).toBe(stateRoot);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await runStopHook();

    const output = JSON.parse(String(stdout.mock.calls.at(-1)?.[0] ?? '{}')) as Record<string, unknown>;
    expect(output).toMatchObject({ decision: 'block', reason: expect.stringContaining('1 行读不出来') });
    expect((await readSession(stateRoot, 'sid'))?.liveness).toBe('running');
    const audit = readFileSync(engineLogFile(stateRoot), 'utf8').split('\n').filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(audit.some((event) => event['event'] === 'malformed-lines')).toBe(true);
    expect(audit.some((event) => event['event'] === 'stop-guard-block'
      && event['guardRecorded'] === false && Array.isArray(event['messageIds'])
      && (event['messageIds'] as unknown[]).length === 0)).toBe(true);
    expect(existsSync(mailbox)).toBe(true);
  });
});
