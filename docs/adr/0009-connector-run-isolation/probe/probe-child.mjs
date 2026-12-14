/**
 * Capability probe for the S2 connector-run-isolation spike (ADR 0009).
 *
 * Runs wherever the driver launched it: an Electron `utilityProcess`, the
 * Electron binary as plain Node (ELECTRON_RUN_AS_NODE=1), or the system Node.
 * It reports exactly one JSON line (prefixed with RESULT_PREFIX) describing
 * which Node capabilities were reachable: the permission API surface, the
 * flags as the process received them, and one attempt each at fs read, fs
 * write, child_process, worker_threads and a loopback HTTP fetch.
 *
 * The fixtures are configured through the environment by the driver:
 *   PROBE_ALLOWED_DIR   directory the scoped cases allow for fs read/write
 *   PROBE_OUTSIDE_DIR   sibling directory that must stay unreachable
 *   PROBE_HTTP_PORT     loopback fixture HTTP server owned by the driver
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import { RESULT_PREFIX } from './cases.mjs';

const allowedDir = process.env.PROBE_ALLOWED_DIR ?? '';
const outsideDir = process.env.PROBE_OUTSIDE_DIR ?? '';
const httpPort = process.env.PROBE_HTTP_PORT ?? '';

/** Classify one attempt: Node's permission model fails closed with
 * ERR_ACCESS_DENIED; anything else is kept verbatim so a silent ignore and a
 * real refusal are never confused. */
const outcome = async (thunk) => {
  try {
    await thunk();
    return 'ok';
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : String(error);
    return code === 'ERR_ACCESS_DENIED' ? 'denied' : `error:${code}`;
  }
};

const permission = typeof process.permission === 'undefined' ? null : process.permission;
const has = (scope, reference) =>
  permission === null ? 'unavailable' : permission.has(scope, reference);

const result = {
  nodeVersion: process.version,
  electronVersion: process.versions.electron ?? null,
  execArgv: process.execArgv,
  permissionApi: permission === null ? 'undefined' : 'present',
  permissionHas: {
    'fs.read-allowed': has('fs.read', join(allowedDir, 'readable.txt')),
    'fs.read-outside': has('fs.read', join(outsideDir, 'readable.txt')),
    'fs.write-allowed': has('fs.write', join(allowedDir, 'out.txt')),
    'fs.write-outside': has('fs.write', join(outsideDir, 'out.txt')),
    child: has('child'),
    worker: has('worker'),
  },
  fs: {
    readAllowed: await outcome(async () => {
      readFileSync(join(allowedDir, 'readable.txt'), 'utf8');
    }),
    readOutside: await outcome(async () => {
      readFileSync(join(outsideDir, 'readable.txt'), 'utf8');
    }),
    writeAllowed: await outcome(async () => {
      writeFileSync(join(allowedDir, 'out.txt'), 'probe');
    }),
    writeOutside: await outcome(async () => {
      writeFileSync(join(outsideDir, 'out.txt'), 'probe');
    }),
  },
  childProcess: await outcome(async () => {
    const run = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    if (run.error) throw run.error;
  }),
  worker: await outcome(
    () =>
      new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./worker-echo.mjs', import.meta.url));
        worker.once('message', resolve);
        worker.once('error', reject);
      }),
  ),
  network: {
    loopbackFetch: await outcome(async () => {
      const response = await fetch(`http://127.0.0.1:${httpPort}/`);
      if (!response.ok) throw new Error(`status:${response.status}`);
    }),
  },
};

process.stdout.write(`${RESULT_PREFIX}${JSON.stringify(result)}\n`);
