# 0009. Connector run isolation

- **Status:** accepted
- **Date:** 2026-12-14
- **Task:** P0-05 (spike S2)
- **Closes:** OQ-04-07
- **Spec:** `04 §3` (`docs/design/04-platform.md:23`), `05 §10.2` (`docs/design/05-connectors.md:364`)

## Question

Can an Electron `utilityProcess` apply Node's permission-model flags
(`--permission`, `--allow-fs-read`, `--allow-fs-write`, `--allow-child-process`,
`--allow-worker`) to a connector run, so a run reaches only its own package and
run directory and cannot spawn processes or workers? If not, is the fallback — a
bundled Node binary run with `--permission` — needed, or is the design's third
option (static checks plus review) enough on its own?

## Method

A throwaway probe, committed under
[probe/](0009-connector-run-isolation/probe/), run on macOS (darwin-arm64) on
2026-12-14:

- Electron **45.2.3** (the version `apps/desktop` pins), which embeds Node
  **24.22.2**, launched through the repository's own `electron` devDependency.
- System Node **v22.18.0** as the control line.
- `probe-child.mjs` attempts, each in a try/catch: read a file inside an allowed
  directory, read and write files outside it, write inside it, spawn a child
  process (`node -e`), start a `worker_threads` Worker, and fetch a page from a
  loopback-only HTTP fixture server owned by the driver. A refusal is counted
  only when Node fails it with `ERR_ACCESS_DENIED`; any other error is kept
  verbatim, so a silently ignored flag and a real refusal cannot be confused.
  The child also reports `process.version`, `process.execArgv` as received, and
  `typeof process.permission`.
- Four flag sets, identical in every harness: no flags; `--permission` alone;
  `--permission` with `--allow-fs-read`/`--allow-fs-write` scoped to a fixture
  directory; that plus `--allow-child-process` and `--allow-worker`.
- Three harnesses, run by `run-probe.mjs`:
  1. `utilityProcess.fork(child, [], { execArgv: flags })` from a minimal
     Electron main — the design's connector-run process (04 §3).
  2. The Electron binary itself as plain Node (`ELECTRON_RUN_AS_NODE=1`) — the
     cheapest candidate for a "bundled Node".
  3. The system Node binary — the control proving each flag set bites when the
     permission model is actually in force.

Per-case output is in [results/](0009-connector-run-isolation/results/) (content as the probe
printed it; whitespace formatted by Prettier like every committed file).
Reproduce with `node docs/adr/0009-connector-run-isolation/probe/run-probe.mjs`.

## Result

1. **The flags arrive, and do nothing.** In the `utilityProcess`, every flag
   set appears verbatim in the child's `process.execArgv`, but
   `process.permission` is `undefined` in all four cases and every capability
   stays reachable: reads and writes outside the allowlist `ok`, child process
   `ok`, worker `ok`, loopback fetch `ok`. Electron's Node build has no
   permission model; the flags are silently ignored — no error, no warning, and
   the process starts normally.
2. **Electron-as-Node rejects the flag outright.** With `ELECTRON_RUN_AS_NODE=1`,
   both `--permission` and its older alias `--experimental-permission` exit 9
   with `bad option: --experimental-permission`. The Electron binary cannot be
   reused as the bundled Node; a real Node distribution binary is required.
3. **On the control line the same cases bite exactly as documented.** System
   Node v22.18.0 with the scoped set: `process.permission` present;
   `permission.has()` matches reality (allowed `true`, outside `false`); reads
   and writes outside the allowlist `denied`; child process and worker `denied`.
   Adding `--allow-child-process` and `--allow-worker` re-enables exactly those
   two, with the documented security warnings on stderr. With `--permission`
   alone the probe child cannot even load — Node refuses to read the script
   file itself — so restriction fails closed, not open.
4. **Network is never gated.** The loopback fetch succeeds in every case on
   every harness, including full `--permission` on the control line. The Node
   permission model covers fs, child processes, workers and WASI only; a
   connector run's network stays controlled by `ScopedHttp` (host allowlist,
   injected auth) and the static import ban (05 §12.3), not by flags.

## Decision

**A connector run is one bundled, pinned Node child process, started with
`--permission`; its fs access is scoped to the connector package and a fresh
per-run temporary directory, and child processes and workers are denied. The
bundled-Node fallback named in OQ-04-07 becomes the run process; an Electron
`utilityProcess` keeps core, the browser host and AI adapters, which are
trusted foundation code.**

