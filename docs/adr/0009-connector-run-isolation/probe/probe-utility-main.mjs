/**
 * Electron main for the S2 utilityProcess probe (ADR 0009).
 *
 * Launched by run-probe.mjs as `electron probe-utility-main.mjs <outFile>`.
 * For every case in cases.mjs it forks probe-child.mjs as a `utilityProcess`
 * with that case's Node flags in `execArgv`, captures the child's single
 * result line plus its exit code and stderr, and writes one JSON file. No
 * window is ever created; the app exits when every case has run.
 *
 * Fixture locations arrive through the environment: PROBE_ALLOWED_DIR,
 * PROBE_OUTSIDE_DIR, PROBE_HTTP_PORT.
 */

import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

// This file lives outside every node_modules scope, so a bare `import
// 'electron'` cannot resolve. Resolve it exactly the way apps/desktop does.
const require = createRequire(new URL('../../../../apps/desktop/package.json', import.meta.url));
const { app, utilityProcess } = require('electron');

import { buildCases, RESULT_PREFIX } from './cases.mjs';

const childPath = new URL('./probe-child.mjs', import.meta.url).pathname;
const outFile = process.argv[2];

if (process.platform === 'darwin') {
  app.dock?.hide();
}

const runCase = (flags) =>
  new Promise((resolve) => {
    const child = utilityProcess.fork(childPath, [], {
      execArgv: flags,
      stdio: 'pipe',
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    let result = null;
    const settle = (entry) => {
      clearTimeout(timer);
      resolve({ ...entry, execArgvForwarded: flags });
    };
    const timer = setTimeout(() => {
      child.kill();
      settle({ result, error: 'timed out after 15s', exitCode: null, stderr });
    }, 15_000);
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
      const line = stdout.split('\n').find((l) => l.startsWith(RESULT_PREFIX));
      if (line !== undefined) {
        result = JSON.parse(line.slice(RESULT_PREFIX.length));
      }
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('exit', (code) => {
      settle({ result, exitCode: code, stderr: stderr.trim() || null });
    });
  });

app.whenReady().then(async () => {
  const cases = buildCases({
    readDirs: [process.env.PROBE_ALLOWED_DIR],
    writeDirs: [process.env.PROBE_ALLOWED_DIR],
  });
  const results = [];
  for (const testcase of cases) {
    results.push({ name: testcase.name, ...(await runCase(testcase.flags)) });
  }
  writeFileSync(
    outFile,
    `${JSON.stringify({ harness: 'electron-utilityprocess', electronVersion: process.versions.electron, results }, null, 2)}\n`,
  );
  app.exit(0);
});
