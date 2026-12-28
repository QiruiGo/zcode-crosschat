import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import { callToolWithWire, connectToolClient, type ToolClientConnection } from './mcp-client.js';
import { identityStore } from '../mcp/identity.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { appendMailboxLocked, createMessage, readMailbox } from '../core/mailbox.js';
import { cleanupToolArtifacts, commitToolRequest, createToolRequest, readToolRequest, toolRequestFingerprint, updateToolRequest } from '../core/toolledger.js';
import { approvalsFile, engineLogFile, toolRequestFile } from '../core/paths.js';
import { readJsonl } from '../core/jsonl.js';
import * as approval from '../core/toolapproval.js';
import * as ledger from '../core/toolledger.js';
import * as mailbox from '../core/mailbox.js';
import * as toolgate from '../core/toolgate.js';
import { gateToolRequestRender } from '../core/toolgate.js';
import { payloadOf } from '../mcp/protocol.js';

export const APPROVAL_NOW = 1_800_000_000_000;
export const APPROVAL_REQUEST = 'req-matrix';
export const APPROVAL_TOOL = 'mcp__fixture__matrix';

export interface ApprovalEvidence {
  approval: Record<string, unknown> | undefined;
  ledger: Awaited<ReturnType<typeof readToolRequest>>;
  migrations: number;
  receipts: number;
  audits: number;
  approvalWrites: number;
}

export interface ApprovalFixture {
  root: string;
  stateRoot: string;
  clients: ToolClientConnection[];
  seed: (pendingReceipt?: boolean) => Promise<string | undefined>;
  review: (args: Record<string, unknown>, connection?: string) => ReturnType<typeof callToolWithWire>;
  gate: (message: Awaited<ReturnType<typeof readMailbox>>[number]) => ReturnType<typeof gateToolRequestRender>;
  writeApproval: (decision?: 'approved' | 'denied', expiresAt?: number) => ReturnType<typeof approval.writeApprovalFile>;
  evidence: () => Promise<ApprovalEvidence>;
  resultFrame: () => string;
  cleanup: () => ReturnType<typeof cleanupToolArtifacts>;
  advance: (ms: number) => void;
  dispose: () => Promise<void>;
}

let current: ApprovalFixture | undefined;
beforeEach(async () => { current = await createApprovalFixture(); });
afterEach(async () => { await current?.dispose(); current = undefined; });
export function useApprovalFixture(): ApprovalFixture {
  if (current === undefined) throw new Error('approval fixture has not been initialized');
  return current;
}