Options and why:

- **utilityProcess with Node permission flags — impossible on this Electron
  line.** Electron 45.2.3's Node has no permission model: the flags are
  forwarded and silently ignored (result 1). Nothing to configure, and no error
  to catch; counting on the flags would have been a silent no-op.
- **utilityProcess with static checks plus review — rejected.** 05 §12.3's
  static checks run at install and in CI, and they are one-time and JS-level. A
  running connector could still read anything the user can read — the profile
  database, the store directory — because §12.3 bans filesystem _writes_ and
  dangerous imports, not fs reads. The bundled-Node fence closes that hole at
  run time, on every run, and its cost was already priced into the design as
  the named fallback.
- **Bundled Node with `--permission` — chosen.** The mechanism is proven on the
  control line (result 3), fails closed (a misconfigured allowlist stops the
  run from loading, visibly), and matches 04 §3's stated intent for the
  connector run: capability API only, least privilege. The binary is a pinned
  Node distribution build, sha256-verified like every other pinned engine CC
  ships (Playwright's Chromium, 04 §5.6, is the precedent), re-probed by the
  committed probe on every Node upgrade and in CI on all three OSes.

## Consequences

- 04 §3 (both the diagram and the process table) and 05 §10.2 rule 1 change with
  this PR: the connector run is a bundled Node child process with
  `--permission`, not a `utilityProcess`. The mermaid participants in 04 §3 and
  05 §10.1 change the same way.
- OQ-04-07 is settled: Electron `utilityProcess` cannot apply the flags; the
  bundled Node is adopted; static checks plus review remain as the layer
  underneath, not the only layer.
- P2-02 (connector SDK and host) owns the implementation: ship or download the
  pinned Node per OS (the ship-vs-download choice stays with that task; both
  paths pin and verify sha256), fork one run process with the decided flag
  set, replace the `utilityProcess` MessagePort with a stdio JSON-line channel,
  and keep the timeout and memory caps host-side where §10.2 already puts them.
  The allowlist must cover the run wrapper and the connector package directory;
  the probe's own lesson — with `--permission` alone the script cannot even be
  read — is the discipline to copy.
- P2-06 (`cc:test-connector`) gains an isolation criterion: a fixture run
  asserts the run process denies reads and writes outside its scope and any
  child process, reusing the committed probe cases.
- The static checks of 05 §12.3 stay unchanged and keep their own job,
  including the network controls the permission model does not provide
  (result 4). The browser host, guards G1–G8 and AI adapter processes are
  untouched: browser connectors already run elsewhere, and adapters are
  foundation code.
- Accepted limits, recorded so later work does not mistake them for coverage:
  the permission model does not gate network; a native module can bypass it the
  same way it bypasses every JS-level check, so registry review, staged
  activation and crash-loop disable remain the controls for that class; and the
  mechanism is per-run Node — the OS user can still read everything, which is
  the design's existing trust boundary.
- If a future Electron ships the permission model compiled in, a
  `utilityProcess` run process becomes possible again — result 1 shows the
  flags already flow through `execArgv` unchanged — and `run-probe.mjs` is the
  one-command re-check.

## Evidence

- Probe code: [probe/](0009-connector-run-isolation/probe/) —
  `run-probe.mjs` (driver), `probe-utility-main.mjs` (Electron main),
  `probe-child.mjs` (capability attempts), `cases.mjs` (flag sets),
  `worker-echo.mjs`.
- Raw output: [results/utility-process.json](0009-connector-run-isolation/results/utility-process.json),
  [results/electron-as-node.json](0009-connector-run-isolation/results/electron-as-node.json),
  [results/node.json](0009-connector-run-isolation/results/node.json) — one
  entry per case, with `execArgv` as received, every attempt classified, exit
  codes and stderr.
- Environment of the run: macOS darwin-arm64; Electron 45.2.3 (Node 24.22.2
  embedded); system Node v22.18.0; repository pnpm workspace as pinned by
  `pnpm-lock.yaml`.
- Upstream documentation: Node's [permission model](https://nodejs.org/api/permissions.html#permission-model)
  (scopes covered: fs, child, worker, WASI — no network), Electron's
  [`utilityProcess.fork`](https://www.electronjs.org/docs/latest/api/utility-process)
  (`execArgv` passes Node CLI flags through).
