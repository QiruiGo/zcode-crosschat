/** v0.10.10-03：真实 MCP 入口的审批门交错与提交后通知失败契约。 */
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { callTool, connectToolClient, toolPayload } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { appendMailbox, createMessage, readMailbox } from '../core/mailbox.js';
import { createToolRequest } from '../core/toolledger.js';
import { inboxFile, toolRequestFile } from '../core/paths.js';
import { writeSession } from '../core/registry.js';

const ledgerGate = vi.hoisted(() => ({
  target: null as string | null,
  entered: 0,
  needed: 0,
  release: null as (() => void) | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (ledgerGate.target !== null && String(args[0]) === ledgerGate.target
        && ledgerGate.entered < ledgerGate.needed) {
        ledgerGate.entered += 1;
        if (ledgerGate.entered === ledgerGate.needed) ledgerGate.release?.();
        while (ledgerGate.entered > 0 && ledgerGate.release !== null) {
          if (ledgerGate.entered >= ledgerGate.needed && ledgerGate.release !== null) {
            // 两名读者都抵达后才统一放行；release 置空即栅栏失效。
            const release = ledgerGate.release;
            if (ledgerGate.entered >= ledgerGate.needed) {
              ledgerGate.release = null;
              release();
              break;
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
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
  ledgerGate.release?.();
  ledgerGate.target = null;
  ledgerGate.entered = 0;
  ledgerGate.needed = 0;
  ledgerGate.release = null;
  for (const close of closers.splice(0)) await close();
  clients.length = 0;
  for (const key of boundKeys) identityStore.unbind(key);
  boundKeys.clear();
  identityStore.unbind('__stdio__');
  for (const [key, value] of savedEnv.splice(0)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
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
  await createToolRequest(stateRoot, {
    requestId: REQUEST_ID, from: 'c', to: 'b', tool: 'mcp__probe__ping', reason: 'mutex test',
    ttlMs: 3_600_000, maxResultChars: 64_000, state: 'pending', createdAt: NOW, expiresAt: NOW + 3_600_000,
  });
  const message = createMessage('c', 'b', JSON.stringify({
    type: 'tool_request', requestId: REQUEST_ID, from: 'c', tool: 'mcp__probe__ping',
    args: {}, reason: 'mutex test', approval: { required: true },
  }));
  await appendMailbox(stateRoot, 'default', 'b', message);
  return message.id;
}

function armLedgerGate(needed: number): void {
  ledgerGate.target = toolRequestFile(stateRoot, REQUEST_ID);
  ledgerGate.entered = 0;
  ledgerGate.needed = needed;
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  ledgerGate.release = () => { ledgerGate.release = null; release(); };
  void promise;
}

async function waitForGate(): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (ledgerGate.entered < ledgerGate.needed) {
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

describe('v0.10.10-03：真实 MCP 工具路径', () => {
  // 台账迁移没有互斥是本版已知缺口，不在 03 处理，由 04 在新临界区里修；
  // 04 修好后这条会转红，届时去掉 .fails。
  it.fails('G1 收件箱与历史分页交错：首拒回执恰好一份', async () => {
    await seedRequest();
    const inboxClient = await connect('transport-inbox');
    const mailClient = await connect('transport-mail');
    armLedgerGate(2);
    const inbox = callTool(inboxClient, 'xc_read', { scope: 'inbox' });
    const mail = callTool(mailClient, 'xc_read', { scope: 'mail', id: (await readMailbox(stateRoot, 'default', 'b'))[0]!.id });
    try {
      try { await waitForGate(); } catch (error) {
        const settled = await Promise.allSettled([inbox, mail]);
        throw new Error(`${String(error)}; results=${JSON.stringify(settled)}`);
      }
      ledgerGate.release?.();
      await Promise.all([inbox, mail]);
      expect(await refusalCount()).toBe(1);
    } finally {
      ledgerGate.release?.();
      await Promise.allSettled([inbox, mail]);
    }
  }, 15_000);

  it('G2 两条历史分页同时读同一帧：首拒回执恰好一份', async () => {
    const messageId = await seedRequest();
    const first = await connect('transport-mail-a');
    const second = await connect('transport-mail-b');
    armLedgerGate(2);
    const reads = [
      callTool(first, 'xc_read', { scope: 'mail', id: messageId }),
      callTool(second, 'xc_read', { scope: 'mail', id: messageId }),
    ];
    try {
      try { await waitForGate(); } catch (error) {
        const settled = await Promise.allSettled(reads);
        throw new Error(`${String(error)}; results=${JSON.stringify(settled)}`);
      }
      ledgerGate.release?.();
      await Promise.all(reads);
      expect(await refusalCount()).toBe(1);
    } finally {
      ledgerGate.release?.();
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
    await mkdir(inboxFile(stateRoot, 'default', 'a'), { recursive: true });
    const client = await connect('transport-takeover', 'b');
    const result = await callTool(client, 'xc_team', { action: 'init', takeover: true });
    expect(result.isError, JSON.stringify({ payload: toolPayload(result), mailboxIsDirectory: (await stat(inboxFile(stateRoot, 'default', 'a'))).isDirectory() })).toBe(true);
    const payload = toolPayload(result);
    expect(payload).toMatchObject({
      error: 'notice_delivery_failed', committed: true, action: 'team-init-takeover',
      missingNotice: 'takeover-notice-to-previous-lead', to: 'a',
    });
    expect(String(result.content[0]?.text)).toContain('接管已生效；给旧主控的通知未入箱');
    expect((await readTeam(stateRoot, 'default'))?.leadKey).toBe('b');
  }, 15_000);

  it('G5 移交自回执失败：调用成功并带 warnings，新 lead 通知照常在箱', async () => {
    await mkdir(inboxFile(stateRoot, 'default', 'a'), { recursive: true });
    const client = await connect('transport-transfer', 'a');
    const result = await callTool(client, 'xc_team', { action: 'transfer', to: 'b' });
    expect(result.isError).toBeFalsy();
    const payload = toolPayload(result);
    expect(payload['warnings'], JSON.stringify(payload)).toEqual([expect.stringContaining('receipt to self not delivered:')]);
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
