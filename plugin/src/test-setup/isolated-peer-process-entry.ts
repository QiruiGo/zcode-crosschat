import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { writePeerBaseRecord } from '../core/peerdir.js';
import { writeSession } from '../core/registry.js';
import { clearPeerSessionContext } from '../mcp/peer-drain.js';
import { resetPeerServicesForTests } from '../mcp/peer-services.js';
import { stopPeerEndpoint } from '../transport/pipe.js';
import type { ToolClientConnection } from './mcp-client.js';
import { FixtureFault, isFixtureFault } from './fixture-fault.js';
import type { IsolatedPeerInput, IsolatedPeerResult } from './isolated-peer-process.js';

async function main(): Promise<void> {
  // The bundled production entry uses argv[1] to detect direct execution. This
  // child is a fixture runner, so keep that entry from auto-starting its stdio main.
  process.argv[1] = 'isolated-peer-runner';
  const { callToolWithWire, connectToolClient, toolPayload } = await import('./mcp-client.js');
  let connection: ToolClientConnection | undefined;
  let result: IsolatedPeerResult;
  try {
    const input = JSON.parse(process.argv[2] ?? '{}') as IsolatedPeerInput;
    try {
      mkdirSync(input.peerRoot, { recursive: true });
      const now = Date.now();
      await writePeerBaseRecord(input.peerRoot, {
        sessionId: input.sessionId, cwd: input.workspace, pid: process.pid,
        startedAt: now, lastSeen: now, permissionMode: 'prompting', source: null,
      });
      await writeSession(input.stateRoot, { sessionId: input.sessionId, cwd: input.workspace, startedAt: now, lastSeen: now });
    } catch (error) {
      throw new FixtureFault('temp-root', 'Could not prepare the child process fixture root', error);
    }
    connection = await connectToolClient({
      stateRoot: input.stateRoot,
      workspace: input.workspace,
      env: { XC_MESSAGING_DIR: input.peerRoot, XC_WAKE_ENABLED: 'false', XC_MEM_WAKE_GATE: 'off' },
    }, { transportSessionId: input.sessionId });
    const exchange = await callToolWithWire(connection, 'xc_identify', { name: input.name, sessionId: input.sessionId });
    if (exchange.result.isError === true) {
      result = { ok: false, businessError: toolPayload(exchange.result) };
      process.exitCode = 3;
    } else {
      result = {
        ok: true,
        pid: process.pid,
        name: input.name,
        sessionId: input.sessionId,
        sessionKey: String(toolPayload(exchange.result)['sessionKey']),
        wireRequestId: exchange.request.id,
        wireResponseId: exchange.response.id,
        wireSha256: createHash('sha256').update(exchange.responseBytes).digest('hex'),
        wireMatched: true,
      };
    }
  } catch (error) {
    if (isFixtureFault(error)) {
      result = { ok: false, fixtureFault: error.kind, message: error.message };
      process.exitCode = 2;
    } else {
      result = { ok: false, message: error instanceof Error ? error.message : String(error) };
      process.exitCode = 4;
    }
  } finally {
    await connection?.close();
    clearPeerSessionContext();
    resetPeerServicesForTests();
    await stopPeerEndpoint();
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

void main();
