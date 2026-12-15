/**
 * The Connector Host (05 §10, P2-02): loads connector packages, runs their actions and syncs
 * in bundled-Node child processes with `--permission` (ADR 0009), serves ScopedHttp with
 * injected auth over the stdio protocol, enforces the manifest limits, keeps cursors, stores
 * and validates records, runs ingest rules (drafts only) and tracks binding health, raising
 * the "Fix connector <label>" item when health needs the user.
 *
 * The host owns no storage (D5): everything durable crosses the ports in ports.ts, which the
 * core service wires to the workspace store and the domain.
 */
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import type { Writable } from 'node:stream';
import fs from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv';
import type { ConnectorManifest, ConnectorRecord, NeedsUserReason } from '@cc/connector-sdk';
import { validateManifest } from '@cc/connector-sdk';

import { AuthUnavailableError, HostError } from './errors.js';
import { resolveNodeRuntime, runPermissionFlags, type NodeRuntimeOptions } from './node-runtime.js';
import type {
  BindingHealth,
  BindingInfo,
  AuthMaterial,
  ConnectorHostPorts,
  IngestRule,
  RunLogLine,
  StoredRecord,
} from './ports.js';
import type { ChildToHost, HostToChild, InvokeSpec, RunInit } from './protocol.js';
import { createScopedHttp, type HttpTransport, type TransportResponse } from './scoped-http.js';

/** A connector package the host has validated and can run. */
export interface LoadedConnector {
  readonly dir: string;
  readonly manifest: ConnectorManifest;
  /** Absolute file URL of the module the run child imports. */
  readonly entry: string;
}

export type InvokeOutcome =
  | { readonly status: 'ok'; readonly output: unknown; readonly records: readonly StoredRecord[] }
  | { readonly status: 'no-op'; readonly output: unknown }
  | { readonly status: 'needs_user'; readonly reason: NeedsUserReason; readonly detail: string }
  | {
      readonly status: 'failed';
      readonly code: string;
      readonly message: string;
      readonly retryable: boolean;
    };

export type SyncOutcome =
  | {
      readonly status: 'ok';
      readonly records: readonly StoredRecord[];
      readonly nextCursor: string | null;
    }
  | { readonly status: 'skipped'; readonly reason: 'min_sync_interval' }
  | Extract<InvokeOutcome, { status: 'needs_user' | 'failed' }>;

const STATE_CAP_BYTES = 64 * 1024; // 05 §6: 64 KB per binding
const IDEMPOTENCY_WINDOW_MS = 30 * 86_400_000; // 05 §10.2 rule 3
const RETRY_BACKOFF_MS = [60_000, 300_000, 1_500_000]; // 05 §10.2 rule 4: 1, 5 and 25 minutes
const ABORT_GRACE_MS = 2_000;

/** Resolves when `done` does, or after `ms`, whichever is first; leaves no timer behind. */
async function waitAtMost(done: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([done, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}
const MAX_CONCURRENT_RUNS = 4; // 05 §10.2 rule 2
const MAX_LOG_LINES = 500;
const MAX_LOG_TEXT = 2_000;
const STDERR_TAIL = 4_000;

/** What a sync handler returns (05 §6 SyncHandler). */
const SYNC_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['nextCursor'],
  properties: { nextCursor: { type: ['string', 'null'] } },
};

/** What healthCheck returns (05 §6 ConnectorModule). */
const HEALTH_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['ok', 'detail'],
  properties: { ok: { type: 'boolean' }, detail: { type: 'string' } },
};

/**
 * Host-owned keys in the binding's state store. Connector keys always carry the
 * `connector.` prefix, so ctx.state can never overwrite a host key such as the sync
 * interval stamp that enforces C-05-07.
 */
function hostStateKey(key: string): string {
  return `host.${key}`;
}

function connectorStateKey(key: string): string {
  return `connector.${key}`;
}

/** The auth values nothing the host stores may contain, in the forms they travel in. */
export function secretsOf(auth: AuthMaterial): string[] {
  const raw =
    auth.method === 'api_key'
      ? [`${auth.inject.prefix ?? ''}${auth.value}`, auth.value]
      : auth.method === 'oauth2'
        ? [auth.accessToken]
        : [];
  const lowerHex = (text: string): string =>
    text.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase());
  const forms = raw.flatMap((value) => {
    const component = encodeURIComponent(value);
    const form = new URLSearchParams({ v: value }).toString().slice(2);
    return [
      value,
      component,
      lowerHex(component),
      form,
      lowerHex(form),
      // As it appears inside JSON text: quotes and backslashes escaped.
      JSON.stringify(value).slice(1, -1),
    ];
  });
  return [...new Set(forms)].filter((value) => value.length >= 4);
}

