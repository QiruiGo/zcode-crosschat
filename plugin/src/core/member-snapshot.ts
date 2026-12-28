import { readTeamObservation } from './teamstate.js';
import { memberState, type TeamMember } from './types.js';

/** Immutable supply identity captured before a wake ticket is signed. */
export interface MemberSnapshot {
  teamId: string;
  key: string;
  sessionId: string;
  joinedAt: number;
  provisionedAt?: number;
  provisionAttemptId?: string;
  identity: NonNullable<TeamMember['identity']> | 'self';
}

export function memberSnapshotOf(teamId: string, member: TeamMember): MemberSnapshot {
  return {
    teamId,
    key: member.key,
    sessionId: member.sessionId,
    joinedAt: member.joinedAt,
    provisionedAt: member.provisionedAt,
    provisionAttemptId: member.provisionAttemptId,
    identity: member.identity ?? 'self',
  };
}

/** Same roster row and same provisioning generation, not merely the same SID. */
export function sameMemberSupply(teamId: string, member: TeamMember, snapshot: MemberSnapshot): boolean {
  return member.key === snapshot.key && member.sessionId === snapshot.sessionId
    && member.joinedAt === snapshot.joinedAt
    && member.provisionedAt === snapshot.provisionedAt
    && member.provisionAttemptId === snapshot.provisionAttemptId
    && (member.identity ?? 'self') === snapshot.identity
    && teamId === snapshot.teamId;
}

/** Lifecycle eligibility only; intentionally independent of supply identity. */
export function memberAllowsWake(member: TeamMember): boolean {
  return memberState(member) === 'ready' && member.sessionId.trim() !== '';
}

export type MemberSnapshotRead =
  | { kind: 'ready'; snapshot: MemberSnapshot; member: TeamMember }
  | { kind: 'unavailable'; reason: 'missing' | 'not-ready' | 'unconfirmed' };

/**
 * Authorization reads must use this call's primary board. A recovered backup is
 * useful for observation but cannot authorize a spawn or process termination.
 */
export async function readMemberSnapshot(
  stateRoot: string, teamId: string, key: string,
): Promise<MemberSnapshotRead> {
  try {
    const observed = await readTeamObservation(stateRoot, teamId);
    if (observed.recovery !== undefined) return { kind: 'unavailable', reason: 'unconfirmed' };
    const member = observed.state?.members.find((row) => row.key === key);
    if (member === undefined) return { kind: 'unavailable', reason: 'missing' };
    if (!memberAllowsWake(member)) return { kind: 'unavailable', reason: 'not-ready' };
    return { kind: 'ready', snapshot: memberSnapshotOf(teamId, member), member };
  } catch {
    return { kind: 'unavailable', reason: 'unconfirmed' };
  }
}
