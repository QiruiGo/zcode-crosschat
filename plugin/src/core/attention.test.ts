import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import {
  ATTENTION_TTL_MS,
  captureHeadlessReply,
  collectPendingUser,
  markHeadlessTurn,
  prepareAttentionText,
  truncateAttentionText,
  type HeadlessReply,
} from './attention.js';
import { createToolRequest, type ToolRequestLedger } from './toolledger.js';
import { newTeamState, writeTeam } from './teamstate.js';
import type { Task } from './types.js';

let root: string;
let now: number;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'xc-attention-'));
  now = Date.now();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function payload(text: string, timestamp: number | string = now): { raw: Record<string, unknown>; str: (a: string, b: string) => string | undefined } {
  const raw = { session_id: 'sess-a', timestamp, turnId: 'turn-1', last_assistant_message: text, stop_hook_active: false };
  return { raw, str: (a, b) => typeof raw[a as keyof typeof raw] === 'string' ? raw[a as keyof typeof raw] as string : typeof raw[b as keyof typeof raw] === 'string' ? raw[b as keyof typeof raw] as string : undefined };
}
function marker(spawnedAt = now - 10): void {
  mkdirSync(join(root, 'attention', 'inflight'), { recursive: true });
  writeFileSync(join(root, 'attention', 'inflight', 'sess-a.json'), JSON.stringify({ spawnedAt, scene: 'message', by: 'alice', teamId: 'default' }));
}
function reply(by: string, ts: number, text = by): HeadlessReply {
  return { id: `${by}-${ts}`, ts, kind: 'headless-reply', by, turnId: `turn-${ts}`, scene: 'message', text };
}
function writeReplies(rows: HeadlessReply[]): void {
  mkdirSync(join(root, 'attention'), { recursive: true });
  writeFileSync(join(root, 'attention', 'default.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}
function task(overrides: Partial<Task>): Task {
  return { id: 't-1', title: 'task', prompt: 'p', dependsOn: [], status: 'pending', assignee: null,
    attempt: 0, attemptId: null, createdBy: 'lead', createdAt: now, updatedAt: now,
    lastProgressTs: now, result: null, error: null, evidence: [], history: [], ...overrides };
}

describe('attention text preparation', () => {
  it('caps ASCII at 2048 code points including the marker', () => {
    const text = truncateAttentionText('x'.repeat(3000));
    expect(Array.from(text)).toHaveLength(2048);
    expect(text.endsWith('…[truncated]')).toBe(true);
  });
  it('does not split surrogate pairs and remains valid UTF-8', () => {
    const text = truncateAttentionText('😀'.repeat(3000));
    expect(Array.from(text)).toHaveLength(2048);
    expect(text.endsWith('😀…[truncated]')).toBe(true);
    expect(Buffer.from(text, 'utf8').toString('utf8')).toBe(text);
  });
  it('masks credential shapes and cleans control characters', () => {
    const value = 'Bad Gateway ' + ['token', '=', 'samplevalue123'].join('') + '\u0000\nnext';
    const text = prepareAttentionText(value);
    expect(text).toContain('Bad Gateway [redacted]');
    expect(text).not.toContain('samplevalue123');
    expect(text).not.toMatch(/[\u0000-\u001f]/);
  });
  it('does not persist blank text', () => {
    expect(prepareAttentionText(' \n\t ')).toBe('');
  });
});

describe('attention capture', () => {
  it('captures one marked turn and removes the marker so the second Stop is inert', () => {
    marker();
    captureHeadlessReply(root, payload('请选择 A 或 B'));
    captureHeadlessReply(root, { ...payload('duplicate'), raw: { ...payload('duplicate').raw, stop_hook_active: true } });
    const rows = readFileSync(join(root, 'attention', 'default.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'headless-reply', by: 'alice', turnId: 'turn-1', scene: 'message', text: '请选择 A 或 B' });
    expect(existsSync(join(root, 'attention', 'inflight', 'sess-a.json'))).toBe(false);
  });
  it('does not capture an unmarked turn or a Stop older than spawn', () => {
    captureHeadlessReply(root, payload('interactive'));
    expect(existsSync(join(root, 'attention', 'default.jsonl'))).toBe(false);
    marker();
    captureHeadlessReply(root, payload('early', now - 11));
    expect(existsSync(join(root, 'attention', 'default.jsonl'))).toBe(false);
    expect(existsSync(join(root, 'attention', 'inflight', 'sess-a.json'))).toBe(true);
  });
  it('removes markers older than two hours', () => {
    marker(now - 2 * 60 * 60 * 1000 - 1);
    captureHeadlessReply(root, payload('stale'));
    expect(existsSync(join(root, 'attention', 'inflight', 'sess-a.json'))).toBe(false);
    expect(existsSync(join(root, 'attention', 'default.jsonl'))).toBe(false);
  });
  it('swallows write failures and records one audit event', () => {
    marker();
    mkdirSync(join(root, 'attention', 'default.jsonl'), { recursive: true });
    expect(() => captureHeadlessReply(root, payload('cannot write'))).not.toThrow();
    const audit = readFileSync(join(root, 'logs', 'engine.jsonl'), 'utf8');
    expect(audit).toContain('attention-capture-failed');
    expect(audit.trim().split('\n')).toHaveLength(1);
  });
  it('writes a marker that capture can consume', () => {
    markHeadlessTurn(root, 'sess-a', 'dispatch', 'alice');
    const saved = JSON.parse(readFileSync(join(root, 'attention', 'inflight', 'sess-a.json'), 'utf8'));
    expect(saved).toMatchObject({ scene: 'dispatch', by: 'alice', teamId: 'default' });
    expect(saved.spawnedAt).toBeLessThanOrEqual(Date.now());
  });
  it('parses a numeric string timestamp without falling back to wall time', () => {
    marker(now - 1000);
    const stamp = String(now - 100);
    captureHeadlessReply(root, payload('numeric timestamp', stamp));
    const row = JSON.parse(readFileSync(join(root, 'attention', 'default.jsonl'), 'utf8').trim());
    expect(row.ts).toBe(Number(stamp));
  });
  it('sweeps stale markers for every session during capture', () => {
    marker();
    mkdirSync(join(root, 'attention', 'inflight'), { recursive: true });
    writeFileSync(join(root, 'attention', 'inflight', 'sess-old.json'), JSON.stringify({ spawnedAt: now - 2 * 60 * 60 * 1000 - 1 }));
    captureHeadlessReply(root, payload('fresh'));
    expect(existsSync(join(root, 'attention', 'inflight', 'sess-old.json'))).toBe(false);
    expect(existsSync(join(root, 'attention', 'default.jsonl'))).toBe(true);
  });
  it('audits a malformed marker exactly once and removes it', () => {
    mkdirSync(join(root, 'attention', 'inflight'), { recursive: true });
    const bad = join(root, 'attention', 'inflight', 'sess-a.json');
    writeFileSync(bad, '{bad json');
    captureHeadlessReply(root, payload('ignored'));
    const audit = readFileSync(join(root, 'logs', 'engine.jsonl'), 'utf8').trim().split('\n');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toContain('attention-capture-failed');
    expect(existsSync(bad)).toBe(false);
    expect(existsSync(join(root, 'attention', 'default.jsonl'))).toBe(false);
  });
  it('rotates above 500 lines and the collector reads active plus rotated files', async () => {
    const rows = Array.from({ length: 501 }, (_, index) => reply(`m${index % 3}`, now - 1000 + index));
    rows.push(reply('old', now - ATTENTION_TTL_MS - 1));
    writeReplies(rows);
    marker();
    captureHeadlessReply(root, payload('newest'));
    expect(existsSync(join(root, 'attention', 'default.jsonl'))).toBe(false);
    expect(readdirSync(join(root, 'attention')).filter((name) => name.endsWith('.rot'))).toHaveLength(1);
    const result = await collectPendingUser(root, now);
    expect(result.replies.map((row) => row.by).sort()).toEqual(['alice', 'm0', 'm1', 'm2']);
    expect(result.replies.find((row) => row.by === 'alice')?.text).toBe('newest');
  });
  it('deletes fully expired rotations and keeps at most the newest three', async () => {
    mkdirSync(join(root, 'attention'), { recursive: true });
    writeFileSync(join(root, 'attention', 'default.1.rot'), JSON.stringify(reply('old', now - ATTENTION_TTL_MS - 1)) + '\n');
    for (const stamp of [2, 3, 4]) writeFileSync(join(root, 'attention', `default.${stamp}.rot`), JSON.stringify(reply(`m${stamp}`, now - stamp)) + '\n');
    marker();
    captureHeadlessReply(root, payload('active'));
    expect(existsSync(join(root, 'attention', 'default.1.rot'))).toBe(false);
    expect(readdirSync(join(root, 'attention')).filter((name) => name.endsWith('.rot')).sort())
      .toEqual(['default.2.rot', 'default.3.rot', 'default.4.rot']);
    expect((await collectPendingUser(root, now)).replies.some((row) => row.by === 'm4')).toBe(true);
  });
  it('does not lose a child append that spans rotation', async () => {
    writeReplies(Array.from({ length: 501 }, (_, index) => reply(`m${index % 3}`, now - 1000 + index)));
    marker();
    const file = join(root, 'attention', 'default.jsonl');
    const lateRows = Array.from({ length: 5 }, (_, index) => reply(`late${index}`, now, `late reply ${index}`));
    const script = "const fs=require('node:fs');const fd=fs.openSync(process.argv[1],'a');const rows=JSON.parse(process.argv[2]);process.stdout.write('ready\\n');process.stdin.once('data',()=>{for(const row of rows)fs.appendFileSync(fd,JSON.stringify(row)+'\\n');fs.closeSync(fd);process.exit(0);});";
    const child = spawn(process.execPath, ['-e', script, file, JSON.stringify(lateRows)], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.stdout.once('data', () => resolve());
    });
    captureHeadlessReply(root, payload('rotation trigger'));
    child.stdin.end('go');
    await new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`child exit ${code}`))); });
    const files = readdirSync(join(root, 'attention'));
    expect(files.some((name) => /^default\.\d+\.rot$/.test(name))).toBe(true);
    expect(existsSync(join(root, 'logs', 'engine.jsonl'))).toBe(false);
    const diskIds = new Set(files.filter((name) => name === 'default.jsonl' || name.endsWith('.rot'))
      .flatMap((name) => readFileSync(join(root, 'attention', name), 'utf8').split('\n').filter(Boolean)
        .map((line) => (JSON.parse(line) as HeadlessReply).id)));
    const result = await collectPendingUser(root, now);
    for (const row of lateRows) {
      expect(diskIds.has(row.id)).toBe(true);
      expect(result.replies.find((item) => item.by === row.by)?.text).toBe(row.text);
    }
    expect(result.replies.find((row) => row.by === 'alice')?.text).toBe('rotation trigger');
  });
});