/** Any value as text, never throwing: the record of a run must not depend on its shape. */
function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    const json = JSON.stringify(value);
    if (json !== undefined) return json;
  } catch {
    // fall through: cyclic or hostile values
  }
  try {
    return String(value);
  } catch {
    return '[unprintable]';
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Redacts one child-originated value before the host stores or reports it. It never throws:
 * a value it cannot print becomes a placeholder, so a run is always recorded.
 */
export interface Redactor {
  (value: unknown): string;
  /** The same redaction without the length cap, for text the caller cuts itself. */
  readonly uncapped: (value: unknown) => string;
  /** Length of the longest secret form, so a caller cutting raw text can drop a partial one. */
  readonly longestSecret: number;
}

/**
 * Every string a run hands back (log lines, error and needs_user detail, health detail,
 * stderr) passes through this before it is stored: injected credentials become
 * `[redacted]`, the run's directories and the user's home become placeholders (matched
 * without case where the file system ignores it), and the text is capped (05 §6,
 * §10.2 rule 6).
 */
export function makeRedactor(
  secrets: readonly string[],
  paths: readonly { readonly path: string; readonly as: string }[],
): Redactor {
  const caseless = process.platform === 'win32' || process.platform === 'darwin';
  const pathRules = paths
    .flatMap(({ path: p, as }) => [
      { from: p, as },
      { from: p.replaceAll('\\', '/'), as },
      { from: pathToFileURL(p).href, as },
    ])
    .filter(({ from }) => from.length > 1)
    // Longest first, so a run dir inside the home dir is named as the run dir.
    .sort((a, b) => b.from.length - a.from.length)
    .map(({ from, as }) => ({
      pattern: new RegExp(escapeRegExp(from), caseless ? 'gi' : 'g'),
      as,
    }));
  const sortedSecrets = [...secrets].sort((a, b) => b.length - a.length);
  const uncapped = (value: unknown): string => {
    try {
      let out = asText(value);
      for (const secret of sortedSecrets) out = out.split(secret).join('[redacted]');
      for (const { pattern, as } of pathRules) out = out.replace(pattern, () => as);
      return out;
    } catch {
      return '[unredactable]';
    }
  };
  const redact = (value: unknown): string => {
    const out = uncapped(value);
    return out.length > MAX_LOG_TEXT ? `${out.slice(0, MAX_LOG_TEXT)}…` : out;
  };
  return Object.assign(redact, {
    uncapped,
    longestSecret: sortedSecrets[0]?.length ?? 0,
  });
}

/** Redacts every string inside a value, keys included, before it is serialised. */
function deepRedact(redact: Redactor, value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redact.uncapped(value);
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= 16) return '[too deep]';
  if (Array.isArray(value)) return value.map((item) => deepRedact(redact, item, depth + 1));
  try {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        redact.uncapped(key),
        deepRedact(redact, item, depth + 1),
      ]),
    );
  } catch {
    return '[unprintable]';
  }
}

/** A log field as stored: scalars stay, anything else becomes redacted JSON text. */
function redactField(redact: Redactor, value: unknown): string | number | boolean {
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return redact(value);
  return redact(deepRedact(redact, value));
}

const LOG_LEVELS: readonly RunLogLine['level'][] = ['debug', 'info', 'warn', 'error'];
const NEEDS_USER_REASONS: readonly NeedsUserReason[] = [
  'signed_out',
  'challenge',
  'two_factor',
  'consent_screen',
  'unexpected_page',
  'auth_expired',
];
const ERROR_CODE = /^E_[A-Z_]{1,40}$/;

/** One run log line as the host keeps it: level checked, redacted, deep fields flattened. */
function redactLine(
  redact: Redactor,
  at: string,
  message: Extract<ChildToHost, { type: 'log' }>,
): RunLogLine {
  const raw: unknown = message.fields;
  const fields =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? Object.fromEntries(
          Object.entries(raw as Record<string, unknown>).map(([name, value]) => [
            redact(name),
            redactField(redact, value),
          ]),
        )
      : undefined;
  return {
    at,
    level: LOG_LEVELS.includes(message.level) ? message.level : 'info',
    msg: redact(message.msg),
    ...(fields === undefined ? {} : { fields }),
  };
}

/** The last STDERR_TAIL characters of stderr, redacted before the cut (a cut never splits a secret). */
function stderrTail(redact: Redactor, raw: string, truncated: boolean): string {
  let text = redact.uncapped(raw);
  // Raw text was cut at its start: drop enough to remove any partial secret left there.
  if (truncated) text = text.slice(redact.longestSecret);
  return text.slice(-STDERR_TAIL).trim();
}

/**
 * The run child's whole environment: nothing inherited from the host. TMPDIR/TEMP point at
 * the per-run directory; Windows needs SystemRoot for its own DLL loading. (On Windows libuv
 * adds its fixed list of system variables, such as PATH and USERPROFILE, to any child.)
 */
function runEnvironment(runDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { TMPDIR: runDir, TEMP: runDir, TMP: runDir };
  if (process.platform === 'win32' && process.env['SystemRoot'] !== undefined) {
    env['SystemRoot'] = process.env['SystemRoot'];
  }
  return env;
}

const ajv = new Ajv2020({ allErrors: true, strict: false });
const compiledSchemas = new WeakMap<object, ValidateFunction>();

function compileSchema(schema: object): ValidateFunction {
  let compiled = compiledSchemas.get(schema);
  if (compiled === undefined) {
    compiled = ajv.compile(schema);
    compiledSchemas.set(schema, compiled);
  }
  return compiled;
}

function validateAgainst(schema: object, value: unknown, what: string): void {
  const compiled = compileSchema(schema);
  if (!compiled(value)) {
    throw new HostError(
      'E_SCHEMA',
      `${what} do not match their schema: ${ajv.errorsText(compiled.errors)}`,
    );
  }
}

/** node fetch, the transport the app uses; tests inject fakes (AC-08-01 blocks the network). */
export const nodeFetchTransport: HttpTransport = async (req) => {
  const response = await fetch(req.url, {
    method: req.method,
    headers: req.headers,
    // Never follow: ScopedHttp re-checks every hop against the allowlist (05 §6 rule 1).
    redirect: 'manual',
    ...(req.body === undefined ? {} : { body: req.body }),
    signal: AbortSignal.timeout(req.timeoutMs),
  });
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  const body = await response.text();
  const result: TransportResponse = { status: response.status, headers, body };
  return result;
};

