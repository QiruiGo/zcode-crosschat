/** v0.10.10-03：真实 MCP 入口的审批门交错与提交后通知失败契约。 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { callTool, connectToolClient, toolPayload } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import { createToolRequest, toolRequestFingerprint } from '../core/toolledger.js';
import { engineLogFile, inboxFile, lockFile, snapshotFile, teamLockNames, toolRequestFile } from '../core/paths.js';
import { readToolRequest } from '../core/toolledger.js';
import { readApprovalFile } from '../core/toolapproval.js';
import { writeSession } from '../core/registry.js';

const ledgerGate = vi.hoisted(() => ({
  target: null as string | null,
  needed: 0,
  hits: 0,
  waiters: [] as Array<() => void>,
}));
const noticeFailure = vi.hoisted(() => ({ target: null as string | null }));

vi.mock('../core/mailbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/mailbox.js')>();
  return {
    ...actual,
    appendMailbox: async (...args: Parameters<typeof actual.appendMailbox>) => {
      if (noticeFailure.target !== null && args[2] === noticeFailure.target) {
        throw new Error('injected notice append failure');
      }
      return actual.appendMailbox(...args);
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (ledgerGate.target !== null && String(args[0]) === ledgerGate.target
        && ledgerGate.hits < ledgerGate.needed) {
        ledgerGate.hits += 1;
        // 两名读者都抵达后，在同一 tick 一起放行；不依赖轮询醒来者。
        await new Promise<void>((resolve) => {
          ledgerGate.waiters.push(resolve);
          if (ledgerGate.waiters.length === ledgerGate.needed) {
            for (const release of ledgerGate.waiters.splice(0)) release();
          }
        });
      }
      return (actual.readFile as (...args: Parameters<typeof actual.readFile>) => Promise<unknown>)(...args);
    },
  };
});

let root: string;
let stateRoot: string;
let peerRoot: string;
const clients: Client[] = [];
const closers: Array<() => Promise<void>> = [];
const boundKeys = new Set<string>();
const savedEnv: Array<[string, string | undefined]> = [];
const REQUEST_ID = 'mutex-gate-request';
const NOW = Date.now();

beforeEach(async () => {
  noticeFailure.target = null;
  root = await mkdtemp(join(tmpdir(), 'xc-v01010-tool-paths-'));
  stateRoot = join(root, '.crosschat');
  peerRoot = join(root, 'peers');
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']) {
    savedEnv.push([key, process.env[key]]);
    process.env[key] = join(root, 'fake-home');
  }
  const team = newTeamState({ teamId: 'default', founderKey: 'a', now: NOW });
  team.members.push(
    { key: 'a', sessionId: 'sess_a', role: 'peer', joinedAt: NOW, lastSeen: NOW, identity: 'self' },
    { key: 'b', sessionId: 'sess_b', role: 'worker', joinedAt: NOW, lastSeen: NOW, identity: 'self' },
    { key: 'c', sessionId: 'sess_c', role: 'worker', joinedAt: NOW, lastSeen: NOW, identity: 'self' },
  );
  team.leadKey = 'a';
  await writeTeam(stateRoot, team);
  for (const sid of ['sess_a', 'sess_b', 'sess_c']) {
    await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: NOW, lastSeen: NOW });
  }
  bindAs('b');
});

afterEach(async () => {
  try {
    for (const release of ledgerGate.waiters.splice(0)) release();
    ledgerGate.target = null;
    ledgerGate.hits = 0;
    ledgerGate.needed = 0;
    noticeFailure.target = null;
    for (const close of closers.splice(0)) await close();
    clients.length = 0;
    for (const key of boundKeys) identityStore.unbind(key);
    boundKeys.clear();
    identityStore.unbind('__stdio__');
  } finally {
    for (const [key, value] of savedEnv.splice(0)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

function bindAs(key: 'a' | 'b' | 'c', connectionKey = '__stdio__'): void {
  identityStore.bind(connectionKey, {
    sessionKey: `xc:default:${key}`, teamId: 'default', name: key, agentKey: key,
    sessionId: `sess_${key}`, role: key === 'a' ? 'peer' : 'worker', boundAt: NOW,
  });
  boundKeys.add(connectionKey);
}

async function connect(transportSessionId: string, member: 'a' | 'b' | 'c' = 'b'): Promise<Client> {
  bindAs(member, transportSessionId);
  const connection = await connectToolClient({
    stateRoot, workspace: root,
    env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' },
  }, { transportSessionId });
  clients.push(connection.client);
  closers.push(connection.close);
  return connection.client;
}

async function seedRequest(): Promise<string> {
  const message = createMessage('c', 'b', JSON.stringify({
    type: 'tool_request', requestId: REQUEST_ID, from: 'c', tool: 'mcp__probe__ping',
    args: {}, reason: 'mutex test', approval: { required: true },
  }));
  await createToolRequest(stateRoot, {
    requestId: REQUEST_ID, from: 'c', to: 'b', tool: 'mcp__probe__ping', reason: 'mutex test',
    requestMessageId: message.id, requestFingerprint: toolRequestFingerprint(message.content),
    ttlMs: 3_600_000, maxResultChars: 64_000, state: 'pending', createdAt: NOW, expiresAt: NOW + 3_600_000,
  });
  await appendMailbox(stateRoot, 'default', 'b', message);
  return message.id;
}

function armLedgerGate(needed: number): void {
  ledgerGate.target = toolRequestFile(stateRoot, REQUEST_ID);
  ledgerGate.hits = 0;
  ledgerGate.needed = needed;
  ledgerGate.waiters = [];
}

async function waitForGate(): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (ledgerGate.hits < ledgerGate.needed) {
    if (Date.now() > deadline) throw new Error('approval gate barrier not reached');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function refusalCount(): Promise<number> {
  return (await readMailbox(stateRoot, 'default', 'c'))
    .filter((message) => {
      try {
        const frame = JSON.parse(message.content) as Record<string, unknown>;
        return frame['type'] === 'tool_result' && frame['status'] === 'refused';
      } catch { return false; }
    }).length;
}

async function seedTeamLock(): Promise<string> {
  const path = lockFile(stateRoot, teamLockNames(stateRoot, 'default').file);
  await mkdir(join(stateRoot, 'locks'), { recursive: true });
  await writeFile(path, JSON.stringify({ pid: process.pid, ts: Date.now(), token: 'mutex-test' }));
  return path;
}

const realSetTimeout = globalThis.setTimeout.bind(globalThis) as unknown as typeof setTimeout;
async function settleUnderFakeClock<T>(promise: Promise<T>): Promise<T> {
  const marker = promise.then(() => 'settled' as const, () => 'settled' as const);
  for (let index = 0; index < 600; index += 1) {
    const state = await Promise.race([marker, Promise.resolve('pending' as const)]);
    if (state === 'settled') return promise;
    await vi.advanceTimersByTimeAsync(3_000);
    await new Promise<void>((resolve) => realSetTimeout(resolve, 0));
  }
  return promise;
}

async function events(): Promise<Array<Record<string, unknown>>> {
  try {
    return (await readFile(engineLogFile(stateRoot), 'utf8')).split('\n')
      .filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

describe('v0.10.10-04：审批门临界区', () => {
  for (const action of ['approve', 'deny'] as const) {
    it(`CB1 ${action} 锁忙零写入，释放后成功且回执恰一份`, async () => {
      await seedRequest();
      const client = await connect('transport-cb1', 'a');
      const lockPath = await seedTeamLock();
      vi.useFakeTimers();
      let result: Awaited<ReturnType<typeof callTool>>;
      try {
        result = await settleUnderFakeClock(callTool(client, 'xc_review', { action, axis: 'approval', id: REQUEST_ID }));
      } finally {
        vi.useRealTimers();
      }
      expect(result!.isError).toBe(true);
      expect(toolPayload(result!)).toMatchObject({ error: 'busy' });
      expect(await readApprovalFile(stateRoot, REQUEST_ID)).toMatchObject({ status: 'missing' });
      expect((await readToolRequest(stateRoot, REQUEST_ID))?.state).toBe('pending');
      expect(await readMailbox(stateRoot, 'default', 'c')).toHaveLength(0);
      expect((await events()).filter((event) => event['event'] === 'tool-approval')).toHaveLength(0);
      await rm(lockPath, { force: true });
      expect((await callTool(client, 'xc_review', { action, axis: 'approval', id: REQUEST_ID })).isError).toBeFalsy();
      expect((await events()).filter((event) => event['event'] === 'tool-approval')).toHaveLength(1);
      const receipts = (await readMailbox(stateRoot, 'default', 'c'))
        .filter((message) => JSON.parse(message.content)['type'] === 'approval_result');
      expect(receipts).toHaveLength(1);
    }, 30_000);
  }

  it('CB2 历史分页首拒锁忙零写入，释放后复读完成首拒', async () => {
    const messageId = await seedRequest();
    const client = await connect('transport-cb2');
    const lockPath = await seedTeamLock();
    vi.useFakeTimers();
    let result: Awaited<ReturnType<typeof callTool>>;
    try {
      result = await settleUnderFakeClock(callTool(client, 'xc_read', { scope: 'mail', id: messageId }));
    } finally {
      vi.useRealTimers();
    }
    expect(result!.isError).toBe(true);
    expect(toolPayload(result!)).toMatchObject({ error: 'busy' });
    const busyLedger = await readToolRequest(stateRoot, REQUEST_ID);
    expect(busyLedger?.state).toBe('pending');
    expect(busyLedger?.resultMessageId).toBeUndefined();
    expect(busyLedger?.approvalNotifiedAt).toBeUndefined();
    expect(await readMailbox(stateRoot, 'default', 'c')).toHaveLength(0);
    expect(await readMailbox(stateRoot, 'default', 'a')).toHaveLength(0);
    expect((await events()).filter((event) => event['event'] === 'tool-decision')).toHaveLength(0);
    await rm(lockPath, { force: true });
    const retry = await callTool(client, 'xc_read', { scope: 'mail', id: messageId });
    expect(retry.isError, JSON.stringify(toolPayload(retry))).toBeFalsy();
    expect((await readToolRequest(stateRoot, REQUEST_ID))?.state).toBe('refused');
    expect(await refusalCount()).toBe(1);
    const leadRequests = (await readMailbox(stateRoot, 'default', 'a'))
      .filter((message) => JSON.parse(message.content)['type'] === 'approval_request');
    expect(leadRequests.length).toBeLessThanOrEqual(1);
  }, 30_000);

  it('CB3 收件箱锁忙对照：台账 pending、请求方无回执', async () => {
    await seedRequest();
    const client = await connect('transport-cb3');
    const lockPath = await seedTeamLock();
    vi.useFakeTimers();
    let result: Awaited<ReturnType<typeof callTool>>;
    try {
      result = await settleUnderFakeClock(callTool(client, 'xc_read', { scope: 'inbox' }));
    } finally {
      vi.useRealTimers();
    }
    expect(result!.isError).toBe(true);
    expect(toolPayload(result!)).toMatchObject({ error: 'busy' });
    expect((await readToolRequest(stateRoot, REQUEST_ID))?.state).toBe('pending');
    expect(await readMailbox(stateRoot, 'default', 'c')).toHaveLength(0);
    await rm(lockPath, { force: true });
  }, 30_000);
});

describe('v0.10.10-03：真实 MCP 工具路径', () => {
  // 台账迁移没有互斥是本版已知缺口，不在 03 处理，由 04 在新临界区里修；
  // 04 起首拒整段持团队锁：只等首个读者抵达，另一调用在锁外排队。
  it('G1 收件箱与历史分页交错：首拒回执恰好一份', async () => {
    await seedRequest();
    const inboxClient = await connect('transport-inbox');
    const mailClient = await connect('transport-mail');
    armLedgerGate(1);
    const inbox = callTool(inboxClient, 'xc_read', { scope: 'inbox' });
    const mail = callTool(mailClient, 'xc_read', { scope: 'mail', id: (await readMailbox(stateRoot, 'default', 'b'))[0]!.id });
    try {
      try { await waitForGate(); } catch (error) {
        const settled = await Promise.allSettled([inbox, mail]);
        throw new Error(`${String(error)}; results=${JSON.stringify(settled)}`);
      }
      await Promise.all([inbox, mail]);
      expect(await refusalCount()).toBe(1);
    } finally {
      for (const release of ledgerGate.waiters.splice(0)) release();
      await Promise.allSettled([inbox, mail]);
    }
  }, 15_000);

  it('G2 两条历史分页同时读同一帧：首拒回执恰好一份', async () => {
    const messageId = await seedRequest();
    const first = await connect('transport-mail-a');
    const second = await connect('transport-mail-b');
    armLedgerGate(1);
    const reads = [
      callTool(first, 'xc_read', { scope: 'mail', id: messageId }),
      callTool(second, 'xc_read', { scope: 'mail', id: messageId }),
    ];
    try {
      try { await waitForGate(); } catch (error) {
        const settled = await Promise.allSettled(reads);
        throw new Error(`${String(error)}; results=${JSON.stringify(settled)}`);
      }
      await Promise.all(reads);
      expect(await refusalCount()).toBe(1);
    } finally {
      for (const release of ledgerGate.waiters.splice(0)) release();
      await Promise.allSettled(reads);
    }
  }, 15_000);

  it('G3 重复翻页：有效台账的首拒回执至多一份', async () => {
    const messageId = await seedRequest();
    const client = await connect('transport-repeat');
    for (let page = 0; page < 3; page += 1) {
      await callTool(client, 'xc_read', { scope: 'mail', id: messageId, offset: page });
    }
    expect(await refusalCount()).toBeLessThanOrEqual(1);
  }, 15_000);

  it('G4 接管通知失败：notice_delivery_failed 且 committed，任务板 lead 已换人', async () => {
    noticeFailure.target = 'a';
    const client = await connect('transport-takeover', 'b');
    const result = await callTool(client, 'xc_team', { action: 'init', takeover: true });
    expect(result.isError, JSON.stringify({ payload: toolPayload(result) })).toBe(true);
    const payload = toolPayload(result);
    expect(payload).toMatchObject({
      error: 'notice_delivery_failed', committed: true, action: 'team-init-takeover',
      missingNotice: 'takeover-notice-to-previous-lead', to: 'a',
    });
    expect(String(result.content[0]?.text)).toContain('接管已生效；给旧主控的通知未入箱');
    expect((await readTeam(stateRoot, 'default'))?.leadKey).toBe('b');
    const recorded = await events();
    expect(recorded.filter((event) => event['event'] === 'lead-set')).toEqual([
      expect.objectContaining({ teamId: 'default', by: 'b', takeover: true, from: 'a' }),
    ]);
    expect(existsSync(snapshotFile(stateRoot, 'default'))).toBe(true);
    expect(recorded.some((event) => String(event['event']).startsWith('wake-'))).toBe(false);
  }, 15_000);

  it('G5 移交自回执失败：调用成功并带 warnings，新 lead 通知照常在箱', async () => {
    await mkdir(inboxFile(stateRoot, 'default', 'a'), { recursive: true });
    const client = await connect('transport-transfer', 'a');
    const result = await callTool(client, 'xc_team', { action: 'transfer', to: 'b' });
    expect(result.isError).toBeFalsy();
    const payload = toolPayload(result);
    expect(payload['warnings'], JSON.stringify(payload)).toEqual([expect.stringContaining('receipt to self not delivered:')]);
    expect(String(result.content[0]?.text)).toContain((payload['warnings'] as string[])[0]!);
    expect((await readTeam(stateRoot, 'default'))?.leadKey).toBe('b');
    expect(await readMailbox(stateRoot, 'default', 'b')).toHaveLength(1);
  }, 15_000);

  it('G6 两处收件箱路径的首拒与待批通知各恰好一份', async () => {
    await seedRequest();
    const client = await connect('transport-inbox-only');
    const result = await callTool(client, 'xc_read', { scope: 'inbox' });
    expect(result.isError).toBeFalsy();
    expect(await refusalCount()).toBe(1);
    const leadFrames = (await readMailbox(stateRoot, 'default', 'a'))
      .map((message) => JSON.parse(message.content) as Record<string, unknown>)
      .filter((frame) => frame['type'] === 'approval_request');
    expect(leadFrames).toHaveLength(1);
  }, 15_000);
});
