/**
 * The pinned Node every connector run executes with (ADR 0009, 05 §10.2 rule 1), shipped
 * inside the packaged app.
 *
 * Electron's own Node has no permission model, so a connector run is a separate Node
 * distribution binary started with `--permission`. The build downloads the official archive
 * for the target platform from nodejs.org, refuses it unless its sha256 matches the digest
 * committed here (the precedent is the pinned Chromium of 04 §5.6), extracts only the `node`
 * binary, and stages it with a `node.sha256` sidecar into the app's resources as
 * `connector-node/`. `@cc/connector-host` resolves it there (`binaryDir`), checks the exact
 * version and the sidecar, and refuses anything else.
 *
 * Download, not vendoring: the binaries are 40-100 MB per platform, and only a packaging
 * build needs one. A verified archive is cached, so rebuilds stay offline.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The Node distribution build connector runs use; the same pin as `.node-version`. */
export const CONNECTOR_NODE_VERSION = '26.13.0';

/** Where the binary lives in the packaged app's resources directory. */
export const CONNECTOR_NODE_RESOURCE_DIR = 'connector-node';

export interface NodeArchive {
  readonly file: string;
  readonly sha256: string;
}

/**
 * SHA-256 of the official archives, from https://nodejs.org/dist/v26.13.0/SHASUMS256.txt.
 * A Node upgrade changes the version, these digests and `.node-version` together, and re-runs
 * the ADR 0009 probe.
 */
export const CONNECTOR_NODE_ARCHIVES: Readonly<Record<string, NodeArchive>> = {
  'darwin-arm64': {
    file: 'node-v26.13.0-darwin-arm64.tar.gz',
    sha256: 'd38bd5e5a2ddce6bbb5ce45e46e208337da4d51fffe611e567fd32073d6439f6',
  },
  'darwin-x64': {
    file: 'node-v26.13.0-darwin-x64.tar.gz',
    sha256: '525c9b29bb0263d687de60a4cec0e2a6db876a8eb032369e5795eca71e7c358e',
  },
  'linux-arm64': {
    file: 'node-v26.13.0-linux-arm64.tar.gz',
    sha256: '439e9c438acdf6a6ffe47418da709153d66c4bed812e30a473faacb107dd2791',
  },
  'linux-x64': {
    file: 'node-v26.13.0-linux-x64.tar.gz',
    sha256: '5848553868b402d3fabb5b09270649977780a390f832155721025a08b5104455',
  },
  'win32-arm64': {
    file: 'node-v26.13.0-win-arm64.zip',
    sha256: 'a9427139595156ef484e1fb08957676e09d4232368dd1743a2a9f93f3d241b14',
  },
  'win32-x64': {
    file: 'node-v26.13.0-win-x64.zip',
    sha256: 'dcc60d59a0746999f99064a01c020445d54d84228c691cdbf25b49ac3b59150a',
  },
};

export const CONNECTOR_NODE_BASE_URL = `https://nodejs.org/dist/v${CONNECTOR_NODE_VERSION}/`;

/** Fetches one archive's bytes; a fake in tests (the repository's tests block the network). */
export type ArchiveFetcher = (url: string) => Promise<Uint8Array>;

export const httpsArchiveFetcher: ArchiveFetcher = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(`GET ${url}: HTTP ${String(response.status)}`);
  return new Uint8Array(await response.arrayBuffer());
};

export interface StageConnectorNodeOptions {
  /** The directory to stage into; it becomes `connector-node/` in the app's resources. */
  readonly destDir: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  /** Verified archives are kept here between builds. */
  readonly cacheDir?: string;
  readonly fetchArchive?: ArchiveFetcher;
  /** Tests substitute their own table; builds use the committed pins. */
  readonly archives?: Readonly<Record<string, NodeArchive>>;
}

export interface StagedConnectorNode {
  readonly binary: string;
  readonly archive: string;
  readonly fromCache: boolean;
}

/**
 * The tar to extract with. On Windows the one on PATH may be Git's GNU tar, which cannot
 * read .zip; Windows' own bsdtar in System32 can.
 */
function tarCommand(): string {
  if (process.platform === 'win32') {
    const systemTar = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe');
    if (existsSync(systemTar)) return systemTar;
  }
  return 'tar';
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Downloads (or reuses), verifies and extracts the pinned Node for one target. */
export async function stageConnectorNode(
  options: StageConnectorNodeOptions,
): Promise<StagedConnectorNode> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const target = `${platform}-${arch}`;
  const archive = (options.archives ?? CONNECTOR_NODE_ARCHIVES)[target];
  if (archive === undefined) {
    throw new Error(`no pinned connector Node for ${target} (ADR 0009)`);
  }

  let bytes: Uint8Array | undefined;
  let fromCache = false;
  const cached = options.cacheDir === undefined ? undefined : join(options.cacheDir, archive.file);
  if (cached !== undefined && existsSync(cached)) {
    const candidate = new Uint8Array(readFileSync(cached));
    if (sha256(candidate) === archive.sha256) {
      bytes = candidate;
      fromCache = true;
    }
  }
  if (bytes === undefined) {
    bytes = await (options.fetchArchive ?? httpsArchiveFetcher)(
      `${CONNECTOR_NODE_BASE_URL}${archive.file}`,
    );
    const actual = sha256(bytes);
    if (actual !== archive.sha256) {
      throw new Error(
        `${archive.file}: sha256 ${actual} does not match the pin ${archive.sha256}; refusing it`,
      );
    }
    if (cached !== undefined && options.cacheDir !== undefined) {
      mkdirSync(options.cacheDir, { recursive: true });
      writeFileSync(cached, bytes);
    }
  }

  // Extract into a scratch directory; only the verified archive's own `node` leaves it.
  const scratch = mkdtempSync(join(tmpdir(), 'cc-connector-node-'));
  try {
    const archivePath = join(scratch, archive.file);
    writeFileSync(archivePath, bytes);
    // bsdtar (macOS, Windows 10+) reads both .tar.gz and .zip; Linux targets use .tar.gz.
    // Relative paths and the scratch dir as cwd: GNU tar reads "C:..." as a remote host.
    const tar = spawnSync(tarCommand(), ['-xf', archive.file], { cwd: scratch, encoding: 'utf8' });
    if (tar.status !== 0) {
      throw new Error(
        `cannot extract ${archive.file}: ${(tar.stderr ?? '').trim() || String(tar.error)}`,
      );
    }
    const root = archive.file.replace(/\.(tar\.gz|zip)$/, '');
    const windows = platform === 'win32';
    const source = windows ? join(scratch, root, 'node.exe') : join(scratch, root, 'bin', 'node');
    if (!existsSync(source)) {
      throw new Error(`${archive.file} has no ${windows ? 'node.exe' : 'bin/node'}`);
    }
    rmSync(options.destDir, { recursive: true, force: true });
    mkdirSync(options.destDir, { recursive: true });
    const binary = join(options.destDir, windows ? 'node.exe' : 'node');
    copyFileSync(source, binary);
    if (!windows) chmodSync(binary, 0o755);
    writeFileSync(`${binary}.sha256`, `${sha256(readFileSync(binary))}\n`);
    return { binary, archive: archive.file, fromCache };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
