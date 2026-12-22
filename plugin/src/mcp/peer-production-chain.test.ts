import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, expect, it, vi } from 'vitest';
import { appendPeerInbox, appendPeerQueue, readPeerQueue } from '../core/peermsg.js';
import { peerAuditLogFile, peerInboxFile, writePeerBaseRecord } from '../core/peerdir.js';
import { GuardedStdioTransport } from '../transport/mcpstdio.js';
import { registerReadTools } from './tools-read.js';
import { createToolCore } from './core.js';
import { withPeerDrain } from './peer-drain.js';
import { getPeerServices, resetPeerServicesForTests } from './peer-services.js';
import { clearPeerSessionContext, setPeerSessionContext } from './peer-drain.js';
import { stopPeerEndpoint } from '../transport/pipe.js';

const ledgerFault = vi.hoisted(() => ({ write: false, read: false }));
const inboxFault = vi.hoisted(() => ({ remove: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (path: unknown, ...args: unknown[]) => {
      if (ledgerFault.write && String(path).includes('.processed.jsonl')) {
        throw Object.assign(new Error('ledger write denied'), { code: 'EPERM' });
      }
      return (actual.open as (p: unknown, a: unknown) => Promise<unknown>)(path, args[0]);
    },
    readFile: async (path: unknown, ...args: unknown[]) => {
      if (ledgerFault.read && String(path).includes('.processed.jsonl')) {
        throw Object.assign(new Error('ledger read denied'), { code: 'EIO' });
      }
      return (actual.readFile as (p: unknown, a: unknown) => Promise<unknown>)(path, args[0]);
    },
    rm: async (path: unknown, ...args: unknown[]) => {
      if (inboxFault.remove && /[\\/]inbox[\\/][^\\/]+\.jsonl$/.test(String(path))) {
        throw Object.assign(new Error('inbox removal denied'), { code: 'EBUSY' });
      }
      return (actual.rm as (p: unknown, a: unknown) => Promise<void>)(path, args[0]);
    },
  };
});

const dirs: string[] = [];
afterEach(async () => {
  ledgerFault.write = false;
  ledgerFault.read = false;
  inboxFault.remove = false;
  clearPeerSessionContext();
  resetPeerServicesForTests();
  await stopPeerEndpoint();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const item = (msgId: string, text: string) => ({
  msgId, from: 'a', fromSessionId: 'a-session', hopChain: ['a'], text, ts: 1, via: 'pipe' as const,
});

class InspectableStdout extends Writable {
  readonly chunks: string[] = [];
  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.chunks.push(String(chunk));
    callback();
  }
}

class GuardedTeeTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  constructor(private readonly inner: Transport, private readonly guarded: GuardedStdioTransport) {}
  async start(): Promise<void> {
    this.inner.onmessage = (message) => this.onmessage?.(message);
    this.inner.onerror = (error) => this.onerror?.(error);
    this.inner.onclose = () => this.onclose?.();
    await this.inner.start();
  }
  async send(message: JSONRPCMessage): Promise<void> {
    // The production response path is GuardedStdioTransport with inspectable
    // fake stdout; the in-memory leg only delivers the same bytes to the SDK client.
    await this.guarded.send(message);
    await this.inner.send(message);
  }
  async close(): Promise<void> {
    await this.inner.close();
    await this.guarded.close();
  }
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'peer-production-'));
  dirs.push(root);
  const workspace = join(root, 'ws');
  const stateRoot = join(workspace, '.crosschat');
  mkdirSync(join(stateRoot, 'registry', 'sessions'), { recursive: true });
  mkdirSync(join(stateRoot, 'teams', 'default'), { recursive: true });
  mkdirSync(join(stateRoot, 'logs'), { recursive: true });
  const peerRoot = join(root, 'peers');
  mkdirSync(peerRoot, { recursive: true });
  const sid = 'sess_probe_b';
  await writePeerBaseRecord(peerRoot, { sessionId: sid, cwd: workspace, pid: process.pid, startedAt: Date.now(), lastSeen: Date.now(), permissionMode: 'prompting', source: null });
  const deps = { stateRoot, workspace, env: { XC_MESSAGING_DIR: peerRoot } };
  await getPeerServices(deps).register({ name: 'probe-b', sessionId: sid });
  setPeerSessionContext({ sessionId: sid, name: 'probe-b', pid: process.pid, root: peerRoot });
  const server = new McpServer({ name: 'peer-production-server', version: '1.0.0' });
  registerReadTools(server, deps, createToolCore(deps), new Map());
  const wrapped = withPeerDrain(createToolCore(deps), deps);
  server.tool('xc_probe_face_b', {}, async () => wrapped.xc_status({}, 'unused'));
  const output = new InspectableStdout();
  const guarded = new GuardedStdioTransport(new PassThrough(), output);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(new GuardedTeeTransport(serverTransport, guarded));
  const client = new Client({ name: 'peer-production-client', version: '1.0.0' });
  await client.connect(clientTransport);
  return { deps, peerRoot, sid, client, output, server };
}

