import { expect, it } from 'vitest';
import type { WakeNonce } from '../core/types.js';
import { decideWakePreemption, type WakePreemptionDecisionInput } from './wake-preemption.js';

const now = 1_000_000;
const marker = { teamId: 'default', to: 'b', sid: 'sid-b', expiresAt: now + 120_000 };
const nonce: WakeNonce = {
  teamId: 'default', agentKey: 'b', sid: 'sid-b', ts: now,
  steerPreemptionExpiresAt: now + 120_000, steerPreemptionStage: 'prepared',
};

function decide(overrides: Partial<WakePreemptionDecisionInput> = {}) {
  const input: WakePreemptionDecisionInput = {
    teamId: 'default', to: 'b', now,
    marker: { kind: 'valid', marker },
    nonce: { kind: 'nonce', nonce },
    ...overrides,
  };
  return decideWakePreemption(input);
}

function markerRead(kind: 'valid' | 'corrupt' | 'error', value = marker): WakePreemptionDecisionInput['marker'] {
  return kind === 'valid' ? { kind: 'valid', marker: value }
    : { kind: kind === 'corrupt' ? 'invalid' : 'error' };
}

it.each(['valid', 'corrupt', 'error'] as const)('a %s same-target marker protects against every unreadable nonce', (kind) => {
  for (const nonceRead of [
    { kind: 'missing' }, { kind: 'invalid' }, { kind: 'error' },
    { kind: 'nonce', nonce: { ...nonce, used: true } },
    { kind: 'nonce', nonce: { ...nonce, agentKey: 'c' } },
    { kind: 'nonce', nonce: { ...nonce, teamId: 'other' } },
  ] as const) {
    const expected = kind === 'valid' ? 'block'
      : nonceRead.kind === 'missing' ? 'reclaim'
        : nonceRead.kind !== 'nonce' ? 'uncertain'
          : nonceRead.nonce.teamId !== 'default' || nonceRead.nonce.agentKey !== 'b' ? 'ignore' : 'block';
    expect(decide({ marker: markerRead(kind), nonce: nonceRead })).toBe(expected);
  }
});

it.each(['valid', 'corrupt', 'error'] as const)('a %s marker keeps another target active', (kind) => {
  expect(decide({ marker: markerRead(kind, { ...marker, to: 'c' }), nonce: { kind: 'nonce', nonce: { ...nonce, agentKey: 'c' } } })).toBe('ignore');
});

it.each(['valid', 'corrupt', 'error'] as const)('a %s marker reclaims a provably missing or expired nonce', (kind) => {
  expect(decide({ marker: markerRead(kind), nonce: { kind: 'missing' } })).toBe(kind === 'valid' ? 'block' : 'reclaim');
  expect(decide({ marker: markerRead(kind), nonce: { kind: 'nonce', nonce: { ...nonce, steerPreemptionExpiresAt: now - 1 } } })).toBe('reclaim');
});

it('uses the issuer deadline when the marker is unreadable', () => {
  expect(decide({ marker: { kind: 'error' }, now: now + 119_999 })).toBe('block');
  expect(decide({ marker: { kind: 'error' }, now: now + 120_001 })).toBe('reclaim');
});

it('does not treat consumption as a completed replacement', () => {
  expect(decide({ nonce: { kind: 'nonce', nonce: { ...nonce, used: true } } })).toBe('block');
  expect(decide({ nonce: { kind: 'nonce', nonce: { ...nonce, steerPreemptionStage: 'committed' } } })).toBe('reclaim');
});

it('only an explicit commit fact can release an otherwise active target', () => {
  expect(decide()).toBe('block');
  expect(decide({ explicitCommit: true })).toBe('reclaim');
});

it('bounds legacy tickets without an issuer deadline', () => {
  const legacy = { ...nonce, steerPreemptionExpiresAt: undefined };
  expect(decide({ marker: { kind: 'error' }, nonce: { kind: 'nonce', nonce: legacy }, now: now + 899_999 })).toBe('block');
  expect(decide({ marker: { kind: 'error' }, nonce: { kind: 'nonce', nonce: legacy }, now: now + 900_001 })).toBe('reclaim');
});
