import { PassThrough, Writable } from 'node:stream';
import { deepStrictEqual } from 'node:assert';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage, JSONRPCRequest, JSONRPCResponse } from '@modelcontextprotocol/sdk/types.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { FixtureFault, isFixtureFault } from './fixture-fault.js';
export { FixtureFault, createTemporaryFixtureRoot, expectFixtureFault, isFixtureFault, withFixtureTimeout } from './fixture-fault.js';
export type { FixtureFaultKind } from './fixture-fault.js';
import { composeCore, type PrimaryRegistry, type ToolDeps } from '../mcp/core.js';
import { registerDoctorTool } from '../mcp/doctor-tool.js';
import { identityStore } from '../mcp/identity.js';
import { decorateToolCallsWithPendingInterruptNotice, DOCTOR_ACTION_SHAPE } from '../mcp/server.js';
import { registerIdentifyTools } from '../mcp/tools-identify.js';
import { registerTaskTools } from '../mcp/tools-tasks.js';
import { registerReadTools } from '../mcp/tools-read.js';
import { registerRelay } from '../mcp/tools-relay.js';
import { registerOverviewTools } from '../mcp/tools-overview.js';
import { registerTeamTools } from '../mcp/tools-team.js';
import { registerReviewTools } from '../mcp/tools-review.js';
import { GuardedStdioTransport } from '../transport/mcpstdio.js';
import { payloadOf, type ToolResult } from '../mcp/protocol.js';

export interface WireRequest {
  bytes: string;
  message: JSONRPCRequest;
}

export interface WireResponse {
  bytes: string;
  message: JSONRPCResponse & { id: string | number; result: Record<string, unknown> };
}

export interface ToolWireExchange {
  request: WireRequest['message'];
  response: WireResponse['message'];
  responseBytes: string;
  result: ToolResult;
}

export interface ToolClientConnection {
  client: Client;
  readonly closed: boolean;
  readonly serverStdin: PassThrough;
  readonly serverStdout: Writable;
  readonly requests: WireRequest[];
  readonly responses: WireResponse[];
  close(): Promise<void>;
}

export interface ConnectToolClientOptions {
  /** Match production pending-interrupt decoration by default; false opts out. */
  decoratePendingNotices?: boolean;
  /** The connection identity forwarded as SDK extra.sessionId; omitted keeps the stdio fallback key. */
  transportSessionId?: string;
  /** Test-local tools/probes only; peer-specific payloads stay in their owning test. */
  register?: (server: McpServer, deps: ToolDeps) => void;
  /** Optional fake stdout sink for callers that inspect writes in addition to the shared byte ledger. */
  onServerBytes?: (bytes: Buffer) => void;
}

/** The client leg uses the SDK's newline parser and feeds it the exact server stdout bytes. */
class ByteLinkedClientTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private readonly readBuffer = new ReadBuffer({ maxBufferSize: 32 * 1024 * 1024 });

  constructor(
    private readonly serverStdin: PassThrough,
    private readonly clientStdout: PassThrough,
    private readonly requests: WireRequest[],
  ) {}

  async start(): Promise<void> {
    this.clientStdout.on('data', (chunk: Buffer) => {
      try {
        this.readBuffer.append(chunk);
        for (;;) {
          const message = this.readBuffer.readMessage() as JSONRPCMessage | null;
          if (message === null) break;
          this.onmessage?.(message);
        }
      } catch (error) {
        this.onerror?.(error instanceof Error ? error : new Error(String(error)));
      }
    });
    this.clientStdout.on('error', (error) => this.onerror?.(error));
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const bytes = serializeMessage(message);
    if ('id' in message && 'method' in message) {
      this.requests.push({ bytes, message: message as WireRequest['message'] });
    }
    this.serverStdin.write(bytes);
  }

  async close(): Promise<void> {
    this.readBuffer.clear();
    this.clientStdout.destroy();
    this.serverStdin.destroy();
    this.onclose?.();
  }
}

/**
 * Real McpServer + GuardedStdioTransport + SDK Client, without a child process.
 * Registration order matches the production MCP entry. Server stdout is recorded
 * as newline-delimited bytes and those same bytes are parsed by the client leg;
 * no second serialization of the result is delivered to the client.
 */
