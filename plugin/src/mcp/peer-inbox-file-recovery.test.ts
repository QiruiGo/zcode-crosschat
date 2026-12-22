import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, expect, it } from 'vitest';
import { createTeamRelayCore, xcRelay } from './tools-relay.js';
import { payloadOf } from './protocol.js';
import { identityStore } from './identity.js';
import { setPeerSessionContext, clearPeerSessionContext, appendPeerEnvelopes } from './peer-drain.js';
import { handleRead } from './tools-read.js';
import { resetPeerServicesForTests, getPeerServices, recoverPeerInbox } from './peer-services.js';
import { newTeamState, writeTeam } from '../core/teamstate.js';
import { writePeerKeyFile, writePeerRecord } from '../core/peerregistry.js';
import { appendPeerInbox, appendPeerQueue, drainPeerQueue, readPeerQueue } from '../core/peermsg.js';
import { localPidDomain, peerAuditLogFile, peerInboxFile, peerRecordFile, writePeerBaseRecord } from '../core/peerdir.js';
import { stopPeerEndpoint } from '../transport/pipe.js';

const dirs: string[] = [];
const children: ReturnType<typeof spawn>[] = [];
afterEach(async () => {
  clearPeerSessionContext(); resetPeerServicesForTests();
  for (const child of children.splice(0)) child.kill();
  await stopPeerEndpoint();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const item = (msgId: string, text = msgId) => ({
  msgId, from: 'a', fromSessionId: 'a-session', hopChain: ['a'], text, ts: 1, via: 'file' as const,
});

async function readPeer(deps: Parameters<typeof handleRead>[0], args: Parameters<typeof handleRead>[1]) {
  const response = await handleRead(deps, args, 'unused');
  return payloadOf(response) as { count: number; envelopes: unknown[] };
}

async function fixture(permissionMode: 'prompting' | 'bypass' = 'prompting') {
  const stateRoot = mkdtempSync(join(tmpdir(), 'peer-inbox-state-'));
  const peerRoot = mkdtempSync(join(tmpdir(), 'peer-inbox-peers-'));
  const workspace = mkdtempSync(join(tmpdir(), 'peer-inbox-ws-'));
  dirs.push(stateRoot, peerRoot, workspace);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  children.push(child);
  const targetSid = 'b-session';
  const socketPath = `\\\\.\\pipe\\peer-inbox-${child.pid}`;
  const now = Date.now();
  const team = newTeamState({ teamId: 'default', founderKey: 'a', now });
  team.members.push(
    { key: 'a', sessionId: 'a-session', role: 'peer', joinedAt: now, lastSeen: now },
    { key: 'b', sessionId: targetSid, role: 'worker', joinedAt: now, lastSeen: now },
  );
  await writeTeam(stateRoot, team);
  identityStore.bind('a-conn', { sessionKey: 'xc:default:a', teamId: 'default', name: 'a', agentKey: 'a', sessionId: 'a-session', role: 'peer', boundAt: now });
  const record = (sessionId: string, name: string) => ({ pid: child.pid!, sessionId, messagingSocketPath: socketPath, pidDomain: localPidDomain(), peerProtocol: 1, peerFeatures: [], kind: 'interactive' as const, name, formerNames: [], startedAt: now, lastSeen: now });
  await writePeerRecord(peerRoot, { ...record('a-session', 'a'), pid: process.pid });
  const deps = { stateRoot, workspace, env: { XC_MESSAGING_DIR: peerRoot } as NodeJS.ProcessEnv };
  await writePeerRecord(peerRoot, record(targetSid, 'b'));
  await writePeerKeyFile(peerRoot, child.pid!, socketPath, { peerToken: 'a'.repeat(32), pidDomain: localPidDomain() });
  setPeerSessionContext({ sessionId: 'a-session', name: 'a', pid: process.pid, root: peerRoot });
  await writePeerBaseRecord(peerRoot, { sessionId: targetSid, cwd: workspace, pid: process.pid, startedAt: now, lastSeen: now, permissionMode, source: null });
  const registerRecipient = async () => {
    resetPeerServicesForTests();
    rmSync(peerRecordFile(peerRoot, child.pid!), { force: true });
    await getPeerServices(deps).register({ name: 'b', sessionId: targetSid });
    await writePeerRecord(peerRoot, record(targetSid, 'b'));
    setPeerSessionContext({ sessionId: targetSid, name: 'b', pid: process.pid, root: peerRoot });
  };
  return { deps, peerRoot, targetSid, registerRecipient };
}

it('recovers degraded delivery through the real peer read entry exactly once', async () => {
  const { deps, peerRoot, targetSid, registerRecipient } = await fixture();
  const sent = await xcRelay(deps, createTeamRelayCore(deps), { to: 'b[peer]', msg: 'FILE-ONLY' }, 'a-conn', false);
  expect(payloadOf(sent)).toMatchObject({ via: 'file', receipt: 'pending' });
  expect(JSON.stringify(sent)).toContain('已落接收方传输收件箱、本次未唤醒');
  expect(JSON.stringify(sent)).not.toContain('已送达');
  expect(readFileSync(peerInboxFile(peerRoot, targetSid), 'utf8')).toContain('FILE-ONLY');

  await registerRecipient();
  const first = await readPeer(deps, { scope: 'peer' });
  expect(first.count).toBe(1);
  expect(JSON.stringify(first.envelopes)).toContain('FILE-ONLY');
  expect(existsSync(peerInboxFile(peerRoot, targetSid))).toBe(false);
  const second = await readPeer(deps, { scope: 'peer' });
  expect(second.count).toBe(0);
}, 20000);

it('deduplicates inbox items already in the queue and recovers complete lines after a half line', async () => {
  const { deps, peerRoot, targetSid, registerRecipient } = await fixture();
  await appendPeerQueue(peerRoot, targetSid, item('same-id'));
  const inbox = peerInboxFile(peerRoot, targetSid);
  mkdirSync(dirname(inbox), { recursive: true });
  writeFileSync(inbox, '{"msgId":"half"\n', { flag: 'a' });
  await appendPeerInbox(peerRoot, targetSid, item('same-id'));
  await appendPeerInbox(peerRoot, targetSid, item('after-half'));
  appendFileSync(inbox, '{"msgId":"trailing-half"');
  await registerRecipient();
  const read = async () => readPeer(deps, { scope: 'peer', limit: 10 });
  const first = await read();
  expect(first.count).toBe(2);
  expect(JSON.stringify(first.envelopes)).toContain('same-id');
  expect(JSON.stringify(first.envelopes)).toContain('after-half');
  const second = await read();
  expect(second.count).toBe(0);
  expect(existsSync(inbox)).toBe(false);
  const events = readFileSync(peerAuditLogFile(peerRoot), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).event as Record<string, unknown>);
  expect(events.some((event) => event.event === 'peer-dropped' && event.reason === 'duplicate')).toBe(false);
  expect(events.filter((event) => event.event === 'peer-inbox-malformed')).toHaveLength(1);
  await recoverPeerInbox(deps, peerRoot, targetSid);
  const after = readFileSync(peerAuditLogFile(peerRoot), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).event as Record<string, unknown>);
  expect(after.filter((event) => event.event === 'peer-inbox-malformed')).toHaveLength(1);
  expect(existsSync(`${inbox}.processed.jsonl`)).toBe(false);
});

