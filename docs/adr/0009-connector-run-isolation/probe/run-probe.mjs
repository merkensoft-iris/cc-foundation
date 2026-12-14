/**
 * Driver for the S2 connector-run-isolation spike (ADR 0009).
 *
 * Usage: node run-probe.mjs [--electron <path-to-electron-binary>]
 *
 * Runs the same capability probe (probe-child.mjs) under three harnesses and
 * writes one JSON file per harness into ../results/:
 *
 *   utility-process.json   probe-child forked by an Electron `utilityProcess`
 *                          per flag set (the design's connector-run process)
 *   electron-as-node.json  the Electron binary itself run as plain Node
 *                          (ELECTRON_RUN_AS_NODE=1), the cheapest bundled-Node
 *                          fallback candidate
 *   node.json              the system Node, the control proving the flags bite
 *                          when the permission model is actually in force
 *
 * Fixtures: two sibling directories (one inside the fs allowlist, one outside)
 * and a loopback-only HTTP server owned by this driver. Everything is torn
 * down when the run finishes.
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildCases, PERMISSION_FLAG_ALIASES, RESULT_PREFIX } from './cases.mjs';

const probeDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
const childPath = join(probeDir, 'probe-child.mjs');
const resultsDir = join(probeDir, '..', 'results');
const electronArgIndex = process.argv.indexOf('--electron');
const electronBin =
  electronArgIndex === -1
    ? join(repoRoot, 'apps', 'desktop', 'node_modules', '.bin', 'electron')
    : process.argv[electronArgIndex + 1];

/** Run probe-child.mjs once with `flags`, resolving its result line. */
const runChild = (command, args, env, timeoutMs = 30_000) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      resolve({
        result: null,
        exitCode: null,
        error: `timed out after ${timeoutMs / 1000}s`,
        stderr,
      });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ result: null, exitCode: null, error: String(error), stderr });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const line = stdout.split('\n').find((l) => l.startsWith(RESULT_PREFIX));
      resolve({
        result: line === undefined ? null : JSON.parse(line.slice(RESULT_PREFIX.length)),
        exitCode: code,
        stderr: stderr.trim() || null,
      });
    });
  });

/** Run every case; retry a --permission case with its alias spelling when the
 * binary rejected the flag outright (bad option), recording which spelling parsed. */
const runCases = async (command, prefixArgs, env, { permissionAliases, extraReadDirs = [] }) => {
  const results = [];
  const cases = buildCases({
    readDirs: [env.PROBE_ALLOWED_DIR, ...extraReadDirs],
    writeDirs: [env.PROBE_ALLOWED_DIR],
  });
  for (const testcase of cases) {
    let attempt = await runChild(command, [...prefixArgs, ...testcase.flags, childPath], env);
    let flagUsed = testcase.flags;
    if (permissionAliases && attempt.result === null && testcase.flags.includes('--permission')) {
      for (const alias of PERMISSION_FLAG_ALIASES.slice(1)) {
        const flags = testcase.flags.map((flag) => (flag === '--permission' ? alias : flag));
        attempt = await runChild(command, [...prefixArgs, ...flags, childPath], env);
        if (attempt.result !== null) {
          flagUsed = flags;
          break;
        }
      }
    }
    results.push({ name: testcase.name, ...attempt, flagsEffective: flagUsed });
  }
  return results;
};

/** Run probe-utility-main.mjs under Electron; that main forks one
 * utilityProcess per case and writes its own result file. */
const runUtilityProcessHarness = (env, outFile) =>
  new Promise((resolve, reject) => {
    const child = spawn(electronBin, [join(probeDir, 'probe-utility-main.mjs'), outFile], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('electron utilityProcess harness timed out after 120s'));
    }, 120_000);
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && existsSync(outFile)) {
        resolve();
      } else {
        reject(new Error(`electron exited ${code}: ${stderr}`));
      }
    });
  });

const main = async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'cc-s2-probe-'));
  const allowedDir = join(scratch, 'allowed');
  const outsideDir = join(scratch, 'outside');
  mkdirSync(allowedDir);
  mkdirSync(outsideDir);
  writeFileSync(join(allowedDir, 'readable.txt'), 'inside the allowlist\n');
  writeFileSync(join(outsideDir, 'readable.txt'), 'outside the allowlist\n');

  const server = createServer((request, response) => {
    response.writeHead(200).end('fixture\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const env = {
    ...process.env,
    PROBE_ALLOWED_DIR: allowedDir,
    PROBE_OUTSIDE_DIR: outsideDir,
    PROBE_HTTP_PORT: String(port),
  };

  mkdirSync(resultsDir, { recursive: true });
  try {
    await runUtilityProcessHarness(env, join(resultsDir, 'utility-process.json'));

    const asNode = await runCases(
      electronBin,
      [],
      { ...env, ELECTRON_RUN_AS_NODE: '1' },
      {
        permissionAliases: true,
      },
    );
    writeFileSync(
      join(resultsDir, 'electron-as-node.json'),
      `${JSON.stringify({ harness: 'electron-as-node', results: asNode }, null, 2)}\n`,
    );

    const node = await runCases(process.execPath, [], env, {
      permissionAliases: true,
      extraReadDirs: [probeDir, repoRoot],
    });
    writeFileSync(
      join(resultsDir, 'node.json'),
      `${JSON.stringify({ harness: 'node', results: node }, null, 2)}\n`,
    );
  } finally {
    server.close();
    rmSync(scratch, { recursive: true, force: true });
  }

  const compact = (entry) =>
    entry.result === null
      ? `NO RESULT (exit ${entry.exitCode})`
      : [
          `permissionApi=${entry.result.permissionApi}`,
          `fs.read outside=${entry.result.fs.readOutside}`,
          `fs.write outside=${entry.result.fs.writeOutside}`,
          `child=${entry.result.childProcess}`,
          `worker=${entry.result.worker}`,
          `fetch=${entry.result.network.loopbackFetch}`,
        ].join(' ');

  for (const file of ['utility-process.json', 'electron-as-node.json', 'node.json']) {
    const report = JSON.parse(readFileSync(join(resultsDir, file), 'utf8'));
    console.log(`\n== ${report.harness} ==`);
    for (const entry of report.results) {
      console.log(`  ${entry.name}: ${compact(entry)}`);
    }
  }
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
