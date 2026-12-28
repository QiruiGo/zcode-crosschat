import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const renameFault = vi.hoisted(() => ({ active: false, used: false, targetCalls: 0 }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: async (...args: Parameters<typeof actual.rename>) => {
      if (renameFault.active && String(args[1]).endsWith('request-2.json')) {
        renameFault.targetCalls += 1;
        // The first rename commits expiry inside the lock; the second records its receipt.
        if (renameFault.targetCalls === 2 && !renameFault.used) {
          renameFault.used = true;
          throw Object.assign(new Error('injected ledger rename failure'), { code: 'EIO' });
        }
      }
      return actual.rename(...args);
    },
  };
});

import * as mailbox from '../core/mailbox.js';
import * as toolledger from '../core/toolledger.js';
import * as teamstate from '../core/teamstate.js';
import { readMailbox } from '../core/mailbox.js';
import { engineLogFile, toolRequestFile } from '../core/paths.js';
import { sweepToolRequestsOnce } from './task-edges.js';
import type { ToolDeps } from './core.js';

let root: string;
let stateRoot: string;
const NOW = 5_000_000;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'xc-expiry-notice-faults-'));
  stateRoot = join(root, '.crosschat');
  const team = teamstate.newTeamState({ teamId: 'default', founderKey: 'lead', now: NOW });
  team.members.push(
    { key: 'lead', sessionId: 'sess_lead', role: 'peer', joinedAt: NOW, lastSeen: NOW },
    { key: 'first', sessionId: 'sess_first', role: 'worker', joinedAt: NOW, lastSeen: NOW },
    { key: 'second', sessionId: 'sess_second', role: 'worker', joinedAt: NOW, lastSeen: NOW },
    { key: 'third', sessionId: 'sess_third', role: 'worker', joinedAt: NOW, lastSeen: NOW },
  );
  team.leadKey = 'lead';
  await teamstate.writeTeam(stateRoot, team);
});

afterEach(async () => {
  vi.restoreAllMocks();
  renameFault.active = false;
  renameFault.used = false;
  renameFault.targetCalls = 0;
  await rm(root, { recursive: true, force: true });
});

function deps(): ToolDeps {
  return { stateRoot, workspace: root, env: {} };
}

function ledger(requestId: string, from: string, approvalNotified = false): toolledger.ToolRequestLedger {
  return {
    requestId, from, to: 'lead', tool: 'mcp__probe__ping', reason: 'expiry fault test',
    ttlMs: 1_000, maxResultChars: 64_000, state: 'pending',
    createdAt: NOW - 2_000, expiresAt: NOW - 1,
    ...(approvalNotified ? { approvalNotifiedAt: NOW - 1_500 } : {}),
  };
}

async function seedThree(): Promise<void> {
  await toolledger.createToolRequest(stateRoot, ledger('request-1', 'first', true));
  await toolledger.createToolRequest(stateRoot, ledger('request-2', 'second'));
  await toolledger.createToolRequest(stateRoot, ledger('request-3', 'third', true));
}

