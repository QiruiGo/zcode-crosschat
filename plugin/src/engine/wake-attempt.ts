import { randomUUID } from 'node:crypto';
import type { MemberSnapshot } from '../core/member-snapshot.js';
import type { WakeRequest } from './wake.js';

export type WakeAttemptKind = 'primary' | 'retry';

/** Mutable state owned by exactly one wake operation. */
export interface WakeAttempt {
  attemptId: string;
  kind: WakeAttemptKind;
  request: WakeRequest;
  requestIdentity: {
    teamId: string;
    toAgentKey: string;
    toSessionId: string;
    reason: string;
  };
  memberSnapshot: MemberSnapshot;
  messageIds: readonly string[];
  bodyDigest: string;
  previousClaims: Map<string, number | undefined>;
  previousOwners: Map<string, string | undefined>;
  leaseOwner: string;
  ticket?: { token: string };
  preemptionTarget?: unknown;
  lifecycleFile?: string;
  lifecycleNonceDigest?: string;
  lifecycleHeaderWritten: boolean;
  childPid?: number;
  startConfirmed?: boolean;
  spawnCommitted: boolean;
}

export function createWakeAttempt(input: {
  kind: WakeAttemptKind;
  request: WakeRequest;
  memberSnapshot: MemberSnapshot;
  messageIds?: readonly string[];
  bodyDigest: string;
  lifecycleFile?: string;
}): WakeAttempt {
  const attemptId = randomUUID();
  return {
    attemptId,
    kind: input.kind,
    request: input.request,
    requestIdentity: {
      teamId: input.request.teamId,
      toAgentKey: input.request.toAgentKey,
      toSessionId: input.request.toSessionId,
      reason: input.request.reason,
    },
    memberSnapshot: input.memberSnapshot,
    messageIds: [...(input.messageIds ?? input.request.receiptIds)],
    bodyDigest: input.bodyDigest,
    previousClaims: new Map(),
    previousOwners: new Map(),
    leaseOwner: attemptId,
    lifecycleFile: input.lifecycleFile,
    lifecycleHeaderWritten: false,
    spawnCommitted: false,
  };
}

export function wakeAttemptLeaseOptions(attempt: WakeAttempt): { owner: string } {
  return { owner: attempt.leaseOwner };
}