it('reports pending from the peer service sender when its pipe is stale', async () => {
  const { deps, peerRoot, targetSid } = await fixture();
  const services = getPeerServices(deps);
  await services.register({ name: 'a', sessionId: 'a-session' });
  const sent = await services.send({ to: 'b', message: 'SERVICE-FILE' });
  expect(sent).toMatchObject({ via: 'file', receipt: 'pending' });
  expect(readFileSync(peerInboxFile(peerRoot, targetSid), 'utf8')).toContain('SERVICE-FILE');
});

it('serializes concurrent recovery instances so one inbox id enters the queue once', async () => {
  const { deps, peerRoot, targetSid } = await fixture();
  await appendPeerInbox(peerRoot, targetSid, item('same-id'));
  await Promise.all([
    recoverPeerInbox(deps, peerRoot, targetSid),
    recoverPeerInbox(deps, peerRoot, targetSid),
  ]);
  expect((await readPeerQueue(peerRoot, targetSid)).map((queued) => queued.msgId)).toEqual(['same-id']);
  expect(existsSync(peerInboxFile(peerRoot, targetSid))).toBe(false);
});

it('does not revive an inbox id after its queued copy was consumed', async () => {
  const { deps, peerRoot, targetSid } = await fixture();
  await appendPeerQueue(peerRoot, targetSid, item('same-id'));
  await appendPeerInbox(peerRoot, targetSid, item('same-id'));
  await drainPeerQueue(peerRoot, targetSid);
  await recoverPeerInbox(deps, peerRoot, targetSid);
  expect(await readPeerQueue(peerRoot, targetSid)).toEqual([]);
  expect(existsSync(peerInboxFile(peerRoot, targetSid))).toBe(false);
});

