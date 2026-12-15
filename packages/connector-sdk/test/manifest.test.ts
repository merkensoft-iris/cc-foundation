/**
 * Manifest validation (05 §5): the host and `pnpm cc:test-connector` refuse a connector.json
 * that does not match the manifest contract, naming what is wrong.
 */
import { describe, expect, it } from 'vitest';

import { validateManifest } from '@cc/connector-sdk';

/** The smallest connector.json that validates: one API connector with one read action. */
export function minimalManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    manifestVersion: 1,
    id: 'test-cal',
    name: 'Test Calendar',
    version: '1.0.0',
    kind: 'api',
    publisher: { id: 'test', name: 'Test' },
    description: 'A fixture connector',
    categories: ['calendar'],
    engines: { foundation: '>=1.0.0 <2.0.0', connectorApi: '1' },
    auth: { method: 'none' },
    permissions: {
      network: { hosts: ['api.example.com'] },
      records: { write: ['test.record@1'] },
      ccData: { read: [] },
      secrets: { custom: false },
    },
    actions: [
      {
        name: 'list_things',
        title: 'List things',
        risk: 'read',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        idempotent: true,
        confirmation: 'policy',
      },
    ],
    syncs: [],
    settingsSchema: { type: 'object' },
    records: ['test.record@1'],
    limits: { timeoutSeconds: 60, maxMemoryMb: 256, minSyncIntervalMinutes: 5 },
    flags: [],
    ...overrides,
  };
}

describe('validateManifest (05 §5)', () => {
  it('accepts a minimal valid manifest', () => {
    const result = validateManifest(minimalManifest());
    expect(result.ok).toBe(true);
  });

  it('accepts the google-calendar example shape of 05 §5 (oauth2, sync, implements)', () => {
    const result = validateManifest(
      minimalManifest({
        id: 'google-calendar',
        implements: ['calendar@1'],
        auth: {
          method: 'oauth2',
          flow: 'authorization_code_pkce',
          authorizeUrl: 'https://accounts.example.com/auth',
          tokenUrl: 'https://oauth.example.com/token',
          scopes: [{ scope: 'things.read', reason: 'Read things', optional: false }],
          clientRegistration: 'byo',
          redirect: 'loopback',
        },
        syncs: [
          {
            name: 'changes',
            title: 'Changes',
            defaultSchedule: { kind: 'interval', minutes: 15 },
            emits: ['test.record@1'],
            cursor: true,
          },
        ],
      }),
    );
    expect(result.ok).toBe(true);
  });

  it.each([
    ['a manifestVersion other than 1', { manifestVersion: 2 }],
    ['an id outside [a-z0-9-]{2,40}', { id: 'Bad_Id' }],
    ['a version that is not semver', { version: '1.0' }],
    ['connectorApi other than "1"', { engines: { foundation: '>=1.0.0', connectorApi: '2' } }],
    [
      'an http host in permissions.network.hosts',
      {
        permissions: {
          network: { hosts: ['http://example.com'] },
          records: { write: ['test.record@1'] },
          ccData: { read: [] },
          secrets: { custom: false },
        },
      },
    ],
    [
      'a wildcard that is not the leftmost label',
      {
        permissions: {
          network: { hosts: ['api.*.com'] },
          records: { write: ['test.record@1'] },
          ccData: { read: [] },
          secrets: { custom: false },
        },
      },
    ],
    [
      'a record type in records.write that records does not declare',
      {
        permissions: {
          network: { hosts: ['api.example.com'] },
          records: { write: ['other.record@1'] },
          ccData: { read: [] },
          secrets: { custom: false },
        },
      },
    ],
    [
      'a sync that emits a type records does not declare',
      {
        syncs: [
          {
            name: 'changes',
            title: 'Changes',
            defaultSchedule: { kind: 'manual' },
            emits: ['other.record@1'],
            cursor: true,
          },
        ],
      },
    ],
    ['an api connector with browser_session auth', { auth: { method: 'browser_session' } }],
    [
      'a browser connector without its browser spec',
      { kind: 'browser', auth: { method: 'browser_session' } },
    ],
    [
      'an idempotencyKey on a non-idempotent action',
      {
        actions: [
          {
            name: 'do_it',
            title: 'Do it',
            risk: 'read',
            inputSchema: {},
            outputSchema: {},
            idempotent: false,
            idempotencyKey: '/id',
            confirmation: 'policy',
          },
        ],
      },
    ],
    ['an implements entry that is not "<contract>@<major>"', { implements: ['calendar'] }],
    [
      'the same action name twice',
      {
        actions: [0, 1].map(() => ({
          name: 'do_it',
          title: 'Do it',
          risk: 'read',
          inputSchema: {},
          outputSchema: {},
          idempotent: true,
          confirmation: 'policy',
        })),
      },
    ],
  ])('refuses %s', (_what, overrides) => {
    const result = validateManifest(minimalManifest(overrides));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.length).toBeGreaterThan(0);
  });

  it('names every problem it found', () => {
    const result = validateManifest(minimalManifest({ id: 'X', version: 'nope' }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((issue) => issue.startsWith('id:'))).toBe(true);
      expect(result.issues.some((issue) => issue.startsWith('version:'))).toBe(true);
    }
  });
});