function payload(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  if (result.isError) throw new Error(JSON.stringify(result));
  const content = result.content as Array<{ type: string; text?: string }>;
  const text = content.find((block) => block.type === 'text' && block.text?.includes('"count"'))?.text;
  if (text === undefined) throw new Error(JSON.stringify(result));
  return JSON.parse(text) as Record<string, unknown>;
}

async function seedRateLimitedInbox(peerRoot: string, sid: string): Promise<void> {
  for (let i = 0; i < 31; i++) await appendPeerInbox(peerRoot, sid, item(`bulk-${i}`, `BULK-${i}`));
}

function auditEvents(peerRoot: string): Array<Record<string, unknown>> {
  return readFileSync(peerAuditLogFile(peerRoot), 'utf8').trim().split('\n').filter(Boolean)
    .map((line) => {
      const parsed = JSON.parse(line) as { event?: Record<string, unknown> };
      return parsed.event ?? parsed;
    });
}

it('real McpServer and GuardedStdioTransport consume once and the next read is empty', async () => {
  const { peerRoot, sid, client, output, server } = await fixture();
  try {
    await appendPeerQueue(peerRoot, sid, item('m-1', 'PROBE-ONE'));
    const first = payload(await client.callTool({ name: 'xc_read', arguments: { scope: 'peer' } }));
    expect(first.count).toBe(1);
    expect(JSON.stringify(first.envelopes)).toContain('PROBE-ONE');
    expect(output.chunks.join('')).toContain('PROBE-ONE');
    expect((await readPeerQueue(peerRoot, sid)).map((entry) => entry.msgId)).toEqual([]);
    const second = payload(await client.callTool({ name: 'xc_read', arguments: { scope: 'peer' } }));
    expect(second.count).toBe(0);
  } finally {
    await client.close();
    await server.close();
  }
}, 30000);

it('real MCP read still returns and consumes when the inbox ledger is unwritable', async () => {
  const { peerRoot, sid, client, server } = await fixture();
  try {
    await seedRateLimitedInbox(peerRoot, sid);
    await appendPeerQueue(peerRoot, sid, item('ledger-one', 'LEDGER-ONE'));
    ledgerFault.write = true;
    const result = payload(await client.callTool({ name: 'xc_read', arguments: { scope: 'peer', limit: 1 } }));
    expect(result.count).toBe(1);
    expect(JSON.stringify(result.envelopes)).toContain('LEDGER-ONE');
    expect((await readPeerQueue(peerRoot, sid)).map((entry) => entry.msgId)).toEqual(
      Array.from({ length: 30 }, (_, i) => `bulk-${i}`),
    );
    const events = auditEvents(peerRoot);
    expect(events.filter((event) => event.event === 'peer-inbox-ledger-error' && event.operation === 'recover')).toHaveLength(1);
    expect(events.filter((event) => event.event === 'peer-inbox-ledger-error' && event.operation === 'record-consumed')).toHaveLength(1);
  } finally {
    await client.close();
    await server.close();
  }
}, 30000);