function semverCompare(a: string, b: string): number {
  const parse = (v: string): number[] => v.split(/[+-]/)[0]?.split('.').map(Number) ?? [];
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * The permission model compares real paths (macOS `/tmp` is a symlink to `/private/tmp`), so
 * every path that goes into an `--allow-fs-*` flag must be realpathed first. Windows real
 * paths come back `\\?\`-prefixed; the prefix is dropped for plain drive-letter paths.
 */
export function realpathForFlags(p: string): string {
  const resolved = fs.realpathSync.native(p);
  return resolved.replace(/^\\\\\?\\([A-Za-z]:\\)/, '$1');
}

/**
 * Refuses a package that holds any symbolic link (or Windows junction). Node's permission
 * model follows links out of the allowed paths, so one link such as `dist/home -> /Users`
 * would undo the run's fs scope (ADR 0009). A run cannot create links itself (symlink needs
 * full fs access), so the package is the only place one can come from.
 */
export async function refuseSymlinks(dir: string): Promise<void> {
  const pending = [dir];
  while (pending.length > 0) {
    const current = pending.pop() as string;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        throw new HostError(
          'E_PACKAGE',
          `connector package holds a symbolic link, which would escape the run's fs scope: ${path.relative(dir, full)}`,
        );
      }
      if (entry.isDirectory()) pending.push(full);
    }
  }
}

function realpathForFlagsOrSelf(p: string): string {
  try {
    return realpathForFlags(p);
  } catch {
    return p;
  }
}

/** Redacts what a run result carries back from the child before anything stores it. */
function redactResult(result: RunResult, redact: Redactor, invoke: InvokeSpec): RunResult {
  let output = result.output;
  if (invoke.kind === 'health' && typeof output === 'object' && output !== null) {
    const reported = output as { ok?: unknown; detail?: unknown };
    if (typeof reported.detail === 'string') {
      output = { ...reported, detail: redact(reported.detail) };
    }
  }
  return {
    ...result,
    ...(result.detail === undefined ? {} : { detail: redact(result.detail) }),
    ...(output === undefined ? {} : { output }),
  };
}

export interface ConnectorHostOptions {
  readonly ports: ConnectorHostPorts;
  /** Where per-run temp directories are created; the OS temp dir by default. */
  readonly runsDir?: string;
  readonly node?: NodeRuntimeOptions;
  /** Defaults to dist/run-child.js next to this module (src- and dist-relative both reach it). */
  readonly wrapperPath?: string;
  readonly transport?: HttpTransport;
  readonly maxConcurrentRuns?: number;
  /**
   * Pins the clock the run child sees (05 §13 item 4): the same fixture run twice under a
   * fixed clock must produce byte-identical outputs and records (C-05-06).
   */
  readonly fixedClockIso?: string;
}

/** What the run child reported; `sawUnauthorized` and `sawRetryable` drive health and retries. */
interface RunResult {
  readonly status: 'ok' | 'needs_user' | 'failed';
  readonly startedAt: string;
  readonly output?: unknown;
  readonly reason?: NeedsUserReason;
  readonly detail?: string;
  readonly code?: string;
  readonly retryable: boolean;
  readonly records: readonly StoredRecord[];
  readonly log: readonly RunLogLine[];
}

/** One live run: its child process, the requests awaiting answers, and what it produced. */
interface Session {
  readonly child: ChildProcess;
  readonly stdin: Writable;
  readonly bindingId: string;
  readonly pending: Map<number, (message: HostToChild) => void>;
  readonly log: RunLogLine[];
  /** Redacts every string the run hands back (05 §6, §10.2 rule 6). */
  readonly redact: Redactor;
  readonly checkOutput: (output: unknown) => void;
  records: StoredRecord[];
  sawUnauthorized: boolean;
  sawRetryable: boolean;
}

export class ConnectorHost {
  readonly #ports: ConnectorHostPorts;
  readonly #runsDir: string;
  readonly #node: NodeRuntimeOptions | undefined;
  readonly #wrapperPath: string;
  readonly #transport: HttpTransport;
  readonly #maxConcurrentRuns: number;
  readonly #fixedClockIso: string | undefined;
  readonly #loaded = new Map<string, LoadedConnector>(); // "id@version"
  readonly #newest = new Map<string, LoadedConnector>(); // id → highest version
  readonly #bindingTails = new Map<string, Promise<void>>();
  readonly #ingestRules: IngestRule[] = [];
  readonly #failures = new Map<string, number>(); // bindingId → consecutive run failures
  #activeRuns = 0;
  readonly #runQueue: (() => void)[] = [];
  #resolvedNode?: { execPath: string };

  constructor(options: ConnectorHostOptions) {
    this.#ports = options.ports;
    this.#runsDir = options.runsDir ?? tmpdir();
    this.#node = options.node;
    this.#wrapperPath =
      options.wrapperPath ?? fileURLToPath(new URL('../dist/run-child.js', import.meta.url));
    this.#transport = options.transport ?? nodeFetchTransport;
    this.#maxConcurrentRuns = options.maxConcurrentRuns ?? MAX_CONCURRENT_RUNS;
    this.#fixedClockIso = options.fixedClockIso;
  }

