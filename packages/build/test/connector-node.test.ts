/**
 * The pinned connector Node the build ships (ADR 0009, 05 §10.2 rule 1): the pins, the
 * sha256 refusal, the cache and the extraction, against a synthetic archive and a fake
 * fetcher (the tests never reach nodejs.org).
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createProfileDir } from '@cc/test-kit';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CONNECTOR_NODE_ARCHIVES,
  CONNECTOR_NODE_VERSION,
  stageConnectorNode,
  type NodeArchive,
} from '../src/connector-node.js';

const REPO = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const ROOT = 'node-v26.13.0-linux-x64';
const FILE = `${ROOT}.tar.gz`;

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('the pinned connector Node (ADR 0009)', () => {
  let dir: string;
  let cleanup: () => void;
  let archive: Uint8Array;
  let pins: Record<string, NodeArchive>;

  beforeEach(() => {
    const profile = createProfileDir();
    dir = profile.path;
    cleanup = profile.cleanup;
    // A synthetic distribution archive with the official layout: <root>/bin/node.
    const src = join(dir, 'src');
    mkdirSync(join(src, ROOT, 'bin'), { recursive: true });
    writeFileSync(join(src, ROOT, 'bin', 'node'), '#!/bin/sh\necho fake node\n');
    writeFileSync(join(src, ROOT, 'README.md'), 'not shipped\n');
    // Relative paths only: Git's GNU tar on Windows reads "C:..." as a remote host.
    const systemTar = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe');
    const tarBin = process.platform === 'win32' && existsSync(systemTar) ? systemTar : 'tar';
    const tar = spawnSync(tarBin, ['-czf', join('..', FILE), ROOT], { cwd: src, encoding: 'utf8' });
    expect(tar.status, tar.stderr).toBe(0);
    archive = new Uint8Array(readFileSync(join(dir, FILE)));
    pins = { 'linux-x64': { file: FILE, sha256: sha256(archive) } };
  });
  afterEach(() => cleanup());

  it('pins the version of .node-version and one official archive per supported target', () => {
    expect(readFileSync(join(REPO, '.node-version'), 'utf8').trim()).toBe(CONNECTOR_NODE_VERSION);
    expect(Object.keys(CONNECTOR_NODE_ARCHIVES).sort()).toEqual([
      'darwin-arm64',
      'darwin-x64',
      'linux-arm64',
      'linux-x64',
      'win32-arm64',
      'win32-x64',
    ]);
    for (const pinned of Object.values(CONNECTOR_NODE_ARCHIVES)) {
      expect(pinned.file).toContain(`node-v${CONNECTOR_NODE_VERSION}-`);
      expect(pinned.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('downloads the official archive, verifies it, and stages only node with its sha256 sidecar', async () => {
    const urls: string[] = [];
    const dest = join(dir, 'out', 'connector-node');
    const staged = await stageConnectorNode({
      destDir: dest,
      platform: 'linux',
      arch: 'x64',
      cacheDir: join(dir, 'cache'),
      archives: pins,
      fetchArchive: (url) => {
        urls.push(url);
        return Promise.resolve(archive);
      },
    });
    expect(urls).toEqual([`https://nodejs.org/dist/v${CONNECTOR_NODE_VERSION}/${FILE}`]);
    expect(staged).toEqual({ binary: join(dest, 'node'), archive: FILE, fromCache: false });
    const binary = readFileSync(join(dest, 'node'));
    expect(binary.toString()).toContain('fake node');
    expect(readFileSync(join(dest, 'node.sha256'), 'utf8').trim()).toBe(sha256(binary));
    expect(existsSync(join(dest, 'README.md'))).toBe(false);

    // A rebuild reuses the verified archive without the network.
    const again = await stageConnectorNode({
      destDir: dest,
      platform: 'linux',
      arch: 'x64',
      cacheDir: join(dir, 'cache'),
      archives: pins,
      fetchArchive: () => Promise.reject(new Error('offline')),
    });
    expect(again.fromCache).toBe(true);
  });

  it('refuses an archive whose sha256 differs from the pin, and stages nothing', async () => {
    const tampered = new Uint8Array(archive);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
    const dest = join(dir, 'out', 'connector-node');
    await expect(
      stageConnectorNode({
        destDir: dest,
        platform: 'linux',
        arch: 'x64',
        cacheDir: join(dir, 'cache'),
        archives: pins,
        fetchArchive: () => Promise.resolve(tampered),
      }),
    ).rejects.toThrow(/does not match the pin/);
    expect(existsSync(dest)).toBe(false);
    expect(existsSync(join(dir, 'cache', FILE))).toBe(false);
  });

  it('refuses a target without a pin', async () => {
    await expect(
      stageConnectorNode({
        destDir: join(dir, 'out'),
        platform: 'freebsd',
        arch: 'x64',
        fetchArchive: () => Promise.reject(new Error('never called')),
      }),
    ).rejects.toThrow('no pinned connector Node for freebsd-x64');
  });
});