export async function connectToolClient(
  deps: ToolDeps,
  options: ConnectToolClientOptions = {},
): Promise<ToolClientConnection> {
  let server: McpServer;
  try {
    server = new McpServer({ name: 'xc-real-chain-test', version: '0.10.12' });
    if (options.decoratePendingNotices !== false) decorateToolCallsWithPendingInterruptNotice(server, deps);
    const registry: PrimaryRegistry = new Map();
    const core = composeCore(deps);
    registerIdentifyTools(server, deps, core, registry);
    registerTaskTools(server, deps, core, registry);
    registerReadTools(server, deps, core, registry);
    registerRelay(server, deps, core, registry);
    registerOverviewTools(server, deps, core, registry);
    registerTeamTools(server, deps, core, registry);
    registerReviewTools(server, deps, core, registry);
    registerDoctorTool(server, {
      version: '0.10.12',
      env: deps.env,
      cwd: deps.workspace,
      stateRoot: deps.stateRoot,
      actionShape: DOCTOR_ACTION_SHAPE,
    });
    registry.set('xc_doctor', {
      description: 'Fixture dispatch entry; tools/call is served by the registered callback.',
      shape: DOCTOR_ACTION_SHAPE,
      handler: async () => { throw new Error('Fixture dispatch entry must use the registered tools/call callback'); },
    });
    options.register?.(server, deps);
  } catch (error) {
    throw new FixtureFault('registration', 'Could not assemble the fixture MCP registration surface', error);
  }

  const requests: WireRequest[] = [];
  const responses: WireResponse[] = [];
  const serverStdin = new PassThrough();
  const clientStdout = new PassThrough();
  let pending = Buffer.alloc(0);
  const serverStdout = new Writable({
    write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
      options.onServerBytes?.(chunk);
      pending = Buffer.concat([pending, chunk]);
      clientStdout.write(chunk);
      for (;;) {
        const newline = pending.indexOf(0x0a);
        if (newline < 0) break;
        const line = pending.subarray(0, newline + 1);
        pending = pending.subarray(newline + 1);
        const bytes = line.toString('utf8');
        responses.push({ bytes, message: JSON.parse(bytes) as WireResponse['message'] });
      }
      callback();
    },
  });
  const serverTransport = new GuardedStdioTransport(serverStdin, serverStdout);
  if (options.transportSessionId !== undefined) {
    (serverTransport as unknown as { sessionId?: string }).sessionId = options.transportSessionId;
  }
  const clientTransport = new ByteLinkedClientTransport(serverStdin, clientStdout, requests);
  const client = new Client({ name: 'xc-real-chain-test-client', version: '0.10.12' });
  let closePromise: Promise<void> | undefined;
  let closed = false;
  const connection: ToolClientConnection = {
    client,
    get closed() { return closed; },
    serverStdin,
    serverStdout,
    requests,
    responses,
    close(): Promise<void> {
      closePromise ??= (async () => {
        try {
          await client.close();
        } finally {
          try {
            await server.close();
          } finally {
            serverStdin.destroy();
            serverStdout.destroy();
            clientStdout.destroy();
            identityStore.unbind(options.transportSessionId ?? '__stdio__');
            closed = true;
          }
        }
      })();
      return closePromise;
    },
  };
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return connection;
  } catch (error) {
    await connection.close();
    throw error;
  }
}

export async function callTool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return await client.callTool({ name, arguments: args }) as ToolResult;
}

export type ToolWireConnection = Pick<ToolClientConnection, 'client' | 'requests' | 'responses'>;

/**
 * Calls through the SDK client and joins the result to the real response bytes by
 * JSON-RPC request ID. A missing/mismatched ledger entry is a fixture failure, not
 * a business-test failure. Concurrent calls are safe: each observes only requests
 * sent after its own call started.
 */
export async function callToolWithWire(
  connection: ToolWireConnection,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolWireExchange> {
  const requestStart = connection.requests.length;
  let result: ToolResult;
  try {
    result = await callTool(connection.client, name, args);
    if (result.isError === true && JSON.stringify(result).includes(`Tool ${name} not found`)) {
      throw new FixtureFault('missing-tool', `Tool ${name} not found`);
    }
  } catch (error) {
    const code = (error as { code?: number } | undefined)?.code;
    const message = error instanceof Error ? error.message : String(error);
    if (code === ErrorCode.InvalidParams && new RegExp(`^Tool ${name} not found`).test(message)) {
      throw new FixtureFault('missing-tool', message, error);
    }
    throw error;
  }
  try {
    const request = connection.requests.slice(requestStart).find((entry) => (
      entry.message.method === 'tools/call'
      && (entry.message.params as { name?: string } | undefined)?.name === name
    ))?.message;
    if (request === undefined) throw new FixtureFault('wire', `No wire request recorded for ${name}`);
    const response = connection.responses.find((entry) => entry.message.id === request.id);
    if (response === undefined) throw new FixtureFault('wire', `No wire response recorded for request ${String(request.id)} (${name})`);
    deepStrictEqual(JSON.parse(response.bytes), response.message, `Serialized response differs for request ${String(request.id)}`);
    deepStrictEqual(response.message.result, result, `SDK result differs from wire response for request ${String(request.id)}`);
    return { request, response: response.message, responseBytes: response.bytes, result };
  } catch (error) {
    if (isFixtureFault(error)) throw error;
    throw new FixtureFault('wire', `Wire/SDK correlation failed for ${name}`, error);
  }
}

export function toolPayload(result: ToolResult): Record<string, unknown> {
  return payloadOf(result) as Record<string, unknown>;
}