async function events(): Promise<Array<Record<string, unknown>>> {
  try {
    return (await readFile(engineLogFile(stateRoot), 'utf8')).split('\n')
      .filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

async function expectOtherNotices(): Promise<void> {
  for (const [requestId, agent] of [['request-1', 'first'], ['request-3', 'third']] as const) {
    const mail = await readMailbox(stateRoot, 'default', agent);
    expect(mail).toHaveLength(1);
    expect(JSON.parse(mail[0]!.content)).toMatchObject({ type: 'tool_result', status: 'refused', reason: 'request expired', requestId });
    expect((await events()).filter((event) => event['event'] === 'tool-expired' && event['requestId'] === requestId)).toHaveLength(1);
  }
  const leadMail = await readMailbox(stateRoot, 'default', 'lead');
  expect(leadMail.map((message) => JSON.parse(message.content).requestId).sort()).toEqual(['request-1', 'request-3']);
  expect(leadMail.every((message) => JSON.parse(message.content).decision === 'expired')).toBe(true);
}

async function expectSecondFailure(fragment: string): Promise<void> {
  expect((await readMailbox(stateRoot, 'default', 'second')).map((message) => JSON.parse(message.content))).toEqual([]);
  const failures = (await events()).filter((event) => event['event'] === 'mailbox-notice-append-failed');
  expect(failures).toHaveLength(1);
  expect(failures[0]).toMatchObject({ teamId: 'default', to: 'second', kind: 'tool-expired' });
  expect(String(failures[0]!['error'])).toContain('request-2');
  expect(String(failures[0]!['error'])).toContain(fragment);
}

describe('tool request expiry notice fault isolation', () => {
  it('middle ledger receipt write failure preserves other receipts, audits and lead closures', async () => {
    await seedThree();
    // Real atomic-write path; only its rename for the middle ledger fails once.
    renameFault.active = true;
    await expect(sweepToolRequestsOnce(deps(), NOW)).resolves.toEqual({ expired: 3, cleanedLedgers: 0, cleanedApprovals: 0 });
    expect(renameFault.used).toBe(true);
    await expectOtherNotices();
    await expectSecondFailure('台账回执号写失败');
    await expectSecondFailure('approval-error (EIO): inspect approval state and retry');
  });

  it('middle ledger replaced by a directory is audited without blocking other notices', async () => {
    await seedThree();
    const actualExpire = toolledger.expireToolRequests;
    vi.spyOn(toolledger, 'expireToolRequests').mockImplementationOnce(async (...args) => {
      const expired = await actualExpire(...args);
      // Real unreadable file shape, installed after the locked expiry completes.
      const file = toolRequestFile(stateRoot, 'request-2');
      await rm(file);
      await mkdir(file);
      return expired;
    });
    await expect(sweepToolRequestsOnce(deps(), NOW)).resolves.toEqual({ expired: 3, cleanedLedgers: 0, cleanedApprovals: 0 });
    await expectOtherNotices();
    await expectSecondFailure('台账读不回');
  });

  it('receipt write failure still closes an already notified lead', async () => {
    await toolledger.createToolRequest(stateRoot, ledger('request-2', 'second', true));
    renameFault.active = true;
    await expect(sweepToolRequestsOnce(deps(), NOW)).resolves.toMatchObject({ expired: 1 });
    const leadMail = await readMailbox(stateRoot, 'default', 'lead');
    expect(leadMail).toHaveLength(1);
    expect(JSON.parse(leadMail[0]!.content)).toMatchObject({ type: 'approval_result', decision: 'expired', requestId: 'request-2' });
    await expectSecondFailure('台账回执号写失败');
  });

  it('requester append failure still closes an already notified lead', async () => {
    await toolledger.createToolRequest(stateRoot, ledger('request-2', 'second', true));
    const actualAppend = mailbox.appendMailbox;
    vi.spyOn(mailbox, 'appendMailbox').mockImplementation(async (...args) => {
      if (args[2] === 'second') throw new Error('injected requester append failure');
      return actualAppend(...args);
    });
    await expect(sweepToolRequestsOnce(deps(), NOW)).resolves.toMatchObject({ expired: 1 });
    const leadMail = await readMailbox(stateRoot, 'default', 'lead');
    expect(leadMail).toHaveLength(1);
    expect(JSON.parse(leadMail[0]!.content)).toMatchObject({ type: 'approval_result', decision: 'expired', requestId: 'request-2' });
    await expectSecondFailure('approval-error (EIO): inspect approval state and retry');
  });

  it('lead closure failure is audited separately from requester delivery failure', async () => {
    await toolledger.createToolRequest(stateRoot, ledger('request-2', 'second', true));
    const actualAppend = mailbox.appendMailbox;
    vi.spyOn(mailbox, 'appendMailbox').mockImplementation(async (...args) => {
      if (args[2] === 'lead') throw new Error('injected lead closure failure');
      return actualAppend(...args);
    });
    await expect(sweepToolRequestsOnce(deps(), NOW)).resolves.toMatchObject({ expired: 1 });
    expect((await readMailbox(stateRoot, 'default', 'second'))).toHaveLength(1);
    const failures = (await events()).filter((event) => event['event'] === 'approval-expired-notice-failed');
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ teamId: 'default', to: 'lead', kind: 'approval-expired', requestId: 'request-2' });
    expect(String(failures[0]!['error'])).toContain('approval-error (EIO): inspect approval state and retry');
  });

  it('persistent team read failure keeps lead closure audit context', async () => {
    await toolledger.createToolRequest(stateRoot, ledger('request-2', 'second', true));
    vi.spyOn(teamstate, 'readTeam').mockRejectedValue(new Error('injected persistent team read failure'));
    await expect(sweepToolRequestsOnce(deps(), NOW)).resolves.toMatchObject({ expired: 1 });
    expect((await readMailbox(stateRoot, 'default', 'second'))).toHaveLength(1);
    const failures = (await events()).filter((event) => event['event'] === 'approval-expired-notice-failed');
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ kind: 'approval-expired', requestId: 'request-2' });
    expect(String(failures[0]!['error'])).toContain('lead closure');
    expect(String(failures[0]!['error'])).toContain('approval-error (EIO): inspect approval state and retry');
    expect((await events()).some((event) => event['event'] === 'mailbox-notice-append-failed'
      && event['kind'] === 'tool-expired')).toBe(false);
  });

  it('closed request read failure does not block the next lead closure', async () => {
    await toolledger.createToolRequest(stateRoot, ledger('request-1', 'first', true));
    await toolledger.createToolRequest(stateRoot, ledger('request-2', 'second', true));
    const pending = await toolledger.listToolRequests(stateRoot);
    for (const entry of pending) {
      await toolledger.updateToolRequest(stateRoot, entry.requestId, (current) => ({ ...current, state: 'refused' }));
    }
    const actualReadTeam = teamstate.readTeam;
    let failed = false;
    vi.spyOn(teamstate, 'readTeam').mockImplementationOnce(async (...args) => {
      if (!failed) {
        failed = true;
        throw new Error('injected closed request read failure');
      }
      return actualReadTeam(...args);
    });
    await expect(sweepToolRequestsOnce(deps(), NOW)).resolves.toEqual({ expired: 0, cleanedLedgers: 0, cleanedApprovals: 0 });
    const leadMail = await readMailbox(stateRoot, 'default', 'lead');
    expect(leadMail).toHaveLength(1);
    expect(JSON.parse(leadMail[0]!.content)).toMatchObject({ type: 'approval_result', decision: 'expired', requestId: 'request-2' });
    const failures = (await events()).filter((event) => event['event'] === 'approval-expired-notice-failed');
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ to: 'lead', kind: 'approval-expired', requestId: 'request-1' });
    expect(String(failures[0]!['error'])).toContain('request-1');
    expect(String(failures[0]!['error'])).toContain('approval-error (EIO): inspect approval state and retry');
  });
});
