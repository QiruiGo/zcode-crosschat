import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fs from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { payloadOf } from './protocol.js';
import { identityStore } from './identity.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { appendMailboxLocked, createMessage } from '../core/mailbox.js';
import { createToolRequest, toolRequestFingerprint } from '../core/toolledger.js';
import { engineLogFile, toolRequestFile } from '../core/paths.js';
import { handleReview, mapReviewError } from './tools-review.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile), readdir: vi.fn(actual.readdir) };
});

const NOW = 1_800_000_000_000;
const REQUEST_ID = 'review-unreadable';
const actualReadFile = vi.mocked(fs.readFile).getMockImplementation()!;
const actualReaddir = vi.mocked(fs.readdir).getMockImplementation()!;
let root: string;
let stateRoot: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'xc-review-unreadable-'));
  stateRoot = join(root, '.crosschat');
  const team = newTeamState({ teamId: 'default', founderKey: 'bee', now: NOW });
  team.members.push(
    { key: 'bee', sessionId: 'sess_bee', role: 'peer', joinedAt: NOW, lastSeen: NOW },
    { key: 'aye', sessionId: 'sess_aye', role: 'worker', joinedAt: NOW, lastSeen: NOW },
    { key: 'lead', sessionId: 'sess_lead', role: 'peer', joinedAt: NOW, lastSeen: NOW },
  );
  team.leadKey = 'lead';
  await writeTeam(stateRoot, team);
  identityStore.bind('conn-lead', {
    sessionKey: 'xc:default:lead', teamId: 'default', name: 'lead', agentKey: 'lead',
    sessionId: 'sess_lead', role: 'peer', boundAt: NOW,
  });
  const content = JSON.stringify({
    type: 'tool_request', requestId: REQUEST_ID, from: 'bee', to: 'aye', tool: 'mcp__probe__ping',
    args: {}, reason: 'unreadable probe', approval: { required: true },
  });
  const message = createMessage('bee', 'aye', content, { deliveryClaimedAt: NOW });
  await appendMailboxLocked(stateRoot, 'default', 'aye', message);
  await createToolRequest(stateRoot, {
    requestId: REQUEST_ID, from: 'bee', to: 'aye', tool: 'mcp__probe__ping', reason: 'unreadable probe',
    ttlMs: 60_000, maxResultChars: 64_000, state: 'pending', createdAt: NOW, expiresAt: NOW + 60_000,
    requestMessageId: message.id, requestFingerprint: toolRequestFingerprint(content),
  });
});

afterEach(() => {
  vi.mocked(fs.readFile).mockReset().mockImplementation(actualReadFile);
  vi.mocked(fs.readdir).mockReset().mockImplementation(actualReaddir);
  rmSync(root, { recursive: true, force: true });
});

async function list(): Promise<Awaited<ReturnType<typeof handleReview>>> {
  try {
    return await handleReview({ stateRoot, workspace: stateRoot, env: { XC_MESSAGING_DIR: join(root, 'peers') } },
      { action: 'list', axis: 'approval' }, 'conn-lead');
  } catch (error) {
    return mapReviewError(error);
  }
}

describe('approval queue storage failures', () => {
  it('discloses a ledger whose file read fails without writing an observation audit', async () => {
    const original = vi.mocked(fs.readFile).getMockImplementation()!;
    vi.mocked(fs.readFile).mockImplementation(async (file, ...args) => {
      if (String(file) === toolRequestFile(stateRoot, REQUEST_ID)) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return original(file, ...args);
    });
    const listed = await list();
    expect(listed.isError).not.toBe(true);
    expect(payloadOf(listed)).toMatchObject({
      count: 0, unreadableLedgers: 1, unreadableLedgerReasons: { readFailed: 1, malformed: 0 },
    });
    expect(payloadOf(listed)['rows']).toEqual([]);
    expect(listed.content[0]?.text).toContain('文件读取失败');
    expect(listed.content[0]?.text).not.toContain('需请求方重发');
    expect(existsSync(engineLogFile(stateRoot))).toBe(false);
  });

  it('describes malformed ledgers separately from storage read failures', async () => {
    writeFileSync(toolRequestFile(stateRoot, 'review-malformed'), '{truncated');
    const listed = await list();
    expect(listed.isError).not.toBe(true);
    expect(payloadOf(listed)).toMatchObject({
      count: 1, unreadableLedgers: 1, unreadableLedgerReasons: { readFailed: 0, malformed: 1 },
    });
    expect(listed.content[0]?.text).toContain('损坏台账已跳过');
    expect(listed.content[0]?.text).toContain('需请求方重发');
    expect(listed.content[0]?.text).not.toContain('文件读取失败');
    expect(existsSync(engineLogFile(stateRoot))).toBe(false);
  });

  it('treats a ledger that disappears after enumeration as missing', async () => {
    const original = vi.mocked(fs.readFile).getMockImplementation()!;
    vi.mocked(fs.readFile).mockImplementation(async (file, ...args) => {
      if (String(file) === toolRequestFile(stateRoot, REQUEST_ID)) {
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      }
      return original(file, ...args);
    });
    const listed = await list();
    expect(listed.isError).not.toBe(true);
    expect(payloadOf(listed)).toMatchObject({ count: 0 });
    expect(payloadOf(listed)['unreadableLedgers']).toBeUndefined();
    expect(existsSync(engineLogFile(stateRoot))).toBe(false);
  });

  it('retains a damaged approval path as an isolated observation row', async () => {
    const current = JSON.parse(readFileSync(toolRequestFile(stateRoot, REQUEST_ID), 'utf8')) as Record<string, unknown>;
    current['approvalFile'] = 123;
    writeFileSync(toolRequestFile(stateRoot, REQUEST_ID), JSON.stringify(current));
    const listed = await list();
    expect(listed.isError).not.toBe(true);
    expect(payloadOf(listed)).toMatchObject({ count: 1 });
    expect((payloadOf(listed)['rows'] as Array<Record<string, unknown>>)[0]).toMatchObject({
      requestId: REQUEST_ID, approvable: false, bindingReason: 'invalid_approval_path', approvalPathStatus: 'malformed',
    });
    expect(existsSync(engineLogFile(stateRoot))).toBe(false);
  });

  it('reports an unreadable ledger directory as unavailable rather than an empty queue', async () => {
    vi.mocked(fs.readdir).mockRejectedValueOnce(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    const listed = await list();
    expect(listed.isError).toBe(true);
    expect(payloadOf(listed)).toMatchObject({ error: 'approval_queue_unavailable' });
    expect(existsSync(engineLogFile(stateRoot))).toBe(false);
  });
});
