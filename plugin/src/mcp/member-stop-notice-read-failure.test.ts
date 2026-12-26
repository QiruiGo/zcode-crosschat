import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callToolWithWire, connectToolClient, toolPayload, type ToolClientConnection } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { bindName, writeSession } from '../core/registry.js';
import { readMailbox } from '../core/mailbox.js';
import { inboxFile } from '../core/paths.js';
import type { Task, TeamMember } from '../core/types.js';
import type { ToolDeps } from './core.js';

const faults = vi.hoisted(() => ({ appendCalls: 0, failAppendAt: 0, wakeCalls: 0 }));
vi.mock('../core/mailbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/mailbox.js')>();
  return {
    ...actual,
    appendMailboxLocked: async (...args: Parameters<typeof actual.appendMailboxLocked>) => {
      faults.appendCalls += 1;
      if (faults.failAppendAt === faults.appendCalls) throw new Error('injected notice append failure');
      return actual.appendMailboxLocked(...args);
    },
  };
});
vi.mock('../engine/wake.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine/wake.js')>();
  return {
    ...actual,
    attemptWake: async () => {
      faults.wakeCalls += 1;
      return { delivered: 'mailbox' as const };
    },
  };
});

let root: string;
let stateRoot: string;
let deps: ToolDeps;
let lead: ToolClientConnection;
const connections: ToolClientConnection[] = [];
const SID_LEAD = 'sid-stop-read-lead';
const SID_MEMBER = 'sid-stop-read-member';

function row(key: string, sessionId: string): TeamMember {
  return { key, sessionId, role: key === 'lead' ? 'peer' : 'worker', identity: 'self', joinedAt: 1, lastSeen: 1, state: 'ready' };
}
function openTask(): Task {
  return {
    id: 'open', title: 'open', prompt: 'p', dependsOn: [], status: 'in_progress', assignee: 'b',
    attempt: 1, attemptId: 'open-attempt', createdBy: 'lead', createdAt: 1, updatedAt: 1,
    lastProgressTs: 1, result: null, error: null, evidence: [], history: [],
  };
}
async function stop() {
  return callToolWithWire(lead, 'xc_team', { action: 'member-stop', name: 'b', archive: false });
}

beforeEach(async () => {
  faults.appendCalls = 0;
  faults.failAppendAt = 0;
  faults.wakeCalls = 0;
  root = await mkdtemp(join(tmpdir(), 'xc-stop-read-failure-'));
  stateRoot = join(root, '.crosschat');
  deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off', XC_MEM_SAMPLE_MIN_MS: '0' } };
  const team = newTeamState({ teamId: 'default', founderKey: 'lead', now: 1 });
  team.members.push(row('lead', SID_LEAD), row('b', SID_MEMBER));
  team.leadKey = 'lead';
  team.tasks = [openTask()];
  for (const member of team.members) {
    await writeSession(stateRoot, { sessionId: member.sessionId, cwd: root, startedAt: 1, lastSeen: 1 });
    await bindName(stateRoot, member.key, { sessionId: member.sessionId, role: member.role, registeredAt: 1 });
  }
  await writeTeam(stateRoot, team);
  const connectionKey = 'stop-read-failure-lead';
  lead = await connectToolClient(deps, { transportSessionId: connectionKey });
  connections.push(lead);
  identityStore.bind(connectionKey, {
    sessionKey: 'xc:default:lead', teamId: 'default', name: 'lead', agentKey: 'lead',
    sessionId: SID_LEAD, role: 'peer', boundAt: 1,
  });
});
afterEach(async () => {
  for (const connection of connections.splice(0)) await connection.close();
  identityStore.unbind('__stdio__');
  await rm(root, { recursive: true, force: true });
});

describe('member stop notice read failures', () => {
  it('repair read failure reports unknown delivery without claiming a delivered receipt is missing', async () => {
    faults.failAppendAt = 2;
    const failed = await stop();
    expect(failed.result.isError).toBe(true);
    expect(toolPayload(failed.result)).toMatchObject({ error: 'notice_delivery_failed', committed: true, action: 'member-stop' });
    const fact = (await readTeam(stateRoot, 'default'))!.stopNotices![0]!;
    const leadInbox = inboxFile(stateRoot, 'default', 'lead');
    const deliveredBytes = await readFile(leadInbox, 'utf8');
    await writeFile(leadInbox, `${deliveredBytes}{broken\n`, 'utf8');

    const unknown = await stop();
    expect(unknown.result.isError).toBe(true);
    const payload = toolPayload(unknown.result);
    expect(payload).toMatchObject({
      error: 'notice_delivery_failed', committed: true, action: 'member-stop', deliveryUnknown: true,
      stopId: fact.stopId, targetKey: 'b', targetSessionId: SID_MEMBER, leadKey: 'lead',
    });
    expect(payload['delivered']).toBeUndefined();
    expect(payload['missing']).toBeUndefined();
    expect(payload['message']).toContain('成员 "b" 已停员，但收件箱读不出来，无法确认通知是否已在；修好邮箱后再执行 member-stop 补发。');
    expect(payload['message']).toContain('邮箱有 1 行读不出来');
    expect(await readMailbox(stateRoot, 'default', 'lead')).toHaveLength(1);
    expect(await readMailbox(stateRoot, 'default', 'b')).toEqual([]);
    expect(faults.wakeCalls).toBe(0);

    await writeFile(leadInbox, deliveredBytes, 'utf8');
    const repaired = await stop();
    expect(repaired.result.isError).toBeFalsy();
    expect(toolPayload(repaired.result)).toMatchObject({ noticeDelivery: 'repaired', shutdownMessageId: fact.shutdownMessageId });
    expect((await readMailbox(stateRoot, 'default', 'lead')).map((message) => message.id)).toEqual([fact.revokedReceiptMessageIds[0]]);
    expect((await readMailbox(stateRoot, 'default', 'b')).map((message) => message.id)).toEqual([fact.shutdownMessageId]);
    expect(faults.wakeCalls).toBe(1);
  });

  it('immediate append failure keeps recipient ids and includes recovery guidance', async () => {
    faults.failAppendAt = 1;
    const failed = await stop();
    expect(failed.result.isError).toBe(true);
    const payload = toolPayload(failed.result);
    const fact = (await readTeam(stateRoot, 'default'))!.stopNotices![0]!;
    expect(payload).toMatchObject({
      error: 'notice_delivery_failed', committed: true, action: 'member-stop',
      delivered: { lead: [], b: [] },
      missing: { lead: [fact.revokedReceiptMessageIds[0]], b: [fact.shutdownMessageId] },
    });
    expect(payload['deliveryUnknown']).toBeUndefined();
    expect(payload['message']).toBe('成员 "b" 已停员，通知未全部送达；再次执行 member-stop 可按预分配消息号补发。injected notice append failure');
    const repaired = await stop();
    expect(repaired.result.isError).toBeFalsy();
    expect(toolPayload(repaired.result)['noticeDelivery']).toBe('repaired');
    expect(faults.wakeCalls).toBe(1);
  });
});
