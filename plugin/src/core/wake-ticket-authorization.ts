import type { TeamMember, WakeNonce } from './types.js';

export type WakeTicketAuthorization =
  | { ok: true }
  | { ok: false; reason: 'member-missing' | 'empty-session-id' | 'session-mismatch' | 'provisioning' | 'attempt-mismatch' | 'removed' | 'failed' };

/**
 * Shared fail-closed authorization for both the SessionStart hook and explicit
 * wake-token registration. A ticket never reclaims an existing member row and
 * never creates a missing row, including during first-team bootstrap. A current
 * welcome ticket may perform the first binding of an empty provisioning row.
 */
export function authorizeWakeTicket(
  ticket: Pick<WakeNonce, 'sid' | 'issuedToSid' | 'provisionAttemptId'>,
  member: TeamMember | undefined,
): WakeTicketAuthorization {
  if (member === undefined) return { ok: false, reason: 'member-missing' };
  const sid = ticket.sid.trim();
  if (sid === '') return { ok: false, reason: 'empty-session-id' };
  const memberSid = member.sessionId.trim();
  if (ticket.provisionAttemptId !== undefined) {
    if (member.state === 'removed') return { ok: false, reason: 'removed' };
    if (member.state === 'failed') return { ok: false, reason: 'failed' };
    const attempt = ticket.provisionAttemptId.trim();
    if (attempt === '' || member.state !== 'provisioning' || member.provisionAttemptId === undefined
      || member.provisionAttemptId.trim() === '' || member.provisionAttemptId !== ticket.provisionAttemptId) {
      return { ok: false, reason: 'attempt-mismatch' };
    }
    if (memberSid === '') return { ok: true };
  } else if (memberSid === '') {
    return { ok: false, reason: 'empty-session-id' };
  }
  if ((ticket.issuedToSid ?? ticket.sid).trim() !== sid || member.sessionId !== sid) {
    return { ok: false, reason: 'session-mismatch' };
  }
  if (ticket.provisionAttemptId !== undefined) return { ok: true };
  if (member.state === 'provisioning') return { ok: false, reason: 'provisioning' };
  if (member.state === 'removed') return { ok: false, reason: 'removed' };
  if (member.state === 'failed') return { ok: false, reason: 'failed' };
  return { ok: true };
}
