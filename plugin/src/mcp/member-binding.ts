/** v0.10.10-04：队内写入/消费入口共用的当前持有者守卫。 */
import { logEngineEvent } from "../core/log.js";
import { memberBindingVerdict } from "../core/teamstate.js";
import type { TeamState } from "../core/types.js";
import { ToolError } from "./protocol.js";
export interface MemberBindingIdentity { teamId: string; agentKey: string; sessionId: string }

const audited = new Set<string>();

function staleError(team: TeamState, me: MemberBindingIdentity, tool: string): ToolError {
  const currentSessionId = team.members.find((member) => member.key === me.agentKey)?.sessionId ?? "";
  return new ToolError({
    error: "identity_stale",
    agentKey: me.agentKey,
    boundSessionId: me.sessionId,
    currentSessionId,
    tool,
    message: `member "${me.agentKey}" now belongs to another session; this connection is stale — call xc_identify again to register`,
  });
}

/** 写入与消费：调用方已持团队锁，且 team 是锁内刚读到的对象。 */
export async function requireCurrentMember(
  stateRoot: string,
  team: TeamState,
  me: MemberBindingIdentity,
  connectionKey: string,
  tool: string,
): Promise<void> {
  const verdict = memberBindingVerdict(team, me.agentKey, me.sessionId);
  if (verdict === "not_a_member") {
    throw new ToolError({ error: verdict, agentKey: me.agentKey, message: `"${me.agentKey}" is not a member of team "${team.teamId}"; register first (xc_identify)` });
  }
  if (verdict === "member_removed") {
    throw new ToolError({
      error: verdict,
      agentKey: me.agentKey,
      teamId: me.teamId,
      message: `member "${me.agentKey}" was removed from team "${me.teamId}" (xc_team member-stop); `
        + "ask the lead to re-add the member (xc_team member-add idempotent reprovision)",
    });
  }
  if (verdict === "identity_stale") {
    const error = staleError(team, me, tool);
    const currentSessionId = error.payload["currentSessionId"];
    const key = JSON.stringify([stateRoot, connectionKey, me.teamId, me.agentKey, me.sessionId, currentSessionId]);
    if (!audited.has(key)) {
      audited.add(key);
      await logEngineEvent(stateRoot, {
        event: "identity-stale-refused",
        teamId: me.teamId,
        agentKey: me.agentKey,
        boundSessionId: me.sessionId,
        currentSessionId,
        tool,
      }).catch(() => undefined);
    }
    throw error;
  }
}

/** 纯读取：只拒绝会话号失配，不新增不在册/停员拒绝。 */
export function requireCurrentMemberRead(team: TeamState | undefined, me: MemberBindingIdentity, tool: string): void {
  if (team !== undefined && memberBindingVerdict(team, me.agentKey, me.sessionId) === "identity_stale") {
    throw staleError(team, me, tool);
  }
}
