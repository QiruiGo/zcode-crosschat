import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { composeCore, type PrimaryRegistry, type ToolDeps } from '../mcp/core.js';
import { decorateToolCallsWithPendingInterruptNotice } from '../mcp/server.js';
import { registerIdentifyTools } from '../mcp/tools-identify.js';
import { registerTaskTools } from '../mcp/tools-tasks.js';
import { registerReadTools } from '../mcp/tools-read.js';
import { registerRelay } from '../mcp/tools-relay.js';
import { registerOverviewTools } from '../mcp/tools-overview.js';
import { registerTeamTools } from '../mcp/tools-team.js';
import { registerReviewTools } from '../mcp/tools-review.js';
import { payloadOf, type ToolResult } from '../mcp/protocol.js';

/** 真实 McpServer 注册面 + InMemoryTransport；工具调用不直调 handler。 */
export async function connectToolClient(
  deps: ToolDeps,
  options: { decoratePendingNotices?: boolean; transportSessionId?: string } = {},
): Promise<{ client: Client; close(): Promise<void> }> {
  const server = new McpServer({ name: 'xc-v0107-test', version: '0.10.7' });
  if (options.decoratePendingNotices === true) decorateToolCallsWithPendingInterruptNotice(server, deps);
  const registry: PrimaryRegistry = new Map();
  const core = composeCore(deps);
  registerIdentifyTools(server, deps, core, registry);
  registerTaskTools(server, deps, core, registry);
  registerReadTools(server, deps, core, registry);
  registerRelay(server, deps, core, registry);
  registerOverviewTools(server, deps, core, registry);
  registerTeamTools(server, deps, core, registry);
  registerReviewTools(server, deps, core, registry);
  const client = new Client({ name: 'xc-v0107-test-client', version: '0.10.7' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  if (options.transportSessionId !== undefined) serverTransport.sessionId = options.transportSessionId;
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    async close(): Promise<void> {
      await client.close();
      await serverTransport.close();
    },
  };
}

export async function callTool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return await client.callTool({ name, arguments: args }) as ToolResult;
}

export function toolPayload(result: ToolResult): Record<string, unknown> {
  return payloadOf(result) as Record<string, unknown>;
}
