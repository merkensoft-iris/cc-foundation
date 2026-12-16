/**
 * The bundled Node of ADR 0009: the pin stays in step with the repository's toolchain
 * (.node-version), the permission flags scope fs and deny children and workers, and binary
 * resolution fails closed on the wrong version.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { HostError } from '@cc/connector-host';
import { NODE_RUNTIME_PIN, resolveNodeRuntime, runPermissionFlags } from '@cc/connector-host';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

describe('bundled Node runtime (ADR 0009)', () => {
  it('pins the same Node the repository pins in .node-version', () => {
    const pinned = readFileSync(`${REPO_ROOT}.node-version`, 'utf8').trim();
    expect(NODE_RUNTIME_PIN).toBe(pinned);
  });

  it('scopes fs to the wrapper, the package and the run dir, and denies child processes and workers', () => {
    const flags = runPermissionFlags({
      wrapperDir: '/wr',
      packageDir: '/pkg',
      runDir: '/run',
      maxMemoryMb: 128,
    });
    expect(flags).toContain('--permission');
    expect(flags).toContain('--allow-fs-read=/wr');
    expect(flags).toContain('--allow-fs-read=/pkg');
    expect(flags).toContain('--allow-fs-read=/run');
    expect(flags).toContain('--allow-fs-write=/run');
    expect(flags).not.toContain('--allow-child-process');
    expect(flags).not.toContain('--allow-worker');
    expect(flags).toContain('--max-old-space-size=128');
  });

  it('falls back to the process Node on the same major line as the pin', () => {
    const resolved = resolveNodeRuntime({ env: {} });
    expect(resolved.execPath).toBe(process.execPath);
    expect(resolved.version.split('.')[0]).toBe(NODE_RUNTIME_PIN.split('.')[0]);
  });

  it('refuses an explicit binary that is not the pinned version', () => {
    expect(() => resolveNodeRuntime({ binaryPath: '/usr/bin/false', env: {} })).toThrow(HostError);
  });

  it('honours CC_CONNECTOR_NODE as an explicit binary', () => {
    const resolved = resolveNodeRuntime({ env: { CC_CONNECTOR_NODE: process.execPath } });
    expect(resolved.execPath).toBe(process.execPath);
  });
});
