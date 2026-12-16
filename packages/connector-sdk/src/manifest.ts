/**
 * The connector manifest of 05 §5: `connector.json` in a connector package, validated by
 * `validateManifest` when the host loads the package and by `pnpm cc:test-connector` (P2-06).
 *
 * The schema is deliberately strict (z.strictObject everywhere): a manifest that asks for
 * more than the runtime understands is refused, not silently narrowed. The enums that mirror
 * the foundation (`RiskClass`, `ToolCategory`) are defined here again rather than imported
 * from @cc/schemas, because a connector may import only @cc/connector-sdk (D2) and the SDK
 * stays self-contained.
 */
import { z } from 'zod';

/** The only manifest format the runtime of this foundation understands (05 §5). */
export const MANIFEST_VERSION = 1;

/** `engines.connectorApi`: the runtime API major this foundation implements (05 §14 rule 2). */
export const CONNECTOR_API_MAJOR = '1';

const SEMVER =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const CONNECTOR_ID = /^[a-z0-9-]{2,40}$/;

/** One host pattern of `permissions.network.hosts`: an exact host or a one-label wildcard. */
const HOST_PATTERN =
  /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** A JSON pointer such as "/ccInstanceId" (05 §5, ActionSpec.idempotencyKey). */
const JSON_POINTER = /^\/(?:[^~/]|~0|~1)*(?:\/(?:[^~/]|~0|~1)*)*$/;

/** 04 §7.1: the risk class the Policy Engine uses, never a caller's claim. */
export const RiskClass = z.enum([
  'read',
  'write_internal',
  'write_external_draft',
  'write_external',
  'send_publish',
  'destructive',
  'credential',
  'financial',
]);
export type RiskClass = z.infer<typeof RiskClass>;

/** 01 §4: the tool categories onboarding asks about. */
export const ToolCategory = z.enum([
  'calendar',
  'email',
  'chat',
  'social',
  'social_scheduler',
  'cms',
  'crm',
  'hosting',
  'code',
  'docs',
  'time_tracking',
  'analytics',
  'job_board',
  'accounting',
  'task_tracker',
  'other',
]);
export type ToolCategory = z.infer<typeof ToolCategory>;

const jsonObject = z
  .record(z.string(), z.unknown())
  .refine((value) => !Array.isArray(value), { message: 'must be a JSON object' });

const schedule = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('interval'),
    minutes: z
      .int()
      .min(1)
      .max(24 * 60),
  }),
  z.strictObject({
    kind: z.literal('cron'),
    expr: z.string().min(1),
    timeZone: z.string().min(1).optional(),
  }),
  z.strictObject({ kind: z.literal('manual') }),
]);
export type Schedule = z.infer<typeof schedule>;

export const AuthSpec = z.discriminatedUnion('method', [
  z.strictObject({ method: z.literal('none') }),
  z.strictObject({
    method: z.literal('api_key'),
    inject: z.strictObject({
      in: z.enum(['header', 'query']),
      name: z.string().min(1),
      prefix: z.string().optional(),
    }),
    obtainUrl: z.url().optional(),
    instructions: z.string().min(1),
  }),
  z.strictObject({
    method: z.literal('oauth2'),
    flow: z.literal('authorization_code_pkce'),
    authorizeUrl: z.url(),
    tokenUrl: z.url(),
    scopes: z
      .array(
        z.strictObject({
          scope: z.string().min(1),
          reason: z.string().min(1),
          optional: z.boolean(),
        }),
      )
      .min(1),
    clientRegistration: z.enum(['byo', 'publisher']),
    redirect: z.literal('loopback'),
  }),
  z.strictObject({ method: z.literal('browser_session') }),
]);
export type AuthSpec = z.infer<typeof AuthSpec>;

export const PermissionSpec = z.strictObject({
  network: z.strictObject({
    hosts: z.array(z.string().regex(HOST_PATTERN, 'an exact host or "*.example.com"')).min(1),
  }),
  browser: z
    .strictObject({
      origins: z.array(z.url()).min(1),
      downloads: z.boolean(),
      clipboard: z.boolean(),
    })
    .optional(),
  records: z.strictObject({ write: z.array(z.string().min(1)).min(1) }),
  ccData: z.strictObject({ read: z.array(z.enum(['workstream_names', 'persons_public'])) }),
  secrets: z.strictObject({ custom: z.boolean() }),
});
export type PermissionSpec = z.infer<typeof PermissionSpec>;

export const ActionSpec = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]{1,60}$/, 'snake_case, starting with a letter'),
  title: z.string().min(1),
  risk: RiskClass,
  inputSchema: jsonObject,
  outputSchema: jsonObject,
  idempotent: z.boolean(),
  idempotencyKey: z.string().regex(JSON_POINTER).optional(),
  confirmation: z.enum(['policy', 'always']),
  rateLimit: z
    .strictObject({ perMinute: z.int().min(1).optional(), perHour: z.int().min(1).optional() })
    .optional(),
});
export type ActionSpec = z.infer<typeof ActionSpec>;

export const SyncSpec = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]{1,60}$/, 'snake_case, starting with a letter'),
  title: z.string().min(1),
  defaultSchedule: schedule,
  emits: z.array(z.string().min(1)).min(1),
  cursor: z.boolean(),
});
export type SyncSpec = z.infer<typeof SyncSpec>;

