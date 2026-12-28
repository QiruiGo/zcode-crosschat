import type { WakeNonce } from '../core/types.js';

export interface SteerPreemptionMarker {
  teamId: string;
  to: string;
  sid: string;
  expiresAt: number;
}

export type WakePreemptionMarkerRead =
  | { kind: 'valid'; marker: SteerPreemptionMarker }
  | { kind: 'invalid' }
  | { kind: 'error' }
  | { kind: 'missing' };

export type WakePreemptionNonceRead =
  | { kind: 'nonce'; nonce: WakeNonce }
  | { kind: 'invalid' }
  | { kind: 'error' }
  | { kind: 'missing' };

export interface WakePreemptionDecisionInput {
  teamId: string;
  to: string;
  now: number;
  marker: WakePreemptionMarkerRead;
  nonce: WakePreemptionNonceRead;
  /** Supplied only by the operation that has reached its own spawn commit. */
  explicitCommit?: boolean;
  legacyExpiryMs?: number;
}

export type WakePreemptionDecision = 'block' | 'ignore' | 'reclaim' | 'uncertain';

function sameTarget(nonce: WakeNonce, input: Pick<WakePreemptionDecisionInput, 'teamId' | 'to'>): boolean {
  return nonce.teamId === input.teamId && nonce.agentKey === input.to;
}

/**
 * Preemption is ownership evidence, not an in-flight ticket gate. Consumption and
 * ordinary lifecycle observation never prove that replacement has started.
 */
export function decideWakePreemption(input: WakePreemptionDecisionInput): WakePreemptionDecision {
  const { marker, nonce, now } = input;
  const readable = nonce.kind === 'nonce' ? nonce.nonce : undefined;
  if (input.explicitCommit === true) return 'reclaim';
  if (readable?.steerPreemptionStage === 'committed') return 'reclaim';
  if (marker.kind === 'valid' && marker.marker.expiresAt <= now) return 'reclaim';
  if (readable !== undefined) {
    const expiresAt = readable.steerPreemptionExpiresAt ?? readable.ts + (input.legacyExpiryMs ?? 900_000);
    if (expiresAt <= now) return 'reclaim';
  }
  if (marker.kind === 'valid'
    && (marker.marker.teamId !== input.teamId || marker.marker.to !== input.to)) return 'ignore';
  if (marker.kind === 'valid') {
    // A live marker establishes this target even when its ticket is unreadable,
    // used, or contradictory. Preserve the evidence instead of releasing it.
    return 'block';
  }
  if (readable !== undefined && !sameTarget(readable, input)) return 'ignore';
  if (marker.kind === 'missing') {
    if (readable === undefined) return nonce.kind === 'error' || nonce.kind === 'invalid' ? 'uncertain' : 'reclaim';
    return 'reclaim';
  }
  if (readable === undefined) return nonce.kind === 'missing' ? 'reclaim' : 'uncertain';
  return 'block';
}
