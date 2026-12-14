/**
 * Manual, owner-run live acceptance check for ADR 0009 (05 §13 item 8). Never run in CI.
 *
 *   node docs/adr/0009-google-calendar-round-trip/prototype/live-check.ts
 *
 * Prompts for a BYO Desktop OAuth client's ID and secret on the local terminal (never
 * written to disk, logged or passed to an agent), opens the system browser for consent,
 * then proves create, move and delete detection on a calendar the owner chooses.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { createGoogleCalendarProvider } from './provider.ts';
import {
  buildAuthorizationUrl,
  createPkcePair,
  exchangeAuthorizationCode,
  refreshAccessToken,
  startLoopbackListener,
} from './oauth.ts';
import type { HttpClient } from './types.ts';

const SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.readonly',
];

function openBrowser(url: string): void {
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]];
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {
    stdout.write(`Open this URL in your browser:\n${url}\n`);
  });
  child.unref();
}

function authedFetch(getAccessToken: () => string): HttpClient {
  return async (req) => {
    const url = new URL(req.url);
    for (const [key, value] of Object.entries(req.query ?? {})) {
      for (const one of Array.isArray(value) ? value : [value]) url.searchParams.append(key, one);
    }
    const headers = new Headers(req.headers);
    headers.set('authorization', `Bearer ${getAccessToken()}`);
    let body = req.body;
    if (req.json !== undefined) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(req.json);
    }
    const res = await fetch(url, {
      method: req.method,
      headers,
      ...(body === undefined ? {} : { body }),
    });
    const text = await res.text();
    return {
      status: res.status,
      headers: Object.fromEntries(res.headers),
      json: () => Promise.resolve(text === '' ? undefined : JSON.parse(text)),
      text: () => Promise.resolve(text),
    };
  };
}

async function promptHidden(
  rl: ReturnType<typeof createInterface>,
  question: string,
): Promise<string> {
  const mutable = rl as unknown as { _writeToOutput(text: string): void };
  const original = mutable._writeToOutput.bind(rl);
  let muted = false;
  mutable._writeToOutput = (text: string) => {
    if (!muted || text.includes(question)) original(text);
    else original('*');
  };
  muted = true;
  try {
    return (await rl.question(question)).trim();
  } finally {
    muted = false;
    mutable._writeToOutput = original;
    stdout.write('\n');
  }
}

async function waitForEnter(rl: ReturnType<typeof createInterface>, text: string): Promise<void> {
  await rl.question(`${text}\nPress Enter when done... `);
}

async function main(): Promise<void> {
  if (
    process.env['CI'] !== undefined &&
    process.env['CI'] !== '' &&
    process.env['CI'] !== 'false'
  ) {
    throw new Error('Live connector checks are refused when CI is set (05 §13 item 8).');
  }
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    stdout.write('Command Center ADR 0009 live check (synthetic test calendar only).\n');
    const clientId = await rl.question('Desktop OAuth client ID: ');
    const clientSecret = await promptHidden(rl, 'Desktop OAuth client secret (hidden): ');
    const client = { clientId: clientId.trim(), ...(clientSecret === '' ? {} : { clientSecret }) };

    const state = randomBytes(32).toString('base64url');
    const pkce = createPkcePair((size) => randomBytes(size));
    const listener = await startLoopbackListener({ expectedState: state });
    const authUrl = buildAuthorizationUrl({
      clientId: client.clientId,
      redirectUri: listener.redirectUri,
      scopes: SCOPES,
      state,
      codeChallenge: pkce.codeChallenge,
    });
    stdout.write('Opening Google consent in your system browser...\n');
    openBrowser(authUrl);
    const { code, redirectUri } = await listener.code;
    const anonymousHttp = authedFetch(() => '');
    let tokens = await exchangeAuthorizationCode(anonymousHttp, {
      client,
      code,
      codeVerifier: pkce.codeVerifier,
      redirectUri,
      requiredScopes: [SCOPES[0] ?? ''],
    });
    stdout.write('Signed in; tokens held in memory only.\n');

    const http = authedFetch(() => tokens.accessToken);
    const workspaceHash = randomBytes(32).toString('hex');
    const provider = createGoogleCalendarProvider(http, { workspaceHash });
    const calendars = await provider.listCalendars();
    calendars.forEach((cal, index) => {
      stdout.write(
        `  ${String(index + 1)}. ${cal.name} (${cal.id})${cal.writable ? '' : ' [read-only]'}\n`,
      );
    });
    const choice = Number(await rl.question('Pick a writable test calendar number: '));
    const calendar = calendars[choice - 1];
    if (calendar === undefined || !calendar.writable)
      throw new Error('A writable test calendar is required.');

    const base = {
      calendarId: calendar.id,
      ccSeriesId: 'ser_spike_live',
      ccWorkspaceHash: workspaceHash,
      ccRev: 1,
      description: 'Synthetic ADR 0009 live check event',
      start: { dateTime: '2027-01-15T10:00:00+05:30', timeZone: 'Asia/Kolkata' },
      end: { dateTime: '2027-01-15T10:30:00+05:30', timeZone: 'Asia/Kolkata' },
      busy: true as const,
      reminderMinutes: [10],
    };
    try {
      const first = await provider.upsertEvent({
        ...base,
        ccInstanceId: 'mtg_spike_1',
        summary: '[CC] Spike check 1',
      });
      const second = await provider.upsertEvent({
        ...base,
        ccInstanceId: 'mtg_spike_2',
        summary: '[CC] Spike check 2',
      });
      const initial = await provider.syncChanges({ calendarId: calendar.id, cursor: null });
      let cursor = initial.cursor;

      const third = await provider.upsertEvent({
        ...base,
        ccInstanceId: 'mtg_spike_3',
        summary: '[CC] Spike check 3 (created after baseline)',
      });
      let step = await provider.syncChanges({ calendarId: calendar.id, cursor });
      cursor = step.cursor;
      if (!step.events.some((event) => event.eventId === third.eventId && !event.deleted)) {
        throw new Error('FAIL: create was not detected');
      }
      stdout.write('PASS 1/3: create detected.\n');

      await waitForEnter(
        rl,
        `In Google Calendar on "${calendar.name}", drag "[CC] Spike check 1" to a new time (keep the same calendar).`,
      );
      step = await provider.syncChanges({ calendarId: calendar.id, cursor });
      cursor = step.cursor;
      const moved = step.events.find(
        (event) =>
          event.eventId === first.eventId &&
          !event.deleted &&
          event.start.dateTime !== base.start.dateTime,
      );
      if (moved === undefined) throw new Error('FAIL: move was not detected');
      stdout.write(`PASS 2/3: move detected (new start ${moved.start.dateTime}).\n`);

      await waitForEnter(rl, 'In Google Calendar, delete "[CC] Spike check 2".');
      step = await provider.syncChanges({ calendarId: calendar.id, cursor });
      const tombstone = step.events.find(
        (event) => event.eventId === second.eventId && event.deleted,
      );
      if (tombstone === undefined) throw new Error('FAIL: delete was not detected');
      stdout.write('PASS 3/3: delete detected.\n');

      tokens = await refreshAccessToken(anonymousHttp, {
        client,
        refreshToken: tokens.refreshToken,
        requiredScopes: [SCOPES[0] ?? ''],
      });
      stdout.write('LIVE CHECK PASS: create, move and delete detected; refresh token works.\n');
    } finally {
      for (const ccInstanceId of ['mtg_spike_1', 'mtg_spike_2', 'mtg_spike_3']) {
        await provider
          .deleteEvent({ calendarId: calendar.id, ccInstanceId })
          .catch(() => undefined);
      }
      stdout.write('Cleaned up spike events.\n');
    }
  } finally {
    rl.close();
  }
}

await main();
