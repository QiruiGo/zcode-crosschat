import { describe, expect, it } from 'vitest';
import { scanTextSecrets } from './sanitize.js';

describe('scanTextSecrets', () => {
  const positives: Array<[string, string]> = [
    ['pem-private-key', `-----BEGIN ${'RSA '}PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----`],
    ['openai-secret-key', 'sk-' + 'A1b2'.repeat(6)],
    ['github-token', 'ghp_' + 'A1b2'.repeat(9)],
    ['github-fine-grained-token', 'github_pat_' + 'A1b2'.repeat(7)],
    ['aws-access-key', 'AKIA' + 'A1B2'.repeat(4)],
    ['slack-token', 'xoxb-' + 'A1b2C3d4E5f6G7h8'],
    ['jwt', ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJhIn0', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('.')],
    ['assignment-api-key', 'api_key=' + 'a1b2c3d4e5f6'],
    ['assignment-secret', 'client_secret: "' + 'a1b2c3d4e5f6' + '"'],
    ['assignment-token', 'token = ' + 'a1b2c3d4e5f6'],
    ['assignment-password', 'password=' + 'a1b2c3d4e5f6'],
    ['bearer-token', 'Authorization: Bearer ' + 'a1b2c3d4e5f6'],
  ];

  it.each(positives)('matches %s without returning the secret text', (ruleId, text) => {
    const matches = scanTextSecrets(text);
    expect(matches.map((match) => match.ruleId)).toContain(ruleId);
    for (const match of matches) {
      expect(match.start).toBeGreaterThanOrEqual(0);
      expect(match.end).toBeGreaterThan(match.start);
      expect(match.end).toBeLessThanOrEqual(text.length);
      expect(JSON.stringify(match)).not.toContain(text.slice(match.start, match.end));
    }
  });

  it('exempts hexadecimal hashes, placeholder values and ordinary long random strings', () => {
    const texts: string[] = [
      'a'.repeat(40), 'B'.repeat(64),
      ...['api_key', 'secret', 'token', 'password'].map((key) =>
        ['test', 'dummy', 'example', 'REDACTED'].map((value) => `${key}=${value}`).join(' ')),
      'api_key=' + 'a'.repeat(40), 'secret=' + 'B'.repeat(64),
      'Authorization: Bearer REDACTED',
      'ordinary-' + 'q7Z9'.repeat(20),
    ];
    for (const text of texts) expect(scanTextSecrets(text)).toEqual([]);
  });

  it('exempts every placeholder category, templates, stars, nullish values and bare hashes for prefix rules', () => {
    const words = ['test', 'dummy', 'example', 'redacted', 'placeholder', 'sample', 'fake', 'changeme', 'xxx', 'your', 'api', 'key', 'here'];
    const texts = [
      ...words.map((word) => 'ghp_' + `${word}-123_`.repeat(4)),
      'ghp_' + 'test'.repeat(8),
      'ghp_' + 'a'.repeat(40),
      'sk-' + 'B'.repeat(64),
      'Authorization: Bearer ********',
      'Authorization: Bearer ${SECRET_VALUE}',
      'token=undefined', 'password=null',
      'Authorization: Bearer undefined', 'Authorization: Bearer null',
      'Authorization: Bearer abcdef',
    ];
    for (const text of texts) expect(scanTextSecrets(text), text).toEqual([]);
  });

  it('still reports low-entropy repeated non-hex values', () => {
    expect(scanTextSecrets('sk-' + 'A'.repeat(16))).toHaveLength(1);
    expect(scanTextSecrets('ghp_' + 'z'.repeat(30))).toHaveLength(1);
  });

  it('merges overlapping bearer and JWT rules into one hit', () => {
    const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJhIn0', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('.');
    const matches = scanTextSecrets(`Authorization: Bearer ${jwt}`);
    expect(matches).toHaveLength(1);
    expect(matches[0]!.ruleId).toBe('bearer-token');
  });

  it('reports offsets for repeated matches and never includes matched text', () => {
    const value = 'sk-' + 'Z9y8'.repeat(6);
    const text = `before ${value} after ${value}`;
    const matches = scanTextSecrets(text);
    expect(matches).toHaveLength(2);
    expect(matches[0]!.start).toBe(7);
    expect(matches[1]!.start).toBeGreaterThan(matches[0]!.end);
    expect(matches.map((match) => match.ruleId)).toEqual(['openai-secret-key', 'openai-secret-key']);
  });
});
