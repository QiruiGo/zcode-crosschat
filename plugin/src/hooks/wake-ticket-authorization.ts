import type { TeamMember, WakeNonce } from '../core/types.js';

export type WakeTicketAuthorization =
  | { ok: true }
  | { ok: false; reason: 'member-missing' | 'empty-session-id' | 'session-mismatch' | 'provisioning' | 'attempt-mismatch' | 'removed' | 'failed' };

/**
 * Shared fail-closed authorization for both the SessionStart hook and explicit
 * wake-token registration. A ticket never reclaims an existing member row and
 * never creates a missing row, including during first-team bootstrap.
 */
export function authorizeWakeTicket(
  ticket: Pick<WakeNonce, 'sid' | 'issuedToSid' | 'provisionAttemptId'>,
  member: TeamMember | undefined,
): WakeTicketAuthorization {
  if (member === undefined) return { ok: false, reason: 'member-missing' };
  const sid = ticket.sid.trim();
  if (sid === '' || member.sessionId.trim() === '') return { ok: false, reason: 'empty-session-id' };
  if ((ticket.issuedToSid ?? ticket.sid).trim() !== sid || member.sessionId !== sid) {
    return { ok: false, reason: 'session-mismatch' };
  }
  if (ticket.provisionAttemptId !== undefined) {
    const attempt = ticket.provisionAttemptId.trim();
    if (attempt === '' || member.state !== 'provisioning' || member.provisionAttemptId === undefined
      || member.provisionAttemptId.trim() === '' || member.provisionAttemptId !== ticket.provisionAttemptId) {
      return { ok: false, reason: 'attempt-mismatch' };
    }
    return { ok: true };
  }
  if (member.state === 'provisioning') return { ok: false, reason: 'provisioning' };
  if (member.state === 'removed') return { ok: false, reason: 'removed' };
  if (member.state === 'failed') return { ok: false, reason: 'failed' };
  return { ok: true };
}