it('audits two same-id refuse inbox lines only once', async () => {
  const { deps, peerRoot, targetSid, registerRecipient } = await fixture();
  deps.env.XC_PEER_RECEIVE = 'off';
  await appendPeerInbox(peerRoot, targetSid, item('refuse-duplicate'));
  await appendPeerInbox(peerRoot, targetSid, item('refuse-duplicate'));
  await registerRecipient();
  await recoverPeerInbox(deps, peerRoot, targetSid);
  const events = readFileSync(peerAuditLogFile(peerRoot), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).event as Record<string, unknown>);
  expect(events.filter((event) => event.event === 'peer-refused' && event.msgId === 'refuse-duplicate')).toHaveLength(1);
  expect(existsSync(peerInboxFile(peerRoot, targetSid))).toBe(false);
});

it('keeps rate-limited file items for the next recovery without repeated drop audits', async () => {
  const { deps, peerRoot, targetSid } = await fixture();
  for (let i = 0; i < 31; i++) await appendPeerInbox(peerRoot, targetSid, item(`bulk-${i}`));
  await recoverPeerInbox(deps, peerRoot, targetSid);
  expect(await readPeerQueue(peerRoot, targetSid)).toHaveLength(30);
  expect(existsSync(peerInboxFile(peerRoot, targetSid))).toBe(true);
  await recoverPeerInbox(deps, peerRoot, targetSid);
  const events = readFileSync(peerAuditLogFile(peerRoot), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).event as Record<string, unknown>);
  expect(events.filter((event) => event.event === 'peer-dropped' && event.reason === 'rate-limited')).toHaveLength(0);
  expect(await readPeerQueue(peerRoot, targetSid)).toHaveLength(30);
}, 20000);

it('applies the thirty-item recovery budget per sender', async () => {
  const { deps, peerRoot, targetSid } = await fixture();
  for (let i = 0; i < 31; i++) {
    const alternating = { ...item(`alternating-${i}`), from: i % 2 === 0 ? 'a' : 'b', fromSessionId: i % 2 === 0 ? 'a-session' : 'b-session', hopChain: [i % 2 === 0 ? 'a' : 'b'] };
    await appendPeerInbox(peerRoot, targetSid, alternating);
  }
  await recoverPeerInbox(deps, peerRoot, targetSid);
  expect(await readPeerQueue(peerRoot, targetSid)).toHaveLength(31);
  expect(existsSync(peerInboxFile(peerRoot, targetSid))).toBe(false);
}, 20000);

it('recovers transport inbox items on the tool-gap injection face', async () => {
  const { deps, peerRoot, targetSid, registerRecipient } = await fixture();
  await appendPeerInbox(peerRoot, targetSid, item('tool-gap-id', 'TOOL-GAP'));
  await registerRecipient();
  const result = { content: [{ type: 'text' as const, text: 'original' }] };
  const delivered = await appendPeerEnvelopes(result, deps);
  expect(delivered.content).toHaveLength(2);
  expect(delivered.content[1]).toMatchObject({ type: 'text', text: expect.stringContaining('TOOL-GAP') });
  expect((await appendPeerEnvelopes(result, deps)).content).toHaveLength(1);
  expect(existsSync(peerInboxFile(peerRoot, targetSid))).toBe(false);
});

it.each(['refuse', 'hold'] as const)('applies the existing %s inbound policy during recovery', async (policy) => {
  const { deps, peerRoot, targetSid, registerRecipient } = await fixture(policy === 'hold' ? 'bypass' : 'prompting');
  if (policy === 'refuse') deps.env.XC_PEER_RECEIVE = 'off';
  await appendPeerInbox(peerRoot, targetSid, item(`${policy}-id`));
  await registerRecipient();
  const received = await readPeer(deps, { scope: 'peer' });
  expect(received.count).toBe(0);
  expect(await readPeerQueue(peerRoot, targetSid)).toEqual([]);
  const events = readFileSync(peerAuditLogFile(peerRoot), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).event as Record<string, unknown>);
  expect(events.some((event) => event.event === (policy === 'refuse' ? 'peer-refused' : 'peer-hold') && event.msgId === `${policy}-id`)).toBe(true);
  expect(existsSync(peerInboxFile(peerRoot, targetSid))).toBe(false);
  await recoverPeerInbox(deps, peerRoot, targetSid);
  await recoverPeerInbox(deps, peerRoot, targetSid);
  const after = readFileSync(peerAuditLogFile(peerRoot), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).event as Record<string, unknown>);
  expect(after.filter((event) => event.event === (policy === 'refuse' ? 'peer-refused' : 'peer-hold') && event.msgId === `${policy}-id`)).toHaveLength(1);
  if (policy === 'hold') {
    const services = getPeerServices(deps);
    await services.review({ action: 'discard', ids: [`${policy}-id`] });
    await recoverPeerInbox(deps, peerRoot, targetSid);
    expect((await services.review({ action: 'list' })).held).toEqual([]);
  }
});
