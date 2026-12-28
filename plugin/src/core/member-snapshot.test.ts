import { describe, expect, it } from 'vitest';
import type { TeamMember } from './types.js';
import {
  memberAllowsWake,
  memberSnapshotOf,
  sameMemberSupply,
  type MemberSnapshot,
} from './member-snapshot.js';

const member: TeamMember = {
  key: 'worker', sessionId: 'sid', role: 'worker', joinedAt: 10, lastSeen: 20,
  provisionedAt: 30, provisionAttemptId: 'supply-a', identity: 'engine', state: 'ready',
};
const snapshot: MemberSnapshot = {
  teamId: 'default', key: 'worker', sessionId: 'sid', joinedAt: 10,
  provisionedAt: 30, provisionAttemptId: 'supply-a', identity: 'engine',
};

describe('member supply identity', () => {
  it('accepts only the exact signed supply object', () => {
    expect(memberSnapshotOf('default', member)).toEqual(snapshot);
    expect(sameMemberSupply('default', member, snapshot)).toBe(true);
    for (const changed of [
      { ...member, joinedAt: 11 },
      { ...member, provisionedAt: 31 },
      { ...member, provisionAttemptId: 'supply-b' },
      { ...member, identity: 'self' as const },
      { ...member, sessionId: 'other' },
      { ...member, key: 'other' },
    ]) expect(sameMemberSupply('default', changed, snapshot)).toBe(false);
    expect(sameMemberSupply('other', member, snapshot)).toBe(false);
  });

  it('keeps wake eligibility separate from supply identity', () => {
    expect(memberAllowsWake(member)).toBe(true);
    expect(memberAllowsWake({ ...member, state: 'removed' })).toBe(false);
    expect(memberAllowsWake({ ...member, state: 'provisioning' })).toBe(false);
    expect(memberAllowsWake({ ...member, state: 'failed' })).toBe(false);
    expect(memberAllowsWake({ ...member, sessionId: '' })).toBe(false);
    expect(memberAllowsWake({ ...member, provisionAttemptId: 'supply-b' })).toBe(true);
  });
});
