import { describe, expect, it } from 'vitest';
import { projectErrorText } from './sanitize.js';

const DRIVE = "C" + ":" + "/";
const USER_ROOT = DRIVE + "Users" + "/" + "private-user" + "/state";
const RAW_PATH = USER_ROOT + "/registry/wake/valid-token-123.json";
const raw = `EIO: open '${RAW_PATH}'\ntoken=sk-` + 'A1b2'.repeat(8);

describe('error projection', () => {
  it.each(['ticket', 'mailbox', 'approval', 'file', 'operation'] as const)(
    'projects %s failures without paths, usernames, tokens or raw text', (purpose) => {
      const text = projectErrorText(Object.assign(new Error(raw), { code: 'EIO' }), purpose, {
        stage: 'read', ticketDigest: '0123456789ab',
      });
      expect(text).not.toContain('private-user');
      expect(text).not.toContain(DRIVE);
      expect(text).not.toContain("Users" + "/" + "private-user");
      expect(text).not.toContain('valid-token-123');
      expect(text).not.toContain('sk-');
      expect(text).not.toContain('EIO: open');
      expect(text).not.toContain('\n');
      expect(text).toContain('EIO');
    },
  );

  it('projects ticket failures to a digest and fixed stage only', () => {
    expect(projectErrorText(new Error(raw), 'ticket', { stage: 'consume', ticketDigest: '0123456789ab' }))
      .toBe('ticket-consume-failed: 0123456789ab (EIO)');
  });

  it('projects lock failures to a logical lock name only', () => {
    const error = Object.assign(new Error(raw), { name: 'LockBusyError', lock: `team:${USER_ROOT}:default` });
    expect(projectErrorText(error, 'lock')).toBe('team lock is busy');
  });
});