describe('attention pure collector', () => {
  it('collects blocked, fresh failed, pending approvals and latest live replies without writes', async () => {
    const team = newTeamState({ teamId: 'default', founderKey: 'lead', now,
      founder: { key: 'lead', sessionId: 'sid-lead', role: 'peer', joinedAt: now, lastSeen: now } });
    team.tasks = [task({ id: 'b1', status: 'blocked', blockedReason: 'need decision' }),
      task({ id: 'f1', status: 'failed', error: 'failure' }),
      task({ id: 'f-old', status: 'failed', error: 'old', updatedAt: now - ATTENTION_TTL_MS - 1 }),
      task({ id: 'b-empty', status: 'blocked' })];
    await writeTeam(root, team);
    const ledger: ToolRequestLedger = { requestId: 'r1', from: 'alice', to: 'bob', tool: 'mcp__probe__ping',
      reason: 'review', ttlMs: 10000, maxResultChars: 100, state: 'pending', createdAt: now, expiresAt: now + 10000 };
    await createToolRequest(root, ledger);
    writeReplies([reply('alice', now - 1000, 'old'), reply('alice', now - 500, 'new'), reply('bob', now - 2000), reply('expired', now - ATTENTION_TTL_MS - 1)]);
    const listBefore = readdirSync(root).sort();
    const result = await collectPendingUser(root, now);
    expect(result).toMatchObject({ count: 5, blocked: ['b1'], failed: ['f1'], approvals: ['r1'] });
    expect(result.replies.map((row) => row.by)).toEqual(['alice', 'bob']);
    expect(result.replies[0]?.text).toBe('new');
    expect(readdirSync(root).sort()).toEqual(listBefore);
  });
  it('counts a pending request whose canonical approval path is a directory', async () => {
    const ledger: ToolRequestLedger = { requestId: 'r-dir', from: 'alice', to: 'bob', tool: 'mcp__probe__ping',
      reason: 'review', ttlMs: 10000, maxResultChars: 100, state: 'pending', createdAt: now, expiresAt: now + 10000 };
    await createToolRequest(root, ledger);
    mkdirSync(join(root, 'approvals', 'r-dir.json'), { recursive: true });
    expect((await collectPendingUser(root, now)).approvals).toEqual(['r-dir']);
  });
  it('returns zero for missing state without creating it', async () => {
    const missing = join(root, 'missing');
    expect(await collectPendingUser(missing, now)).toEqual({ count: 0, blocked: [], failed: [], approvals: [], replies: [] });
    expect(existsSync(missing)).toBe(false);
  });
});
