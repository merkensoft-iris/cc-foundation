/**
 * The redactor every child-originated string passes through before the host stores it
 * (05 §6, §10.2 rule 6): it never throws, and it catches a secret in the forms it travels
 * in. The test secret holds a space, "+", "/", a quote and a backslash, so each encoded
 * form is exercised.
 */
import { homedir } from 'node:os';

import { describe, expect, it } from 'vitest';

import { makeRedactor, secretsOf } from '@cc/connector-host';

const SECRET = 'KEY fix+ture/"a\\b';

const redact = makeRedactor(
  secretsOf({ method: 'api_key', inject: { in: 'query', name: 'key' }, value: SECRET }),
  [{ path: homedir(), as: '~' }],
);

describe('the run redactor', () => {
  it('redacts the secret raw, percent-encoded in either case, form-encoded and JSON-escaped', () => {
    const component = encodeURIComponent(SECRET);
    const forms = [
      SECRET,
      component,
      component.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase()),
      new URLSearchParams({ key: SECRET }).toString(),
      JSON.stringify({ t: SECRET }),
    ];
    for (const form of forms) {
      const out = redact(`seen: ${form}`);
      expect(out, form).toContain('[redacted]');
      expect(out, form).not.toContain('fix+ture');
      expect(out, form).not.toContain('fix%2Bture');
      expect(out.toLowerCase(), form).not.toContain('fix%2bture');
    }
  });

  it('never throws: any value becomes redacted text, and an unprintable one a placeholder', () => {
    const cyclic: Record<string, unknown> = { secret: SECRET };
    cyclic['self'] = cyclic;
    const hostile = {
      toString(): string {
        throw new Error('no');
      },
      toJSON(): string {
        throw new Error('no');
      },
    };
    for (const value of [42, null, undefined, 10n, Symbol('s'), cyclic, hostile, [SECRET]]) {
      const out = redact(value);
      expect(typeof out).toBe('string');
      expect(out).not.toContain('fix+ture');
    }
    expect(redact(hostile)).toBe('[unprintable]');
  });

  it.skipIf(process.platform === 'linux')(
    'matches the home path without case where the file system ignores case',
    () => {
      expect(redact(`${homedir().toUpperCase()}/x`)).toBe('~/x');
    },
  );
});
