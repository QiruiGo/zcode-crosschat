import type { ToolClientConnection } from '../test-setup/mcp-client.js';
import { resetPeerServicesForTests } from './peer-services.js';
import { stopPeerEndpoint } from '../transport/pipe.js';
import type { ToolDeps } from './core.js';

async function main(): Promise<void> {
  process.argv[1] = 'peer-envelope-fixture-runner';
  const { callToolWithWire, connectToolClient, toolPayload } = await import('../test-setup/mcp-client.js');
  const { writeSession } = await import('../core/registry.js');
  const { writePeerBaseRecord } = await import('../core/peerdir.js');
  const input = JSON.parse(process.argv[2] ?? '{}') as {
    workspace: string; stateRoot: string; peerRoot: string; sessionId: string; name: string;
    refPath: string; sha256: string; to?: string; msg?: string; withNormal?: boolean; wait?: boolean;
  };
  let connection: ToolClientConnection | undefined;
  try {
    const now = Date.now();
    await writeSession(input.stateRoot, { sessionId: input.sessionId, cwd: input.workspace, startedAt: now, lastSeen: now });
    await writePeerBaseRecord(input.peerRoot, {
      sessionId: input.sessionId, cwd: input.workspace, pid: process.pid,
      startedAt: now, lastSeen: now, permissionMode: 'prompting', source: null,
    });
    const deps: ToolDeps = {
      stateRoot: input.stateRoot, workspace: input.workspace,
      env: { XC_MESSAGING_DIR: input.peerRoot, XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off', XC_CROSSCHAT_INBOUND: 'accept' },
    };
    connection = await connectToolClient(deps, { transportSessionId: input.sessionId });
    const identified = await callToolWithWire(connection, 'xc_identify', { name: input.name, sessionId: input.sessionId });
    if (identified.result.isError === true) throw new Error(JSON.stringify(toolPayload(identified.result)));
    if (input.wait === true) {
      process.stdout.write(`${JSON.stringify({ ready: true })}\n`);
      await new Promise<void>((resolve) => process.stdin.once('data', () => resolve()));
      return;
    }
    const to = input.to ?? 'bob[peer]';
    const refs = [{ path: input.refPath, sha256: input.sha256, note: 'reference note' }];
    const sent = await callToolWithWire(connection, 'xc_relay', {
      to, msg: input.msg ?? 'FILE-HOLD-PAYLOAD', urgent: true, refs,
    });
    if (input.withNormal === true) await callToolWithWire(connection, 'xc_relay', { to, msg: 'FILE-HOLD-NORMAL' });
    const wireBytes = connection.requests.find((entry) => entry.message.id === sent.request.id)?.bytes;
    if (wireBytes === undefined) throw new Error('Sender wire bytes missing');
    const wireArgs = (JSON.parse(wireBytes) as { params: { arguments: Record<string, unknown> } }).params.arguments;
    const wireMatched = wireArgs.urgent === true && JSON.stringify(wireArgs.refs) === JSON.stringify(refs);
    process.stdout.write(`${JSON.stringify({
      payload: toolPayload(sent.result), wireMatched, wireBytes,
      wire: { urgent: wireArgs.urgent, refs: wireArgs.refs },
    })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`);
    process.exitCode = 2;
  } finally {
    await connection?.close();
    resetPeerServicesForTests();
    await stopPeerEndpoint();
  }
}

void main();