export const BrowserSpec = z.strictObject({
  service: z.string().min(1),
  origins: z.array(z.url()).min(1),
  loginUrl: z.url(),
  signedInProbe: z.string().min(1),
  challengeSignatures: z.array(z.string().min(1)).min(1),
  requiresHeaded: z.boolean(),
  pacing: z.strictObject({
    minGapMs: z.int().min(0),
    maxGapMs: z.int().min(0),
    maxPageLoadsPerHour: z.int().min(1),
  }),
  selectorsVersion: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export type BrowserSpec = z.infer<typeof BrowserSpec>;

export const ConnectorManifest = z
  .strictObject({
    manifestVersion: z.literal(MANIFEST_VERSION),
    id: z.string().regex(CONNECTOR_ID),
    name: z.string().min(1),
    version: z.string().regex(SEMVER, 'semver, e.g. "1.0.0"'),
    kind: z.enum(['api', 'browser']),
    transport: z.enum(['https', 'local_mcp']).optional(),
    publisher: z.strictObject({ id: z.string().min(1), name: z.string().min(1) }),
    description: z.string().min(1),
    categories: z.array(ToolCategory).min(1),
    engines: z.strictObject({
      foundation: z.string().min(1),
      connectorApi: z.literal(CONNECTOR_API_MAJOR),
    }),
    implements: z.array(z.string().min(1)).optional(),
    auth: AuthSpec,
    permissions: PermissionSpec,
    actions: z.array(ActionSpec).min(1),
    syncs: z.array(SyncSpec),
    settingsSchema: jsonObject,
    records: z.array(z.string().min(1)).min(1),
    browser: BrowserSpec.optional(),
    localMcp: z
      .strictObject({
        command: z.array(z.string().min(1)).min(1),
        allowedTools: z.array(z.string().min(1)),
      })
      .optional(),
    limits: z.strictObject({
      timeoutSeconds: z.int().min(1),
      maxMemoryMb: z.int().min(16),
      minSyncIntervalMinutes: z.int().min(1),
    }),
    flags: z.array(z.enum(['tos_risk', 'unofficial_surface', 'beta'])),
  })
  .superRefine((manifest, report) => {
    const path = (issue: string): void => {
      report.addIssue({ code: 'custom', message: issue });
    };
    if (manifest.kind === 'api') {
      if (manifest.transport === 'local_mcp' && manifest.localMcp === undefined) {
        path('an api connector with transport "local_mcp" needs a localMcp spec');
      }
      if (manifest.transport !== 'local_mcp' && manifest.localMcp !== undefined) {
        path('localMcp is set but transport is not "local_mcp"');
      }
      if (manifest.auth.method === 'browser_session') {
        path('an api connector cannot use the browser_session auth method');
      }
      if (manifest.browser !== undefined) {
        path('browser is set but kind is "api"');
      }
    } else {
      if (manifest.transport !== undefined) {
        path('transport is api-only');
      }
      if (manifest.browser === undefined) {
        path('a browser connector needs its browser spec');
      }
      if (manifest.auth.method !== 'browser_session') {
        path('a browser connector authenticates with browser_session');
      }
      if (manifest.localMcp !== undefined) {
        path('localMcp is set but kind is "browser"');
      }
    }
    const recordTypes = new Set(manifest.records);
    const duplicates = (names: readonly string[]): string[] => [
      ...new Set(names.filter((name, index) => names.indexOf(name) !== index)),
    ];
    for (const name of duplicates(manifest.actions.map((action) => action.name))) {
      path(`action ${name} is declared more than once`);
    }
    for (const name of duplicates(manifest.syncs.map((sync) => sync.name))) {
      path(`sync ${name} is declared more than once`);
    }
    for (const action of manifest.actions) {
      if (action.idempotencyKey !== undefined && !action.idempotent) {
        path(`action ${action.name}: idempotencyKey needs idempotent: true`);
      }
    }
    for (const sync of manifest.syncs) {
      for (const emitted of sync.emits) {
        if (!recordTypes.has(emitted)) {
          path(`sync ${sync.name} emits ${emitted}, which is not in records`);
        }
      }
    }
    for (const written of manifest.permissions.records.write) {
      if (!recordTypes.has(written)) {
        path(`permissions.records.write lists ${written}, which is not in records`);
      }
    }
    for (const contract of manifest.implements ?? []) {
      if (!/^[^\s@]+@\d+$/.test(contract)) {
        path(`implements entry "${contract}" is not "<contract>@<major>"`);
      }
    }
  });
export type ConnectorManifest = z.infer<typeof ConnectorManifest>;

export type ManifestResult =
  | { readonly ok: true; readonly manifest: ConnectorManifest }
  | { readonly ok: false; readonly issues: readonly string[] };

/** Validates a parsed `connector.json`; `issues` names every problem found, for refusals. */
export function validateManifest(json: unknown): ManifestResult {
  const parsed = ConnectorManifest.safeParse(json);
  if (parsed.success) return { ok: true, manifest: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map(
      (issue) => `${issue.path.length === 0 ? 'manifest' : issue.path.join('.')}: ${issue.message}`,
    ),
  };
}
