# ADR 0009 spike material (P0-07, S4 Google Calendar round trip)

All material here runs offline. No Google account, OAuth client or credential is used or
needed for the automated suite.

- [ADR 0009](../0009-google-calendar-round-trip.md): question, method, result, decision,
  consequences, owner manual live check and evidence.
- [measurements.md](measurements.md): request counts, quota arithmetic, test matrix and
  upstream documentation checked on 2026-12-14.
- [prototype/types.ts](prototype/types.ts): spike-local `calendar@1` (02 §9.1) and HTTP types.
- [prototype/provider.ts](prototype/provider.ts): Google Calendar provider prototype
  (`upsert_event`, `delete_event`, `list_events`, `list_calendars`, `changes` sync with
  `syncToken`, 410 recovery and bounded-window polling for comparison).
- [prototype/oauth.ts](prototype/oauth.ts): host-side BYO Desktop OAuth client (PKCE S256,
  `127.0.0.1` ephemeral-port loopback listener with Host/state checks, code exchange and
  refresh).
- [prototype/fake-google.ts](prototype/fake-google.ts): stateful fake of Google Calendar v3
  and the Google OAuth endpoints, usable in memory or over loopback HTTP via
  `startFixtureServer`.
- [fixtures/round-trip.json](fixtures/round-trip.json): synthetic recorded HTTP exchanges for
  one reference-scenario instance (`ser_ceo_weekly` / `mtg_m0042`).
- [prototype/live-check.ts](prototype/live-check.ts): manual, owner-run live check (refuses
  `CI=true`, prompts locally without storing credentials; steps in ADR 0009).

## Run

```sh
pnpm exec vitest run --project unit scripts/test/gcal-spike.test.ts
```

The 17 tests run inside the workspace's normal network block (`packages/test-kit/src/setup.ts`)
and open listening sockets only on `127.0.0.1` with OS-assigned ports (C-08-05, AC-08-01).
P2-02 and P2-07 port the prototype into `@cc/connector-host` and the `google-calendar`
connector in `cc-connectors`.