export async function createApprovalFixture(): Promise<ApprovalFixture> {
  const root = await mkdtemp(join(tmpdir(), 'xc-approval-matrix-'));
  const stateRoot = root;
  const deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' } };
  const team = newTeamState({ teamId: 'default', founderKey: 'a', now: APPROVAL_NOW });
  team.leadKey = 'c';
  team.members.push(
    { key: 'a', sessionId: 'sid-a', role: 'worker', joinedAt: APPROVAL_NOW, lastSeen: APPROVAL_NOW },
    { key: 'b', sessionId: 'sid-b', role: 'worker', joinedAt: APPROVAL_NOW, lastSeen: APPROVAL_NOW },
    { key: 'c', sessionId: 'sid-c', role: 'peer', joinedAt: APPROVAL_NOW, lastSeen: APPROVAL_NOW },
  );
  await writeTeam(stateRoot, team);
  const clients = await Promise.all(['a', 'b', 'c'].map((key) => connectToolClient(deps, { transportSessionId: `conn-${key}` })));
  for (const key of ['a', 'b', 'c']) identityStore.bind(`conn-${key}`, {
    sessionKey: `xc:default:${key}`, teamId: 'default', name: key, agentKey: key,
    sessionId: `sid-${key}`, role: 'worker', boundAt: APPROVAL_NOW,
  });
  let now = APPROVAL_NOW;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const commit = vi.spyOn(ledger, 'commitToolRequest');
  const write = vi.spyOn(approval, 'writeApprovalFile');

  const fixture: ApprovalFixture = {
    root, stateRoot, clients,
    seed: async (pendingReceipt = false) => {
      const content = JSON.stringify({ type: 'tool_request', requestId: APPROVAL_REQUEST, from: 'a', to: 'b', tool: APPROVAL_TOOL,
        args: {}, reason: 'matrix request', approval: { required: true, ttlMs: 10_000 } });
      const message = createMessage('a', 'b', content, { deliveryClaimedAt: APPROVAL_NOW });
      await appendMailboxLocked(stateRoot, 'default', 'b', message);
      let receiptId: string | undefined;
      if (pendingReceipt) {
        const receipt = createMessage('engine', 'a', JSON.stringify({ type: 'tool_result', requestId: APPROVAL_REQUEST, from: 'b', tool: APPROVAL_TOOL,
          status: 'refused', reason: 'approval missing', ts: APPROVAL_NOW }), { deliveryClaimedAt: APPROVAL_NOW });
        await appendMailboxLocked(stateRoot, 'default', 'a', receipt);
        receiptId = receipt.id;
      }
      await createToolRequest(stateRoot, {
        requestId: APPROVAL_REQUEST, from: 'a', to: 'b', tool: APPROVAL_TOOL, reason: 'matrix request',
        requestMessageId: message.id, requestFingerprint: toolRequestFingerprint(content), ttlMs: 10_000,
        maxResultChars: 1_000, state: 'pending', createdAt: APPROVAL_NOW, expiresAt: APPROVAL_NOW + 10_000,
        ...(receiptId === undefined ? {} : { gateReceiptPendingMessageId: receiptId }),
      });
      return receiptId;
    },
    review: (args, connection = 'c') => callToolWithWire(clients.find((_, index) => index === ['a', 'b', 'c'].indexOf(connection))!, 'xc_review', args),
    gate: (message) => gateToolRequestRender(message, { stateRoot, teamId: 'default', readerKey: 'b', now, teamLockHeld: true }),
    writeApproval: (decision = 'approved', expiresAt = APPROVAL_NOW + 1_000) => approval.writeApprovalFile(stateRoot, {
      requestId: APPROVAL_REQUEST, decision, approvedBy: 'c', decidedAt: APPROVAL_NOW, expiresAt, tool: APPROVAL_TOOL, note: 'original',
    }),
    evidence: async () => {
      let approvalValue: Record<string, unknown> | undefined;
      try { approvalValue = JSON.parse(await readFile(approvalsFile(stateRoot, APPROVAL_REQUEST), 'utf8')) as Record<string, unknown>; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const receipts = (await readMailbox(stateRoot, 'default', 'a')).filter((entry) => JSON.parse(entry.content).type === 'approval_result');
      const audits = (await readJsonl<Record<string, unknown>>(engineLogFile(stateRoot), (value): value is Record<string, unknown> => !!value && typeof value === 'object'))
        .filter((event) => event['event'] === 'tool-approval');
      return { approval: approvalValue, ledger: await readToolRequest(stateRoot, APPROVAL_REQUEST), migrations: commit.mock.calls.length,
        receipts: receipts.length, audits: audits.length, approvalWrites: write.mock.calls.length };
    },
    resultFrame: () => JSON.stringify({ type: 'tool_result', requestId: APPROVAL_REQUEST, from: 'b', tool: APPROVAL_TOOL, status: 'ok', result: 'done', ts: APPROVAL_NOW }),
    cleanup: () => cleanupToolArtifacts(stateRoot, now, 0),
    advance: (ms) => { now += ms; },
    dispose: async () => {
      vi.restoreAllMocks();
      await Promise.all(clients.map((client) => client.close()));
      await rm(root, { recursive: true, force: true });
    },
  };
  return fixture;
}

export function approvalPayload(result: Awaited<ReturnType<typeof callToolWithWire>>): Record<string, unknown> {
  return payloadOf(result.result);
}

export async function requestMessage(fixture: ApprovalFixture): Promise<Awaited<ReturnType<typeof readMailbox>>[number]> {
  return (await readMailbox(fixture.stateRoot, 'default', 'b'))[0]!;
}

export async function writeCustomApproval(fixture: ApprovalFixture, file: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ requestId: APPROVAL_REQUEST, decision: 'approved', approvedBy: 'c', decidedAt: APPROVAL_NOW,
    expiresAt: APPROVAL_NOW + 1_000, tool: APPROVAL_TOOL }), 'utf8');
}

export async function ledgerFile(fixture: ApprovalFixture): Promise<string> {
  return readFile(toolRequestFile(fixture.stateRoot, APPROVAL_REQUEST), 'utf8');
}

export function commitSpy(): ReturnType<typeof vi.spyOn> {
  return vi.mocked(commitToolRequest);
}

export function receiptFailure(point: 'before' | 'after'): void {
  const originalAppend = mailbox.appendMailboxLocked;
  let fail = true;
  vi.spyOn(mailbox, 'appendMailboxLocked').mockImplementation(async (...args) => {
    if (fail && point === 'after') await originalAppend(...args);
    if (fail) { fail = false; throw new Error('receipt storage unavailable'); }
    return originalAppend(...args);
  });
}

export function recoverSpy(): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(toolgate, 'recoverLandedGateReceipt');
}

export { updateToolRequest };