  /** Validates and loads a connector package directory (05 §4: connector.json + dist/). */
  async loadPackage(dir: string): Promise<LoadedConnector> {
    // Realpath the package up front: the run child's entry URL and the permission
    // allowlist must both speak in real paths (macOS /tmp is a symlink).
    const realDir = await realpath(dir);
    await refuseSymlinks(realDir);
    let raw: string;
    try {
      raw = await readFile(path.join(realDir, 'connector.json'), 'utf8');
    } catch {
      throw new HostError('E_MANIFEST', `no connector.json in ${dir}`);
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (error) {
      throw new HostError('E_MANIFEST', `connector.json is not JSON: ${String(error)}`);
    }
    const result = validateManifest(json);
    if (!result.ok) {
      throw new HostError('E_MANIFEST', `invalid manifest: ${result.issues.join('; ')}`);
    }
    const entryPath = path.join(realDir, 'dist', 'index.js');
    if (!fs.existsSync(entryPath)) {
      throw new HostError(
        'E_MANIFEST',
        `connector ${result.manifest.id} has no built dist/index.js`,
      );
    }
    const loaded: LoadedConnector = {
      dir: realDir,
      manifest: result.manifest,
      entry: pathToFileURL(entryPath).href,
    };
    this.#loaded.set(`${loaded.manifest.id}@${loaded.manifest.version}`, loaded);
    const newest = this.#newest.get(loaded.manifest.id);
    if (
      newest === undefined ||
      semverCompare(loaded.manifest.version, newest.manifest.version) > 0
    ) {
      this.#newest.set(loaded.manifest.id, loaded);
    }
    return loaded;
  }

  loadedPackage(connectorId: string, version?: string): LoadedConnector | undefined {
    if (version !== undefined) return this.#loaded.get(`${connectorId}@${version}`);
    return this.#newest.get(connectorId);
  }

  /** Registers a deterministic ingest rule (05 §11 rule 3: it may create only draft items). */
  registerIngestRule(rule: IngestRule): void {
    this.#ingestRules.push(rule);
  }

  /** Runs one action of a binding (05 §10.1; the Policy Engine around it is P2-01). */
  async invoke(
    bindingId: string,
    actionName: string,
    input: unknown,
    options: { readonly idempotencyKey?: string } = {},
  ): Promise<InvokeOutcome> {
    const binding = await this.#requireBinding(bindingId);
    const pkg = this.#requirePackage(binding);
    const action = pkg.manifest.actions.find((candidate) => candidate.name === actionName);
    if (action === undefined) {
      throw new HostError(
        'E_NOT_FOUND',
        `connector ${pkg.manifest.id} has no action ${actionName}`,
      );
    }
    validateAgainst(pkg.manifest.settingsSchema, binding.settings, 'binding settings');
    // The Policy Engine validates the input first (05 §10.1); the host checks again because
    // it is the last component before connector code, whoever the caller was.
    validateAgainst(action.inputSchema, input, `input of ${actionName}`);

    if (action.idempotent && options.idempotencyKey !== undefined) {
      const stored = await this.#ports.idempotency.get(
        bindingId,
        actionName,
        options.idempotencyKey,
      );
      if (
        stored !== undefined &&
        this.#ports.clock.now().getTime() - stored.at.getTime() <= IDEMPOTENCY_WINDOW_MS
      ) {
        return { status: 'no-op', output: stored.output };
      }
    }

    return this.#withBindingLock(bindingId, async () => {
      const startedAt = this.#ports.clock.now().toISOString();
      const { outcome, log } = await this.#withRetries(
        binding,
        pkg,
        action.idempotent,
        { kind: 'action', name: actionName, input },
        (output) => validateAgainst(action.outputSchema, output, `output of ${actionName}`),
      );
      await this.#finishRun(binding, actionName, undefined, outcome, startedAt, log);
      if (outcome.status === 'ok' && action.idempotent && options.idempotencyKey !== undefined) {
        await this.#ports.idempotency.put(
          bindingId,
          actionName,
          options.idempotencyKey,
          outcome.output,
          this.#ports.clock.now(),
        );
      }
      return outcome;
    });
  }

  /** Runs one sync of a binding, honoring limits.minSyncIntervalMinutes (C-05-07). */
  async runSync(bindingId: string, syncName: string): Promise<SyncOutcome> {
    const binding = await this.#requireBinding(bindingId);
    const pkg = this.#requirePackage(binding);
    const sync = pkg.manifest.syncs.find((candidate) => candidate.name === syncName);
    if (sync === undefined) {
      throw new HostError('E_NOT_FOUND', `connector ${pkg.manifest.id} has no sync ${syncName}`);
    }
    validateAgainst(pkg.manifest.settingsSchema, binding.settings, 'binding settings');

    const startedKey = hostStateKey(`sync.${syncName}.lastStart`);
    const lastStart = await this.#ports.cursors.get(bindingId, startedKey);
    const now = this.#ports.clock.now();
    if (
      lastStart !== null &&
      now.getTime() - Date.parse(lastStart) < pkg.manifest.limits.minSyncIntervalMinutes * 60_000
    ) {
      return { status: 'skipped', reason: 'min_sync_interval' };
    }
    await this.#ports.cursors.set(bindingId, startedKey, now.toISOString());

    return this.#withBindingLock(bindingId, async () => {
      const startedAt = this.#ports.clock.now().toISOString();
      const cursorKey = hostStateKey(`sync.${syncName}.cursor`);
      // The cursor store has no delete: an empty string is the stored form of "no cursor".
      const stored = await this.#ports.cursors.get(bindingId, cursorKey);
      const cursor = stored === null || stored === '' ? null : stored;
      const { outcome, log } = await this.#withRetries(
        binding,
        pkg,
        true,
        { kind: 'sync', name: syncName, cursor },
        (output) => validateAgainst(SYNC_OUTPUT_SCHEMA, output, `output of sync ${syncName}`),
      );
      await this.#finishRun(binding, undefined, syncName, outcome, startedAt, log);
      if (outcome.status === 'no-op') {
        throw new HostError('E_INTERNAL', 'a sync run cannot be a no-op');
      }
      if (outcome.status !== 'ok') return outcome;
      const { nextCursor } = outcome.output as { nextCursor: string | null };
      await this.#ports.cursors.set(bindingId, cursorKey, nextCursor ?? '');
      return { status: 'ok', records: outcome.records, nextCursor };
    });
  }

  /** Runs the connector's healthCheck and maps the result to binding health (05 §10.3). */
  async healthCheck(
    bindingId: string,
  ): Promise<{ ok: boolean; health: BindingHealth; detail: string }> {
    const binding = await this.#requireBinding(bindingId);
    const pkg = this.#requirePackage(binding);
    const result = await this.#withBindingLock(bindingId, () =>
      this.#withRunSlot(() =>
        this.#runOnce(binding, pkg, { kind: 'health' }, (output) =>
          validateAgainst(HEALTH_OUTPUT_SCHEMA, output, 'output of healthCheck'),
        ),
      ),
    );
    const reported =
      result.status === 'ok'
        ? (result.output as { ok: boolean; detail: string })
        : { ok: false, detail: result.detail ?? 'health check failed' };
    const health = await this.#concludeHealth(
      binding,
      result.status === 'ok' && reported.ok
        ? 'ok'
        : result.status === 'needs_user'
          ? 'needs_user'
          : 'failed',
      reported.detail,
      result.code,
    );
    return { ok: reported.ok, health, detail: reported.detail };
  }

  async #requireBinding(bindingId: string): Promise<BindingInfo> {
    const binding = await this.#ports.directory.binding(bindingId);
    if (binding === undefined) throw new HostError('E_NOT_FOUND', `no binding ${bindingId}`);
    return binding;
  }

  #requirePackage(binding: BindingInfo): LoadedConnector {
    const pkg = this.loadedPackage(binding.connectorId, binding.version);
    if (pkg === undefined) {
      throw new HostError(
        'E_NOT_FOUND',
        `connector ${binding.connectorId} is not loaded into the host`,
      );
    }
    return pkg;
  }

  /** One run at a time per binding (05 §10.2 rule 2). */
  async #withBindingLock<T>(bindingId: string, run: () => Promise<T>): Promise<T> {
    const tail = this.#bindingTails.get(bindingId) ?? Promise.resolve();
    const result = tail.then(run);
    this.#bindingTails.set(
      bindingId,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  }

  /** At most #maxConcurrentRuns runs at once overall (05 §10.2 rule 2). */
  async #withRunSlot<T>(run: () => Promise<T>): Promise<T> {
    if (this.#activeRuns >= this.#maxConcurrentRuns) {
      await new Promise<void>((resolve) => this.#runQueue.push(resolve));
    }
    this.#activeRuns += 1;
    try {
      return await run();
    } finally {
      this.#activeRuns -= 1;
      this.#runQueue.shift()?.();
    }
  }

  /** Retries only idempotent handlers, only on network errors, 429 and 5xx (05 §10.2 rule 4). */
  async #withRetries(
    binding: BindingInfo,
    pkg: LoadedConnector,
    idempotent: boolean,
    invoke: InvokeSpec,
    checkOutput: (output: unknown) => void,
  ): Promise<{ outcome: InvokeOutcome; log: readonly RunLogLine[] }> {
    const sleep =
      this.#ports.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const log: RunLogLine[] = [];
    for (let attempt = 0; ; attempt++) {
      // Each attempt takes its own run slot, so a backoff never holds one of the 4.
      const result = await this.#withRunSlot(() =>
        this.#runOnce(binding, pkg, invoke, checkOutput),
      );
      log.push(...result.log);
      const outcome = this.#toInvokeOutcome(result);
      if (
        outcome.status !== 'failed' ||
        !idempotent ||
        !outcome.retryable ||
        attempt >= RETRY_BACKOFF_MS.length
      ) {
        return { outcome, log };
      }
      await sleep(RETRY_BACKOFF_MS[attempt] ?? 0);
    }
  }

  #toInvokeOutcome(result: RunResult): InvokeOutcome {
    switch (result.status) {
      case 'ok':
        return { status: 'ok', output: result.output, records: result.records };
      case 'needs_user':
        return {
          status: 'needs_user',
          reason: result.reason ?? 'unexpected_page',
          detail: result.detail ?? '',
        };
      case 'failed':
        return {
          status: 'failed',
          code: result.code ?? 'E_INVOCATION',
          message: result.detail ?? 'run failed',
          retryable: result.retryable,
        };
    }
  }

  /** Stores records, runs ingest, writes the Run record and concludes health after a run. */
  async #finishRun(
    binding: BindingInfo,
    action: string | undefined,
    sync: string | undefined,
    outcome: InvokeOutcome,
    startedAt: string,
    log: readonly RunLogLine[],
  ): Promise<void> {
    if (outcome.status === 'no-op') return; // an idempotent replay is not a run (05 §10.2 rule 3)
    const endedAt = this.#ports.clock.now();
    if (outcome.status === 'ok') {
      for (const record of outcome.records) {
        await this.#ports.records.upsert(record, endedAt);
      }
      await this.#runIngest(outcome.records);
    }
    const status =
      outcome.status === 'ok'
        ? 'succeeded'
        : outcome.status === 'needs_user'
          ? 'needs_user'
          : 'failed';
    const detail =
      outcome.status === 'failed'
        ? `${outcome.code}: ${outcome.message}`
        : outcome.status === 'needs_user'
          ? outcome.detail
          : 'run succeeded';
    await this.#ports.runs.write({
      id: randomUUID(),
      kind: sync === undefined ? 'connector_action' : 'connector_sync',
      bindingId: binding.id,
      ...(action === undefined ? {} : { action }),
      ...(sync === undefined ? {} : { sync }),
      startedAt,
      endedAt: endedAt.toISOString(),
      status,
      detail,
      log,
    });
    await this.#concludeHealth(
      binding,
      outcome.status === 'ok' ? 'ok' : outcome.status,
      detail,
      outcome.status === 'failed' ? outcome.code : undefined,
      outcome.status === 'needs_user' ? outcome.reason : undefined,
    );
  }

  /** Ingest rules are deterministic and may create only draft action items (05 §11 rule 3). */
  async #runIngest(records: readonly StoredRecord[]): Promise<void> {
    const sink = this.#ports.ingest;
    for (const record of records) {
      for (const rule of this.#ingestRules.filter(
        (candidate) => candidate.recordType === record.type,
      )) {
        for (const effect of rule.apply(record)) {
          if (effect.kind !== 'draft_item') continue; // the only kind there is
          if (sink === undefined) {
            this.#ports.log?.('ingest draft dropped: no sink', { record: record.type });
            continue;
          }
          await sink.createDraftItem({
            ...effect.item,
            bindingId: record.bindingId,
            recordId: `${record.type}:${record.externalId}`,
          });
        }
      }
    }
  }

  /**
   * Health transitions (05 §9, §10.3): a success is `ok`; a run that lost its credential is
   * `auth_expired`; other failures count up to `failing` after three. Entering failing,
   * auth_expired or needs_user raises the fix item; returning to ok satisfies it.
   */
  async #concludeHealth(
    binding: BindingInfo,
    result: 'ok' | 'failed' | 'needs_user',
    detail: string,
    code?: string,
    reason?: NeedsUserReason,
  ): Promise<BindingHealth> {
    const previous = binding.health.state;
    let next: BindingHealth;
    if (result === 'ok') {
      next = 'ok';
      this.#failures.set(binding.id, 0);
    } else if (result === 'needs_user') {
      next = reason === 'auth_expired' ? 'auth_expired' : 'needs_user';
    } else if (code === 'E_AUTH') {
      next = 'auth_expired';
    } else {
      const failures = (this.#failures.get(binding.id) ?? 0) + 1;
      this.#failures.set(binding.id, failures);
      next = failures >= 3 ? 'failing' : 'degraded';
    }
    const bad = (state: BindingHealth): boolean =>
      state === 'failing' || state === 'auth_expired' || state === 'needs_user';
    if (next !== previous) {
      const checkedAt = this.#ports.clock.now().toISOString();
      await this.#ports.directory.setHealth(binding.id, { state: next, checkedAt, detail });
      if (bad(next) && !bad(previous)) {
        await this.#ports.fixItems.ensureFixItem({
          bindingId: binding.id,
          label: binding.label,
          health: next,
          detail,
          checkedAt: new Date(checkedAt),
        });
      } else if (next === 'ok' && bad(previous)) {
        await this.#ports.fixItems.noteHealthRestored({
          bindingId: binding.id,
          label: binding.label,
          checkedAt: new Date(checkedAt),
        });
      }
    }
    return next;
  }

  /** Spawns the bundled-Node run child and serves its protocol until one terminal message. */
  async #runOnce(
    binding: BindingInfo,
    pkg: LoadedConnector,
    invoke: InvokeSpec,
    checkOutput: (output: unknown) => void,
  ): Promise<RunResult> {
    const paths = [
      { path: pkg.dir, as: '<package>' },
      { path: this.#runsDir, as: '<runs>' },
      { path: realpathForFlagsOrSelf(this.#runsDir), as: '<runs>' },
      { path: homedir(), as: '~' },
    ];
    const redactor = { current: makeRedactor([], paths) };
    const result = await this.#runSession(binding, pkg, invoke, checkOutput, paths, redactor);
    return redactResult(result, redactor.current, invoke);
  }

  async #runSession(
    binding: BindingInfo,
    pkg: LoadedConnector,
    invoke: InvokeSpec,
    checkOutput: (output: unknown) => void,
    paths: readonly { readonly path: string; readonly as: string }[],
    redactor: { current: Redactor },
  ): Promise<RunResult> {
    let auth;
    try {
      auth = await this.#ports.secrets.authFor(binding.id);
    } catch (error) {
      if (error instanceof AuthUnavailableError) {
        return {
          status: 'failed',
          startedAt: this.#ports.clock.now().toISOString(),
          code: 'E_AUTH',
          detail: error.message,
          retryable: false,
          records: [],
          log: [],
        };
      }
      throw error;
    }
    const redact = makeRedactor(secretsOf(auth), paths);
    redactor.current = redact;

    const startedAt = this.#ports.clock.now();
    // The package could have changed on disk since it was loaded: check again per run.
    try {
      await refuseSymlinks(pkg.dir);
    } catch (error) {
      return {
        status: 'failed',
        startedAt: startedAt.toISOString(),
        code: error instanceof HostError ? error.code : 'E_PACKAGE',
        detail: error instanceof Error ? error.message : String(error),
        retryable: false,
        records: [],
        log: [],
      };
    }
    const timeoutMs = pkg.manifest.limits.timeoutSeconds * 1000;
    const deadline = new Date(startedAt.getTime() + timeoutMs);
    await mkdir(this.#runsDir, { recursive: true });
    const runDir = await realpath(await mkdtemp(path.join(this.#runsDir, `cc-run-${binding.id}-`)));
    const runId = randomUUID();

    const init: RunInit = {
      entry: pkg.entry,
      run: {
        id: runId,
        connectorId: pkg.manifest.id,
        version: pkg.manifest.version,
        bindingId: binding.id,
        ...(invoke.kind === 'action' ? { action: invoke.name } : {}),
        ...(invoke.kind === 'sync' ? { sync: invoke.name } : {}),
        deadline: deadline.toISOString(),
      },
      clock:
        this.#fixedClockIso === undefined
          ? { kind: 'system' }
          : { kind: 'fixed', iso: this.#fixedClockIso },
      settings: binding.settings,
      invoke,
    };

    const flags = runPermissionFlags({
      wrapperDir: realpathForFlags(path.dirname(this.#wrapperPath)),
      packageDir: realpathForFlags(pkg.dir),
      runDir: realpathForFlags(runDir),
      maxMemoryMb: pkg.manifest.limits.maxMemoryMb,
    });

    let exited: Promise<void> = Promise.resolve();
    try {
      return await new Promise<RunResult>((resolve) => {
        const child = spawn(this.#nodeForRun(), [...flags, this.#wrapperPath], {
          cwd: runDir,
          // Never the host's environment: it can hold tokens and paths the run must not see.
          env: runEnvironment(runDir),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        exited = new Promise<void>((done) => {
          child.once('close', () => done());
          child.once('error', () => done());
        });
        const startedIso = startedAt.toISOString();
        const stdin = child.stdin;
        if (stdin === null) {
          resolve({
            status: 'failed',
            startedAt: startedIso,
            code: 'E_RUNTIME',
            detail: 'the run process has no stdin pipe',
            retryable: false,
            records: [],
            log: [],
          });
          return;
        }
        const session: Session = {
          child,
          stdin,
          bindingId: binding.id,
          redact,
          checkOutput,
          pending: new Map(),
          log: [],
          records: [],
          sawUnauthorized: false,
          sawRetryable: false,
        };
        const scoped = createScopedHttp({
          hosts: pkg.manifest.permissions.network.hosts,
          auth,
          transport: this.#transport,
          observe: (status) => {
            session.sawUnauthorized ||= status === 401;
            session.sawRetryable ||=
              status === 'network_error' || status === 429 || (status >= 500 && status <= 599);
          },
        });
        let stderr = '';
        let stderrTruncated = false;
        let settled = false;
        const timers: { deadline?: NodeJS.Timeout } = {};
        const settle = (outcome: RunResult): void => {
          if (settled) return;
          settled = true;
          if (timers.deadline !== undefined) clearTimeout(timers.deadline);
          // A child that reported but does not exit (or ignores abort) is killed after a grace.
          if (child.exitCode === null && child.signalCode === null) {
            setTimeout(() => child.kill('SIGKILL'), ABORT_GRACE_MS).unref();
          }
          resolve(outcome);
        };
        // A child that died early makes later writes fail with EPIPE; 'close' reports the run.
        stdin.on('error', () => undefined);

        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string) => {
          // Keep a little more than the tail: it is redacted before it is cut (stderrTail).
          stderr += chunk;
          const keep = STDERR_TAIL + redact.longestSecret;
          if (stderr.length > keep) {
            stderr = stderr.slice(-keep);
            stderrTruncated = true;
          }
        });
        child.on('error', (error) => {
          settle({
            status: 'failed',
            startedAt: startedAt.toISOString(),
            code: 'E_RUNTIME',
            detail: `cannot start the run process: ${error.message}`,
            retryable: false,
            records: [],
            log: session.log,
          });
        });
        // 'close', not 'exit': it fires once stdout is drained, so a terminal line written
        // just before the child exits is always read first.
        child.on('close', (code, signal) => {
          if (!settled) {
            settle({
              status: 'failed',
              startedAt: startedAt.toISOString(),
              code: 'E_RUNTIME',
              detail: `the run process exited before reporting (${signal ?? `code ${String(code)}`}): ${stderrTail(redact, stderr, stderrTruncated)}`,
              retryable: false,
              records: [],
              log: session.log,
            });
          }
        });

        let buffer = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
          buffer += chunk;
          for (;;) {
            const newline = buffer.indexOf('\n');
            if (newline < 0) return;
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (line.trim() === '') continue;
            let message: ChildToHost;
            try {
              message = JSON.parse(line) as ChildToHost;
            } catch {
              settle({
                status: 'failed',
                startedAt: startedAt.toISOString(),
                code: 'E_PROTOCOL',
                // Redacted whole, then cut: a cut first could leave part of a secret.
                detail: `the run child printed a non-JSON line: ${redact.uncapped(line).slice(0, 200)}`,
                retryable: false,
                records: [],
                log: session.log,
              });
              return;
            }
            // A malformed message from the child must never throw out of this handler: it
            // would take down the host process (and core with it) and the run would go
            // unrecorded. Anything unexpected fails the run instead (05 §10.2 rule 6).
            try {
              if (
                typeof message !== 'object' ||
                message === null ||
                typeof (message as { type?: unknown }).type !== 'string'
              ) {
                throw new HostError('E_PROTOCOL', 'the run child sent a message without a type');
              }
              this.#handleChildMessage(message, session, pkg, scoped, settle, startedAt);
            } catch (error) {
              settle({
                status: 'failed',
                startedAt: startedAt.toISOString(),
                code: 'E_PROTOCOL',
                detail: `the run child sent a malformed message: ${error instanceof Error ? error.message : String(error)}`,
                retryable: false,
                records: [],
                log: session.log,
              });
              return;
            }
          }
        });

        stdin.write(`${JSON.stringify({ type: 'init', init } satisfies HostToChild)}\n`);
        timers.deadline = setTimeout(() => {
          stdin.write(`${JSON.stringify({ type: 'abort' } satisfies HostToChild)}\n`);
          settle({
            status: 'failed',
            startedAt: startedAt.toISOString(),
            code: 'E_TIMEOUT',
            detail: `run exceeded limits.timeoutSeconds=${String(pkg.manifest.limits.timeoutSeconds)}`,
            retryable: false,
            records: [],
            log: session.log,
          });
        }, timeoutMs);
        timers.deadline.unref();
      });
    } finally {
      // The run dir is the child's cwd: Windows refuses to remove it until the child is gone.
      // settle() kills a lingering child after ABORT_GRACE_MS, so this wait is bounded.
      await waitAtMost(exited, ABORT_GRACE_MS * 2);
      await rm(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(
        () => undefined,
      );
    }
  }

  /** Answers one request or settles the run on a terminal message. */
  #handleChildMessage(
    message: ChildToHost,
    session: Session,
    pkg: LoadedConnector,
    scoped: ReturnType<typeof createScopedHttp>,
    settle: (outcome: RunResult) => void,
    startedAt: Date,
  ): void {
    const started = startedAt.toISOString();
    const respond = (response: HostToChild): void => {
      session.stdin.write(`${JSON.stringify(response)}\n`);
    };
    const fail = (code: string, detail: string): RunResult => ({
      status: 'failed',
      startedAt: started,
      code,
      detail,
      retryable: session.sawRetryable,
      records: [],
      log: session.log,
    });
    switch (message.type) {
      case 'ready':
        return; // the handshake marker; nothing to answer
      case 'log':
        if (session.log.length >= MAX_LOG_LINES) return;
        session.log.push(
          redactLine(session.redact, this.#ports.clock.now().toISOString(), message),
        );
        return;
      case 'done':
        try {
          session.checkOutput(message.output);
        } catch (error) {
          settle(fail('E_OUTPUT_INVALID', error instanceof Error ? error.message : String(error)));
          return;
        }
        settle({
          status: 'ok',
          startedAt: started,
          output: message.output,
          retryable: false,
          records: session.records,
          log: session.log,
        });
        return;
      case 'needs_user':
        // The child's fields are checked at the boundary: a reason decides health, so an
        // unknown one fails the run; a detail of any other type is carried as text.
        if (!NEEDS_USER_REASONS.includes(message.reason)) {
          settle(
            fail('E_PROTOCOL', 'the run sent needs_user with a reason the host does not know'),
          );
          return;
        }
        settle({
          status: 'needs_user',
          startedAt: started,
          reason: message.reason,
          detail: asText(message.detail),
          retryable: false,
          records: session.records,
          log: session.log,
        });
        return;
      case 'error':
        settle(
          // A run that saw a 401 lost its credential: the health conclusion is
          // auth_expired, whatever else the connector reported (05 §7).
          fail(
            message.code === 'E_AUTH' || session.sawUnauthorized
              ? 'E_AUTH'
              : typeof message.code === 'string' && ERROR_CODE.test(message.code)
                ? message.code
                : 'E_INVOCATION',
            asText(message.message),
          ),
        );
        return;
      case 'http':
        scoped
          .request(message.req)
          .then(async (response) => {
            respond({
              type: 'http.response',
              id: message.id,
              ok: true,
              status: response.status,
              headers: response.headers,
              body: await response.text(),
            });
          })
          .catch((error: unknown) => {
            respond({
              type: 'http.response',
              id: message.id,
              ok: false,
              code: error instanceof HostError ? error.code : 'E_NETWORK',
              message: error instanceof Error ? error.message : String(error),
            });
          });
        return;
      case 'state.get':
        this.#ports.cursors
          .get(session.bindingId, connectorStateKey(message.key))
          .then((value) => {
            respond({ type: 'state.value', id: message.id, ok: true, value });
          })
          .catch((error: unknown) => {
            respond({
              type: 'state.value',
              id: message.id,
              ok: false,
              code: 'E_CURSOR',
              message: error instanceof Error ? error.message : String(error),
            });
          });
        return;
      case 'state.set':
        this.#setCursor(session.bindingId, connectorStateKey(message.key), message.value)
          .then(() => respond({ type: 'state.value', id: message.id, ok: true, value: null }))
          .catch((error: unknown) => {
            respond({
              type: 'state.value',
              id: message.id,
              ok: false,
              code: error instanceof HostError ? error.code : 'E_CURSOR',
              message: error instanceof Error ? error.message : String(error),
            });
          });
        return;
      case 'emit': {
        const refused = this.#validateRecord(pkg, message.record);
        if (refused !== undefined) {
          respond({
            type: 'ack',
            id: message.id,
            ok: false,
            code: refused.code,
            message: refused.message,
          });
          return;
        }
        session.records.push({
          bindingId: session.bindingId,
          type: message.record.type,
          externalId: message.record.externalId,
          occurredAt: message.record.occurredAt,
          data: message.record.data,
        });
        respond({ type: 'ack', id: message.id, ok: true });
        return;
      }
    }
  }

  /** Enforces the 64 KB per-binding state cap before writing (05 §6). */
  async #setCursor(bindingId: string, key: string, value: string): Promise<void> {
    const current = await this.#ports.cursors.get(bindingId, key);
    const usage = await this.#ports.cursors.usage(bindingId);
    const next = usage - (current?.length ?? 0) + value.length;
    if (next > STATE_CAP_BYTES) {
      throw new HostError(
        'E_LIMIT',
        `binding state exceeds the 64 KB per-binding limit (05 §6): ${String(next)} bytes`,
      );
    }
    await this.#ports.cursors.set(bindingId, key, value);
  }

  /** A record the run emits must be declared and have an installed schema (C-05-05). */
  #validateRecord(
    pkg: LoadedConnector,
    record: ConnectorRecord,
  ): { code: string; message: string } | undefined {
    // The record crossed a process boundary: check its envelope before reading it.
    const envelope: unknown = record;
    if (
      typeof envelope !== 'object' ||
      envelope === null ||
      typeof record.type !== 'string' ||
      typeof record.externalId !== 'string' ||
      record.externalId === '' ||
      typeof record.occurredAt !== 'string'
    ) {
      return {
        code: 'E_RECORD_INVALID',
        message: 'an emitted record needs a string type, externalId and occurredAt',
      };
    }
    if (
      !pkg.manifest.records.includes(record.type) ||
      !pkg.manifest.permissions.records.write.includes(record.type)
    ) {
      return {
        code: 'E_RECORD_TYPE',
        message: `record type ${record.type} is not in the manifest's records and permissions.records.write`,
      };
    }
    const schema = this.#ports.recordSchemas.get(record.type);
    if (schema === undefined) {
      return {
        code: 'E_RECORD_SCHEMA',
        message: `no record schema is installed for ${record.type}`,
      };
    }
    try {
      validateAgainst(schema, record.data, `record ${record.type} ${record.externalId}`);
    } catch (error) {
      return {
        code: 'E_RECORD_INVALID',
        message: error instanceof Error ? error.message : String(error),
      };
    }
    return undefined;
  }

  #nodeForRun(): string {
    this.#resolvedNode ??= { execPath: resolveNodeRuntime(this.#node).execPath };
    return this.#resolvedNode.execPath;
  }
}
