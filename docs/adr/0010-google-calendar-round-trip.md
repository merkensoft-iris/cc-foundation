# 0010. S4 Google Calendar round trip: extended properties, sync tokens and BYO loopback OAuth

- **Status:** accepted
- **Date:** 2026-12-14
- **Task:** P0-07 (spike S4, scout)
- **Closes:** OQ-02-07 for Google Calendar (private extended properties and `syncToken` confirmed
  for Google Calendar; Microsoft Graph and CalDAV remain open for P5-07)
- **Spec:** [09 §5](../design/09-build-plan.md) row P0-07 and §15 (C-09-01); rests on
  [02 §9.1–§9.4](../design/02-rhythm-and-calendar.md#9-calendar-integration) (C-02-01),
  [05 §5–§8](../design/05-connectors.md#5-manifest), §10.2 and §13,
  [04 §3 and §9](../design/04-platform.md#9-storage-secrets-and-data-location); amends the
  `google-calendar` manifest example and `oauth2` notes in 05 §5 and §7 (see Consequences)

## Question

Can `google-calendar` implement `calendar@1` (02 §9.1) on Google Calendar API v3 so that:

1. CC-owned events carry the private ownership marker `cc_ws`, `cc_series`, `cc_instance` and
   `cc_rev`, and can be looked up by property without touching any other event (C-02-01)?
2. `changes` detects creates, moves (including moves out of the sync window) and deletions
   reliably — with sync tokens or polling — including Google's stripped deletion tombstones?
3. Writes are idempotent on `cc_instance` and conditional on `etag` (`ifMatch`)?
4. A bring-your-own Google **Desktop** OAuth client signs in through the system browser with a
   `127.0.0.1` loopback redirect and PKCE (05 §7, RFC 8252, RFC 7636), without exposing tokens
   to connector code or forcing a weekly re-consent?

## Method

- **Host and toolchain:** macOS (arm64), Node 26.13.0 (`.node-version`), pnpm 12.18.0,
  TypeScript 6.0.3 (`strict`, `exactOptionalPropertyTypes`, `erasableSyntaxOnly`), Vitest 5.1.0.
  No new runtime dependency; only `node:crypto`, `node:http` and `fetch`.
- **Upstream documentation:** Google's Calendar v3 reference and guides, OAuth 2.0 desktop and
  consent-screen documentation, and RFC 8252 / RFC 7636, read on 2026-12-14 (page revision dates
  in [measurements.md](0010-google-calendar-round-trip/measurements.md#upstream-sources-checked-2026-12-14)).
  Where two Google pages disagree, the design avoids depending on the ambiguous behaviour and
  the live check confirms it.
- **Offline prototype and fixtures** (in
  [0010-google-calendar-round-trip/](0010-google-calendar-round-trip/)):
  - `prototype/provider.ts`: `calendar@1` provider over an injected HTTP client.
  - `prototype/oauth.ts`: host-side PKCE S256, `127.0.0.1` ephemeral-port loopback listener,
    authorization-code exchange and refresh.
  - `prototype/fake-google.ts`: stateful fake of Calendar v3 and the OAuth endpoints, run both
    in memory and on a real loopback HTTP server (`startFixtureServer`, OS-assigned port). It
    enforces the documented Google rules: `syncToken` parameter incompatibilities (HTTP 400),
    `showDeleted=false` rejection with `syncToken`, `nextSyncToken` only on the last page,
    stripped tombstones (`id` only), extended-property limits (44-char keys dropped, 1024-char
    values truncated), `PUT` dropping omitted extended properties, `If-Match` (412), scope
    checks per endpoint, PKCE S256 verification, single-use codes and `invalid_grant`.
  - `fixtures/round-trip.json`: eight synthetic recorded HTTP exchanges for the reference
    scenario (`ser_ceo_weekly` / `mtg_m0042`), replayed offline.
  - `prototype/live-check.ts`: manual, human-only live check for the owner (refuses `CI=true`,
    prompts for client credentials on the local terminal without storing them).
- **Automated suite:** `scripts/test/gcal-spike.test.ts` (17 tests) runs inside `pnpm test`
  under the workspace network guard (`AC-08-01`, `C-08-05`). It caught two bugs in the first
  prototype pass: an unseen create-then-delete between syncs has a stripped tombstone that is
  not in the previous cursor's `knownCcIds` (fixed with a binding-level `ownedEventIds` map plus
  a `GET /events/{id}` fallback), and undici `fetch` silently drops a caller-set `Host` header,
  so the DNS-rebinding probe uses `node:http.request`.

## Result

All 17 offline tests pass (`measurements.md` has the per-test matrix and request counts).

1. **Private extended properties work as the ownership marker (02 §9.1 rule 2).**
   `extendedProperties.private` is scoped to the event's copy on that `(calendarId, eventId)`;
   it is not shared with attendees' calendar copies and is not shown in the Calendar UI.
   Google silently drops keys longer than 44 characters and truncates values longer than 1024
   characters, with at most 300 properties totalling 32 kB. `cc_ws` as a 64-character lowercase
   hex SHA-256 of the workspace ID, `cc_series` and `cc_instance` as CC record IDs, and `cc_rev`
   as a decimal string fit comfortably and contain no `=` or URL-reserved characters.
2. **Lookup by property must not use a time window, and must not rely on repeated filters.**
   `GET /calendar/v3/calendars/{id}/events?privateExtendedProperty=cc_instance=<id>` finds an
   event even after the user dragged it months outside the 13-week horizon, so `upsert_event`
   updates it instead of creating a duplicate. Google's `Events: list` reference says repeated
   `privateExtendedProperty` constraints are AND'ed, while the `Extended properties` guide says
   they are OR'ed; the provider therefore sends one filter and verifies `cc_ws === workspaceHash`
   client-side. Events with no marker or another workspace's marker are never returned by
   `ccOwnedOnly` reads, updated or deleted (C-02-01).
3. **Writes are idempotent, and `PUT` beats `PATCH` — but wipes omitted properties.**
   Repeating `upsert_event` with unchanged fields returns `no-op` with zero write calls
   (AC-05-04). A user edit in Google Calendar bumps `etag`, so a write carrying a stale
   `ifMatch` fails with HTTP 412 (`E_PRECONDITION`) and re-reading reconciles (02 §9.1 rule 4).
   `events.patch` consumes **3 quota units** against **1** for `events.update`, and Google's own
   reference recommends `get` followed by `update`. However, `PUT` **deletes any extended
   property omitted from the body**, so `upsert_event` must always re-send the full private map
   (preserving unrelated keys on the same calendar copy). Every write passes `sendUpdates=none`
   and writes at most 5 popup reminders (0–40320 minutes).
4. **`syncToken` detects creates, moves and deletes in one request per calendar; polling does not.**
   - `syncToken` **cannot** be combined with `privateExtendedProperty`, `sharedExtendedProperty`,
     `q`, `timeMin`, `timeMax`, `updatedMin`, `iCalUID`, `orderBy`, or `showDeleted=false`
     (HTTP 400). Initial sync filters by `cc_ws` with `showDeleted=true`; incremental sync sends
     only `syncToken` (plus `maxResults`/`pageToken`) and filters client-side by `cc_ws`.
   - `nextSyncToken` appears **only on the last page**; storing it from an earlier page loses
     changes.
   - Incremental sync returns each changed event once at its latest state. Deleted events are
     `status: 'cancelled'` tombstones where **only `id` is guaranteed**. Relying on
     `extendedProperties` on a tombstone misses deletions (the bug the spike test caught).
     Keeping `eventId → ccInstanceId` in binding state (`ctx.state`: ~100 horizon instances is
     ~8 KB, inside the 64 KB limit of 05 §6) resolves tombstones with zero extra calls; for an
     unseen tombstone (created and deleted by another client between syncs), one
     `GET /events/{id}` on the organizer's calendar still exposes `extendedProperties` for
     restore, and non-CC tombstones are ignored.
   - An expired or invalidated `syncToken` returns **410 Gone**; clearing the cursor and doing a
     full resync in the same run recovers cleanly.
   - Bounded-window polling (`timeMin`/`timeMax` + `updatedMin` + `privateExtendedProperty`)
     missed a deletion after the event was moved out of the window, and catching such deletions
     without `syncToken` requires extra `GET`s for every known out-of-window ID. Google also
     labels `updatedMin`/`modifiedSince` legacy and error-prone. Over 96 idle 15-minute cycles,
     `syncToken` used 96 requests for one calendar (384/day for four calendars, against Standard
     Tier limits of 600 requests/min/user/project and 10,000 requests/min/project).
5. **BYO Desktop OAuth with loopback + PKCE works with host-owned token handling.**
   - PKCE S256 (`code_verifier` from 32 random bytes, 43 base64url chars; SHA-256 challenge) was
     verified end to end over real loopback HTTP: consent redirect → `127.0.0.1:<port>/callback`
     → code exchange → API call → refresh.
   - The loopback listener binds `127.0.0.1` on port 0 (never `0.0.0.0` or `localhost`, RFC 8252
     §8.3), checks `Host: 127.0.0.1:<port>` (blocks DNS rebinding), `/callback`, and a
     timing-safe `state`, and closes after the first valid callback, denial, or timeout. Wrong
     `Host`, path or `state` get 403/404/400 without consuming the pending sign-in.
   - `access_type=offline` and `prompt=consent` are needed so re-consent also returns a refresh
     token. Google Desktop clients are issued a `client_secret`, which RFC 8252 treats as public
     and Google's token endpoint marks optional; CC accepts and stores it with the client ID.
   - Granular consent can omit optional scopes: the token response's `scope` must be checked.
     `invalid_grant` on **refresh** maps to `E_AUTH_EXPIRED` (binding health `auth_expired`);
     `invalid_grant` during **code exchange** (bad verifier or replayed code) maps to
     `E_FORBIDDEN`.
   - **The manifest's scope list in 05 §5 was incomplete.** `calendar.events` alone authorises
     `events.list`/`insert`/`update`/`patch`/`delete` (including `calendarId=primary`), but gets
     **403** on `calendarList.list` (`list_calendars`) and `calendars.insert` (`create_calendar`).
     `calendar.readonly` covers both `calendarList.list` and conflict flagging; `calendar.calendars`
     covers `create_calendar`.
   - **7-day token expiry is avoidable without Google verification.** Google's current Audience
     settings offer a **Personal** user type (one Google Account, irreversible once chosen): no
     verification, no unverified-app screen, no user cap and no 7-day expiry. On an **External**
     project, **Testing** expires refresh tokens after 7 days; switching to **In production**
     stops the 7-day expiry (unverified sensitive scopes such as Calendar show the
     unverified-app warning and carry a 100-new-user lifetime cap, which a single-owner BYO
     client never reaches). **Internal** works for members of one Workspace organisation.
   - **Live acceptance on a real calendar was not run:** creating a Google test account, Cloud
     project, OAuth client and tokens belongs to the owner (see the manual check below).

## Decision

1. **Ownership marker: `extendedProperties.private`** with exactly these keys:
   - `cc_ws`: 64-character lowercase hex SHA-256 of the workspace ID (never the raw ID);
   - `cc_series`: `MeetingSeries.id`;
   - `cc_instance`: `MeetingInstance.id`;
   - `cc_rev`: `String(ccRev)`, a non-negative integer incremented on every CC-owned change.

   Values must match `^[A-Za-z0-9_-]+$` for IDs and `^[0-9a-f]{64}$` for `cc_ws`; keys ≤ 44
   chars, values ≤ 1024 chars, ≤ 300 properties and ≤ 32 kB are validated client-side before
   sending (`E_INVARIANT`). `shared` extended properties, `iCalUID` and client-chosen Google
   event IDs are not used (Google-generated IDs plus `cc_instance` lookup are sufficient).

2. **Lookup and writes:**
   - `upsert_event` looks up `privateExtendedProperty=cc_instance=<id>` with **no** `timeMin` or
     `timeMax`, then verifies `cc_ws` client-side. Absent → `POST`; identical CC fields →
     `no-op` (no write); changed → `PUT` with `If-Match`, `sendUpdates=none` and the full merged
     `extendedProperties.private` map (never `PATCH`, and never a bare `PUT`).
   - `delete_event` looks up the same way, refuses unless `cc_ws === workspaceHash`, and sends
     `DELETE` with `If-Match` and `sendUpdates=none`. Missing or already deleted → `no-op`;
     HTTP 412 → `E_PRECONDITION`.
3. **Change detection: `syncToken` primary, bounded-window polling fallback only.**
   - Cursor in `ctx.state`: `{ v: 1, syncToken, knownCcIds }`, alongside a binding-level
     `ownedEventIds` (`eventId → ccInstanceId`) map updated on every write and sync.
   - Initial sync (and recovery from **410**): `GET .../events?privateExtendedProperty=cc_ws=<hash>&showDeleted=true&maxResults=250`,
     following `pageToken` to the last page before persisting `nextSyncToken`.
   - Incremental sync: `GET .../events?syncToken=<token>&maxResults=250` with no other filters;
     filter live events client-side by `cc_ws`; resolve `cancelled` tombstones through
     `knownCcIds`/`ownedEventIds`, falling back to one `GET /events/{id}` for an unknown stripped
     tombstone; ignore non-CC tombstones.
   - Bounded-window `updatedMin` polling remains only as a diagnostic/fallback mechanism, never
     the primary sync. Push notifications (`events.watch`) are not used in v1 because they
     require a public HTTPS callback endpoint that a local-first desktop app does not have.
4. **BYO Desktop OAuth lives in Electron main / Connector Host (P2-03), never in connector code:**
   - Application type **Desktop app**; PKCE **S256** always; system browser via
     `shell.openExternal` (never an embedded `BrowserWindow`, which Google rejects with
     `disallowed_useragent`).
   - Loopback listener on `http://127.0.0.1:<ephemeral>/callback` only, with strict `Host`,
     path and `state` checks, single-use lifetime (≤ 5 minutes), and an HTML "close this tab"
     response. This listener and the calls to `accounts.google.com` / `oauth2.googleapis.com`
     are the host's, so the connector manifest's `permissions.network.hosts` stays
     `["www.googleapis.com"]` and `ScopedHttp` keeps rejecting plain HTTP.
   - Tokens are stored as `safeStorage` SecretRefs (04 §9); the host injects
     `Authorization: Bearer <access>` and refreshes before expiry. Granted scopes are checked
     against the manifest's required scopes on every exchange and refresh.
5. **Scopes (amending the 05 §5 example):**
   - Required: `https://www.googleapis.com/auth/calendar.events` — read/write events on all
     calendars, including `calendarId=primary`.
   - Optional: `https://www.googleapis.com/auth/calendar.readonly` — `list_calendars` via
     `calendarList.list` **and** conflict flagging (02 §9.4). If declined, the binding uses
     `"primary"` or a manually entered calendar ID and disables conflict flags.
   - Optional: `https://www.googleapis.com/auth/calendar.calendars` — `create_calendar` via
     `calendars.insert`, requested when the user picks "create a Command Center calendar".
6. **Consent-screen guide (amending the 05 §7 note):** recommend **Personal** user type for a new
   single-account project (no verification, no warning screen, no 7-day expiry; warn that the
   choice is irreversible and locked to that one Google Account), **Internal** for a Workspace
   organisation, or **External → Publish to In production** (no 7-day expiry; unverified-app
   warning with a 100-user cap). Never leave a real binding in External **Testing**, where
   refresh tokens expire every 7 days.

**Not chosen:**

- _Polling a bounded window as the primary sync:_ misses out-of-window moves/deletions unless
  paired with per-ID fetches, and is legacy per Google's sync guide.
- _Relying on `extendedProperties` on deletion tombstones:_ Google guarantees only `id`.
- _Relying on repeated `privateExtendedProperty` filters:_ Google's two reference pages disagree
  on AND vs OR semantics.
- _`PATCH` for updates:_ costs 3 quota units vs 1 for `PUT`, and CC already writes all of its
  owned fields together.
- _Custom URI scheme (`commandcenter://`) or OOB copy-paste for OAuth:_ OOB is deprecated by
  Google; RFC 8252 recommends loopback IP redirects over private-use schemes for desktop apps,
  and `commandcenter://` stays for in-app deep links (04 §10).
- _`events.watch` push notifications in v1:_ needs a publicly reachable HTTPS endpoint.
- _Publisher-registered client in v1:_ unchanged (OQ-05-01 stays closed by default: BYO only).

## Consequences

**Gains.** P2-07 has a verified `calendar@1` design for Google Calendar with offline fixture
tests already in CI. Moves made in Google Calendar — including drags outside the horizon and
deletions — reach the rhythm engine within one 15-minute sync, and CC never edits or deletes
another workspace's or a hand-made event.

**Costs and risks accepted.**

1. **Live acceptance is still pending on the owner.** The offline suite proves the protocol
   behaviour against a fake and recorded exchanges, not against Google's production servers.
   The owner must run the manual check below with a Google test account and Desktop OAuth
   client before Gate P2 (C-09-01, C-09-03).
2. **`ctx.state` budget:** `ownedEventIds` plus the sync token must stay under 64 KB per binding
   (05 §6). At ~100 horizon instances per calendar (~80 bytes per entry) it uses ~8 KB; a
   binding watching several very large calendars should prune entries once the core has
   recorded the deletion.
3. **Batch writes to one calendar** can hit Google's per-calendar operational limits during
   initial onboarding; P2-07 serialises writes per calendar with jittered backoff (05 §10.2).
4. **Unverified sensitive scopes on an External BYO client** show Google's unverified-app
   warning; Personal, Internal or published External mode avoids 7-day token expiry. Restricted
   scopes (e.g. Gmail) in the same Cloud project still require Google verification on External
   apps, which is outside P2-07.

**Design documents updated in this PR:**

- [05 §5](../design/05-connectors.md#5-manifest): `google-calendar` manifest example gains the
  optional `calendar.calendars` scope and the corrected reason for `calendar.readonly`.
- [05 §7](../design/05-connectors.md#7-authentication-methods): `oauth2` row and BYO rules state
  that the loopback listener and token endpoint run in main/the host, and that Personal,
  Internal or In-production consent screens avoid the 7-day Testing expiry.
- [02 §9.1](../design/02-rhythm-and-calendar.md#91-providers) rule 3: notes that Google's
  `syncToken` cannot carry `privateExtendedProperty`, so the connector filters by `cc_ws`
  client-side and tracks known CC event IDs for stripped tombstones; OQ-02-07 records that
  Google Calendar is settled by this ADR.

**Follow-up tasks:**

1. **P2-03:** implement `startLoopbackListener`, PKCE S256, code exchange and refresh in
   `@cc/connector-host` / main using `safeStorage`, with the tests from
   `scripts/test/gcal-spike.test.ts` ported to `packages/connector-host/test/`.
2. **P2-07:** port `prototype/provider.ts` into `cc-connectors/connectors/google-calendar`,
   declare the `calendar@1` contract in `@cc/connector-sdk` (02 §9.1), and run the
   provider-neutral reconciliation suite (AC-02-03, AC-02-04, AC-02-10, AC-05-04) plus the
   live check (`pnpm cc:test-connector google-calendar --live --binding <label>`).

## Manual live acceptance check (owner only)

**Why this is needed:** P0-07's acceptance requires create, move and delete to be detected on a
real test calendar. Creating a Google test account, a Cloud project, an OAuth client and
consent tokens is owner-only; no agent creates accounts, clients or tokens or handles
credentials (05 §13 item 8; repository rule 9).

**What the owner must provide (never committed or pasted into chat):**

1. A Google account to test with (a synthetic test account, or the owner's own account used
   only with a dedicated synthetic test calendar).
2. A Google Cloud project with **Google Calendar API** enabled
   ([console.cloud.google.com/apis/library/calendar-json.googleapis.com](https://console.cloud.google.com/apis/library/calendar-json.googleapis.com)).
3. An OAuth consent screen / Google Auth Platform **Audience** configured as **Personal**
   (recommended for a new single-account project; irreversible and locked to that Google
   Account) or **External → In production** (or **Internal** on a Workspace organisation).
   Add the scopes `.../auth/calendar.events` and `.../auth/calendar.readonly` under Data access.
4. An **OAuth client** of application type **Desktop app**
   ([console.cloud.google.com/auth/clients](https://console.cloud.google.com/auth/clients)):
   copy its **Client ID** and **Client secret**. No redirect URI needs to be registered —
   Google accepts any `http://127.0.0.1:<port>/callback` port for Desktop clients.
5. A writable test calendar in Google Calendar (for example `CC Spike Test`), containing no
   real meetings.

**Steps (on the owner's machine, from this branch, with `pnpm install` done):**

1. Run:
   ```sh
   node docs/adr/0010-google-calendar-round-trip/prototype/live-check.ts
   ```
   (The script exits immediately if `CI` is set. Client ID and secret are read on the local
   terminal with the secret hidden, kept in memory only, and never written to disk or logged.)
2. Paste the Desktop **Client ID**, then the **Client secret** at the hidden prompt.
3. The system browser opens Google's consent page. If Google shows "Google hasn't verified
   this app" (External unverified app), choose **Advanced → Go to … (unsafe)** — expected for
   your own unverified client — and allow both Calendar scopes.
4. Back in the terminal, pick the writable test calendar (for example `CC Spike Test`) by number.
5. The script creates two baseline events, takes an initial `syncToken`, creates a third event,
   and prints `PASS 1/3: create detected.`
6. When prompted, open Google Calendar in the browser, drag **`[CC] Spike check 1`** to a new
   time on the same calendar, save, and press **Enter** in the terminal. Expect
   `PASS 2/3: move detected (new start …)`.
7. When prompted, delete **`[CC] Spike check 2`** in Google Calendar (move to bin), and press
   **Enter** in the terminal. Expect `PASS 3/3: delete detected.`
8. The script refreshes the access token, prints
   `LIVE CHECK PASS: create, move and delete detected; refresh token works.`, and deletes its
   remaining test events. Check Google Calendar's bin if you also want to purge the deleted
   synthetic event.
9. Optional negative check: revoke the app's access at
   [myaccount.google.com/permissions](https://myaccount.google.com/permissions) and re-run step 1;
   sign-in must succeed cleanly through a fresh consent. (In P2-03, an expired refresh token
   without re-consent must surface binding health `auth_expired`.)

Once P2-07 lands, the same acceptance runs through the connector test harness with
`pnpm cc:test-connector google-calendar --live --binding <label>`, entering the client and
tokens in the app's binding dialog (stored by `safeStorage`).

## Evidence

- [0010-google-calendar-round-trip/measurements.md](0010-google-calendar-round-trip/measurements.md):
  per-test matrix, request counts, quota arithmetic and all upstream URLs with revision dates.
- [0010-google-calendar-round-trip/README.md](0010-google-calendar-round-trip/README.md): file
  map and the offline command (`pnpm exec vitest run --project unit scripts/test/gcal-spike.test.ts`).
- `scripts/test/gcal-spike.test.ts` and
  [0010-google-calendar-round-trip/prototype/](0010-google-calendar-round-trip/prototype/) in
  this PR; live-check output to be attached by the owner in the P2-07 / Gate P2 record.
- Upstream: [Events: list](https://developers.google.com/workspace/calendar/api/v3/reference/events/list?hl=en),
  [Synchronize resources](https://developers.google.com/workspace/calendar/api/guides/sync?hl=en),
  [Extended properties](https://developers.google.com/workspace/calendar/api/guides/extended-properties?hl=en),
  [Versioned resources (ETags)](https://developers.google.com/workspace/calendar/api/guides/version-resources?hl=en),
  [Calendar scopes](https://developers.google.com/workspace/calendar/api/auth?hl=en),
  [Calendar quotas](https://developers.google.com/workspace/calendar/api/guides/quota?hl=en),
  [OAuth 2.0 for Desktop Apps](https://developers.google.com/identity/protocols/oauth2/native-app?hl=en),
  [Manage App Audience](https://support.google.com/cloud/answer/15549945?hl=en),
  [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252.html) and
  [RFC 7636](https://www.rfc-editor.org/rfc/rfc7636.html).