it('real MCP tool-gap face still appends its envelope when the inbox ledger is unwritable', async () => {
  const { peerRoot, sid, client, output, server } = await fixture();
  try {
    await seedRateLimitedInbox(peerRoot, sid);
    await appendPeerQueue(peerRoot, sid, item('ledger-gap', 'LEDGER-GAP'));
    ledgerFault.write = true;
    const result = await client.callTool({ name: 'xc_probe_face_b', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.content).toHaveLength(3);
    expect(JSON.stringify(result.content)).toContain('LEDGER-GAP');
    expect(output.chunks.join('')).toContain('LEDGER-GAP');
    const remaining = (await readPeerQueue(peerRoot, sid)).map((entry) => entry.msgId);
    expect(remaining).toEqual(Array.from({ length: 26 }, (_, i) => `bulk-${i + 4}`));
    expect(remaining).not.toContain('ledger-gap');
    const events = auditEvents(peerRoot);
    expect(events.filter((event) => event.event === 'peer-inbox-ledger-error' && event.operation === 'recover')).toHaveLength(1);
    expect(events.filter((event) => event.event === 'peer-inbox-ledger-error' && event.operation === 'record-consumed')).toHaveLength(1);
  } finally {
    await client.close();
    await server.close();
  }
}, 30000);

it('real MCP recovery continues and audits once when the inbox ledger is unwritable', async () => {
  const { peerRoot, sid, client, server } = await fixture();
  try {
    await appendPeerInbox(peerRoot, sid, item('ledger-recover', 'LEDGER-RECOVER'));
    ledgerFault.write = true;
    const result = payload(await client.callTool({ name: 'xc_read', arguments: { scope: 'peer' } }));
    expect(result.count).toBe(1);
    expect(JSON.stringify(result.envelopes)).toContain('LEDGER-RECOVER');
    expect(await readPeerQueue(peerRoot, sid)).toEqual([]);
    const events = auditEvents(peerRoot);
    expect(events.filter((event) => event.event === 'peer-inbox-ledger-error' && event.operation === 'recover')).toHaveLength(1);
  } finally {
    await client.close();
    await server.close();
  }
}, 30000);

it('real MCP read still returns and consumes when the inbox file cannot be removed', async () => {
  const { peerRoot, sid, client, server } = await fixture();
  try {
    const inbox = peerInboxFile(peerRoot, sid);
    await appendPeerInbox(peerRoot, sid, item('inbox-busy', 'INBOX-BUSY'));
    inboxFault.remove = true;
    const first = payload(await client.callTool({ name: 'xc_read', arguments: { scope: 'peer' } }));
    expect(first.count).toBe(1);
    expect(JSON.stringify(first.envelopes)).toContain('INBOX-BUSY');
    expect(await readPeerQueue(peerRoot, sid)).toEqual([]);
    expect(existsSync(inbox)).toBe(true);
    expect(existsSync(`${inbox}.processed.jsonl`)).toBe(true);
    expect(auditEvents(peerRoot).filter((event) => event.event === 'peer-inbox-discard-error')).toHaveLength(1);

    inboxFault.remove = false;
    const second = payload(await client.callTool({ name: 'xc_read', arguments: { scope: 'peer' } }));
    expect(second.count).toBe(0);
    expect(existsSync(inbox)).toBe(false);
    expect(existsSync(`${inbox}.processed.jsonl`)).toBe(false);
  } finally {
    await client.close();
    await server.close();
  }
}, 30000);

it('real MCP recovery continues when the inbox ledger cannot be read', async () => {
  const { peerRoot, sid, client, server } = await fixture();
  try {
    await appendPeerInbox(peerRoot, sid, item('ledger-read', 'LEDGER-READ'));
    ledgerFault.read = true;
    const result = payload(await client.callTool({ name: 'xc_read', arguments: { scope: 'peer' } }));
    expect(result.count).toBe(1);
    expect(JSON.stringify(result.envelopes)).toContain('LEDGER-READ');
    expect(await readPeerQueue(peerRoot, sid)).toEqual([]);
  } finally {
    await client.close();
    await server.close();
  }
}, 30000);

it('two real concurrent McpServer reads consume disjoint batches', async () => {
  const { peerRoot, sid, client, server } = await fixture();
  try {
    await appendPeerQueue(peerRoot, sid, item('m-1', 'PROBE-ONE'));
    await appendPeerQueue(peerRoot, sid, item('m-2', 'PROBE-TWO'));
    const [first, second] = await Promise.all([
      client.callTool({ name: 'xc_read', arguments: { scope: 'peer', limit: 1 } }),
      client.callTool({ name: 'xc_read', arguments: { scope: 'peer', limit: 1 } }),
    ]);
    const a = payload(first);
    const b = payload(second);
    expect(a.count).toBe(1);
    expect(b.count).toBe(1);
    expect(JSON.stringify(a.envelopes)).not.toBe(JSON.stringify(b.envelopes));
    expect(await readPeerQueue(peerRoot, sid)).toEqual([]);
  } finally {
    await client.close();
    await server.close();
  }
}, 30000);
