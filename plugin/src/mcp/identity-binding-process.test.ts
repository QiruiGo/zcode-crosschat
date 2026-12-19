/** v0.10.10-04 T9：跨进程换绑后，测试进程里的旧连接必须失效。 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { callTool, connectToolClient, toolPayload } from '../test-setup/mcp-client.js';
import { identityStore } from './identity.js';
import { newTeamState, readTeam, writeTeam } from '../core/teamstate.js';
import { bindName, writeSession } from '../core/registry.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const dirs: string[] = [];
let bundle = '';
function temp(prefix: string): string { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir; }
beforeAll(async () => {
  const out = join(temp('xc-v01010-process-bundle-'), 'server.mjs');
  await build({ entryPoints: [join(SRC, 'mcp', 'server.ts')], outfile: out, bundle: true, platform: 'node', target: 'node22', format: 'esm', logLevel: 'silent' });
  bundle = out;
}, 60_000);
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('v0.10.10-04 跨进程旧连接失效', () => {
  it('T9 子进程完成同名重绑后，父进程旧连接认领与读信均 identity_stale', async () => {
    const root = temp('xc-v01010-stale-process-');
    const stateRoot = join(root, '.crosschat');
    const peerRoot = join(root, 'peers');
    const home = join(root, 'home');
    for (const dir of [peerRoot, home, join(home, 'AppData', 'Roaming'), join(home, 'AppData', 'Local')]) mkdirSync(dir, { recursive: true });
    const saved: Array<[string, string | undefined]> = [];
    for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']) {
      saved.push([key, process.env[key]]);
      process.env[key] = key === 'APPDATA' ? join(home, 'AppData', 'Roaming') : key === 'LOCALAPPDATA' ? join(home, 'AppData', 'Local') : key === 'HOMEDRIVE' ? home.slice(0, 2) : key === 'HOMEPATH' ? home.slice(2) : home;
    }
    const now = Date.now();
    const team = newTeamState({ teamId: 'default', founderKey: 'ldr', now });
    team.members.push({ key: 'ldr', sessionId: 'sess_proc_lead', role: 'worker', joinedAt: now, lastSeen: now, identity: 'self' }, { key: 'm1', sessionId: 'sess_proc_old', role: 'worker', joinedAt: now, lastSeen: now, identity: 'self' });
    await writeTeam(stateRoot, team);
    for (const sid of ['sess_proc_lead', 'sess_proc_old', 'sess_proc_new']) await writeSession(stateRoot, { sessionId: sid, cwd: root, startedAt: now, lastSeen: now });
    await bindName(stateRoot, 'm1', { sessionId: 'sess_proc_old', role: 'worker', registeredAt: now });
    const deps = { stateRoot, workspace: root, env: { XC_MESSAGING_DIR: peerRoot, XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' } };
    const lead = await connectToolClient(deps, { transportSessionId: 'proc-parent-lead' });
    const old = await connectToolClient(deps, { transportSessionId: 'proc-parent-old' });
    identityStore.bind('proc-parent-lead', { sessionKey: 'xc:default:ldr', teamId: 'default', name: 'ldr', agentKey: 'ldr', sessionId: 'sess_proc_lead', role: 'worker', boundAt: now });
    identityStore.bind('proc-parent-old', { sessionKey: 'xc:default:m1', teamId: 'default', name: 'm1', agentKey: 'm1', sessionId: 'sess_proc_old', role: 'worker', boundAt: now });
    const env: NodeJS.ProcessEnv = { SystemRoot: process.env['SystemRoot'], PATH: process.env['PATH'], TEMP: tmpdir(), TMP: tmpdir(), HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'), HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2), XC_MESSAGING_DIR: peerRoot, ZCODE_PLUGIN_DATA: join(root, 'plugin-data'), ZCODE_HOME: join(root, 'zcode-home'), ZCODE_PLUGIN_ROOT: join(root, 'plugin-root'), XC_WATCHDOG_MS: '0', XC_WAKE_ENABLED: 'false' };
    for (const dir of [join(root, 'plugin-data'), join(root, 'zcode-home'), join(root, 'plugin-root')]) mkdirSync(dir, { recursive: true });
    const child: ChildProcess = spawn(process.execPath, [bundle], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = ''; let stderr = '';
    child.stdout!.setEncoding('utf8'); child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr!.on('data', (chunk: string) => { stderr += chunk; });
    let requestId = 0;
    async function rpc(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
      requestId += 1; const id = requestId;
      child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const line = stdout.split('\n').map((entry) => entry.trim()).find((entry) => entry.includes(`"id":${id}`));
        if (line !== undefined) return JSON.parse(line) as Record<string, unknown>;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`rpc timeout ${method}; stdout=${stdout}; stderr=${stderr}`);
    }
    try {
      await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'stale-process-test', version: '0.0.0' } });
      child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      const registered = await rpc('tools/call', { name: 'xc_identify', arguments: { name: 'm1', sessionId: 'sess_proc_new', takeover: true } });
      expect(JSON.stringify(registered), JSON.stringify(registered)).not.toContain('"isError":true');
      expect((await readTeam(stateRoot, 'default'))!.members.find((member) => member.key === 'm1')!.sessionId).toBe('sess_proc_new');
      const dispatch = await callTool(lead.client, 'xc_dispatch', { to: 'm1', title: '跨进程守卫', prompt: '不可被旧连接领取' });
      expect(dispatch.isError, JSON.stringify(toolPayload(dispatch))).toBeFalsy();
      const taskId = toolPayload(dispatch)['taskId'] as string;
      const claim = await callTool(old.client, 'xc_claim', { taskId });
      expect(claim.isError).toBe(true);
      expect(toolPayload(claim)).toMatchObject({ error: 'identity_stale', boundSessionId: 'sess_proc_old', currentSessionId: 'sess_proc_new' });
      const inbox = await callTool(old.client, 'xc_read', { scope: 'inbox' });
      expect(inbox.isError).toBe(true);
      expect(toolPayload(inbox)).toMatchObject({ error: 'identity_stale' });
      expect((await readTeam(stateRoot, 'default'))!.tasks.find((task) => task.id === taskId)).toMatchObject({ status: 'pending', assignee: null });
      expect(readFileSync(join(stateRoot, 'teams', 'default', 'inbox', 'm1.jsonl'), 'utf8')).not.toContain('"readAt"');
    } finally {
      child.stdin!.end();
      await new Promise((resolve) => { if (child.exitCode !== null) resolve(undefined); else child.once('exit', () => resolve(undefined)); });
      await lead.close(); await old.close();
      identityStore.unbind('proc-parent-lead'); identityStore.unbind('proc-parent-old');
      for (const [key, value] of saved.splice(0)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
  }, 60_000);
});
