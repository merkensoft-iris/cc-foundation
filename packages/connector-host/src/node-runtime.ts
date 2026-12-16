/**
 * The bundled Node every connector run executes with (ADR 0009): one pinned Node
 * distribution build, started with `--permission`, fs scoped to the run wrapper and the
 * connector package plus a fresh per-run temp directory, child processes and workers denied.
 *
 * How the binary reaches the machine is the build's job (P1-16 packages it like Playwright's
 * Chromium); this module resolves and verifies it:
 *
 * - `binaryPath` (or CC_CONNECTOR_NODE): an explicit binary; it must report exactly the
 *   pinned version, and if a `<binary>.sha256` sidecar exists its digest must match.
 * - `binaryDir`: a directory holding the shipped layout (`node` or `node.exe`, optionally
 *   with a `.sha256` sidecar); the version must match the pin exactly.
 * - fallback: the Node running the host, when it is the same major line as the pin (the
 *   repository pins its toolchain in .node-version, so development and CI qualify); the
 *   sha256 verification is the shipped binary's check and has nothing to verify against
 *   here.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { HostError } from './errors.js';

/** The pinned Node distribution build. Kept in step with .node-version (a unit test checks). */
export const NODE_RUNTIME_PIN = '26.13.0';

export interface NodeRuntimeOptions {
  /** An explicit Node binary; env CC_CONNECTOR_NODE wins for local experiments. */
  readonly binaryPath?: string;
  /** A directory with the shipped layout; the packaged app sets this. */
  readonly binaryDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface ResolvedNode {
  readonly execPath: string;
  /** Exact `major.minor.patch` of the resolved binary. */
  readonly version: string;
  readonly sha256Verified: boolean;
}

const reportedVersions = new Map<string, string>();

/** `node --version` of a binary, cached per path. */
function reportedVersion(execPath: string): string {
  const cached = reportedVersions.get(execPath);
  if (cached !== undefined) return cached;
  const run = spawnSync(execPath, ['--version'], { encoding: 'utf8' });
  const version = (run.stdout ?? '').trim().replace(/^v/, '');
  if (run.status !== 0 || version === '') {
    throw new HostError(
      'E_RUNTIME',
      `cannot run ${execPath} --version: ${(run.stderr ?? '').trim() || `exit ${String(run.status)}`}`,
    );
  }
  reportedVersions.set(execPath, version);
  return version;
}

function verifySidecar(execPath: string): boolean {
  try {
    const sidecar = `${execPath}.sha256`;
    if (!existsSync(sidecar)) return false;
    const expected = readFileSync(sidecar, 'utf8').trim().split(/\s+/)[0]?.toLowerCase();
    if (expected === undefined || !/^[0-9a-f]{64}$/.test(expected)) {
      throw new HostError('E_RUNTIME', `${sidecar} does not hold a sha256 digest`);
    }
    const actual = createHash('sha256').update(readFileSync(execPath)).digest('hex');
    if (actual !== expected) {
      throw new HostError(
        'E_RUNTIME',
        `sha256 of ${execPath} does not match ${sidecar} (expected the pinned Node ${NODE_RUNTIME_PIN})`,
      );
    }
    return true;
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError('E_RUNTIME', `cannot verify ${execPath}: ${String(error)}`);
  }
}

/**
 * Resolves the run binary. A shipped binary must be exactly the pin; the process's own
 * Node qualifies when it is the same major line (development and CI), so a patch update of
 * the toolchain cannot silently widen what connector runs execute with.
 */
export function resolveNodeRuntime(options: NodeRuntimeOptions = {}): ResolvedNode {
  const env = options.env ?? process.env;
  const explicit = env['CC_CONNECTOR_NODE'] ?? options.binaryPath;
  if (explicit !== undefined && explicit !== '') {
    const version = reportedVersion(explicit);
    if (version !== NODE_RUNTIME_PIN) {
      throw new HostError(
        'E_RUNTIME',
        `${explicit} is Node ${version}; connector runs require the pinned Node ${NODE_RUNTIME_PIN}`,
      );
    }
    return { execPath: explicit, version, sha256Verified: verifySidecar(explicit) };
  }
  if (options.binaryDir !== undefined) {
    const name = process.platform === 'win32' ? 'node.exe' : 'node';
    const execPath = join(options.binaryDir, name);
    if (!existsSync(execPath)) {
      throw new HostError('E_RUNTIME', `no Node binary at ${execPath}`);
    }
    const version = reportedVersion(execPath);
    if (version !== NODE_RUNTIME_PIN) {
      throw new HostError(
        'E_RUNTIME',
        `the bundled Node at ${execPath} is ${version}; the pin is ${NODE_RUNTIME_PIN}`,
      );
    }
    return { execPath, version, sha256Verified: verifySidecar(execPath) };
  }
  const execPath = process.execPath;
  const version = reportedVersion(execPath);
  if (version.split('.')[0] !== NODE_RUNTIME_PIN.split('.')[0]) {
    throw new HostError(
      'E_RUNTIME',
      `connector runs need Node ${NODE_RUNTIME_PIN.split('.')[0]}.x; this process runs on ${version}. ` +
        'Ship the pinned Node (the packaged app does) or point CC_CONNECTOR_NODE at it.',
    );
  }
  return { execPath, version, sha256Verified: false };
}

/** The Node permission-model flags of ADR 0009 for one run. */
export function runPermissionFlags(scope: {
  readonly wrapperDir: string;
  readonly packageDir: string;
  readonly runDir: string;
  readonly maxMemoryMb: number;
}): string[] {
  return [
    '--permission',
    `--allow-fs-read=${scope.wrapperDir}`,
    `--allow-fs-read=${scope.packageDir}`,
    `--allow-fs-read=${scope.runDir}`,
    `--allow-fs-write=${scope.runDir}`,
    // Deliberately absent: --allow-child-process and --allow-worker (ADR 0009 decision).
    `--max-old-space-size=${String(scope.maxMemoryMb)}`,
  ];
}
