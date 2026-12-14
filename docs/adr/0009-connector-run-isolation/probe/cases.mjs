/**
 * Shared probe case list for the S2 connector-run-isolation spike (ADR 0009).
 *
 * Each case is one Node flag set applied to the same capability probe
 * (probe-child.mjs). The child reports what it could actually reach; the
 * harnesses (Electron utilityProcess, the Electron binary run as plain Node,
 * the system Node) only differ in how the child is launched.
 *
 * The design question (docs/design/04-platform.md OQ-04-07,
 * 05-connectors.md §10.2 rule 1) is which of these flags take effect where.
 */

/**
 * @param {{ readDirs: string[], writeDirs: string[] }} fixtures directories
 *   the scoped cases allow for fs read/write. Callers must list every
 *   directory the probe itself loads from: with the permission model in
 *   force, Node refuses to read the probe script before it ever runs when
 *   its own directory is not allowlisted.
 * @returns {{ name: string, flags: string[] }[]}
 */
export function buildCases({ readDirs, writeDirs }) {
  const scoped = [
    ...readDirs.map((dir) => `--allow-fs-read=${dir}`),
    ...writeDirs.map((dir) => `--allow-fs-write=${dir}`),
  ];
  return [
    {
      name: 'no-flags',
      flags: [],
    },
    {
      name: 'permission-only',
      flags: ['--permission'],
    },
    {
      name: 'permission-scoped-fs',
      flags: ['--permission', ...scoped],
    },
    {
      name: 'permission-scoped-fs-child-worker',
      flags: ['--permission', ...scoped, '--allow-child-process', '--allow-worker'],
    },
  ];
}

/** Node spells the permission flag `--permission` since v21; older lines need
 * `--experimental-permission`. The driver tries the primary spelling and falls
 * back to the alias, recording which one parsed. */
export const PERMISSION_FLAG_ALIASES = ['--permission', '--experimental-permission'];

/** Prefix the probe child prints its single result line with. */
export const RESULT_PREFIX = 'PROBE-RESULT ';
