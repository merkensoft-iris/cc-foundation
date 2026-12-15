/**
 * Standing approvals and pre-approved payloads (04 §7.4, C-04-07, C-04-11).
 *
 * - `write_external`: scope-based constraints (CC-owned calendar events, calendar ID, no
 *   attendees, destination, `maxPerDay`).
 * - `send_publish`: exact pre-approved payload hashes (rule 2), with the single scope-based
 *   exception of the ticket run (rule 5, C-04-11): `create_issue` on the `github` binding in
 *   the user's engine repository with exactly `["cc:request"]` and the `connector-request`
 *   template.
 * - `destructive`: only deleting CC-owned calendar events inside the calendar standing
 *   approval (rule 3, 02 §9.2).
 *
 * Calendar ownership is never read from a caller's claim (`ccOwned`, a raw workspace ID or a
 * caller-written `cc_ws`). The core supplies `workspaceHash` (SHA-256 of the workspace ID,
 * ADR 0010 decision 1) and `ccCalendarEvents` from its own `meeting_instances` and
 * `meeting_series.calendars` records; the calendar connector re-verifies
 * `extendedProperties.private.cc_ws === workspaceHash` on the fetched event (02 §9.3).
 */
import type { StandingApproval } from '@cc/schemas';

import type { BindingPolicyInfo, CcCalendarEvent, ConnectorActionInfo } from './types.js';

export interface ApprovalMatchInput {
  readonly approval: StandingApproval;
  readonly binding: BindingPolicyInfo;
  readonly action: ConnectorActionInfo;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly payloadHash: string;
  readonly nowMs: number;
  /** How many times this approval already allowed an action today. */
  readonly usedToday: number;
  /** 64-char lowercase hex SHA-256 of the workspace ID (ADR 0010 decision 1). */
  readonly workspaceHash?: string;
  /** Server-derived CC meeting instances and recorded event IDs (02 §9.1–§9.3). */
  readonly ccCalendarEvents?: readonly CcCalendarEvent[];
}

export interface GrantCheckInput {
  readonly connectorId: string;
  readonly action: string;
  readonly risk: StandingApproval['risk'];
  readonly constraints: StandingApproval['constraints'];
  readonly payloadHashes?: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
    ? value
    : undefined;
}

function sameStrings(actual: readonly string[] | undefined, expected: readonly string[]): boolean {
  if (actual === undefined || actual.length !== expected.length) return false;
  const sorted = [...actual].sort();
  return expected.every((entry, index) => sorted[index] === entry);
}

/**
 * Each constrained field has exactly one canonical key (`calendarId`, `repo`, `issueTemplate`,
 * `attendees`, `destination`). Alias keys (`repository`, `template`) or a nested `event`
 * object repeating a constrained key make it ambiguous which value the connector will read.
 */
function hasAmbiguousConstraintKeys(payload: Readonly<Record<string, unknown>>): boolean {
  if ('repository' in payload || 'template' in payload) return true;
  const nested = payload['event'];
  if (isRecord(nested)) {
    const repeated = [
      'calendarId',
      'attendees',
      'destination',
      'extendedProperties',
      'cc_ws',
      'ccOwned',
    ];
    if (repeated.some((key) => key in nested)) return true;
  }
  return false;
}

function hasNoAttendees(payload: Readonly<Record<string, unknown>>): boolean {
  const attendees = payload['attendees'];
  return attendees === undefined || (Array.isArray(attendees) && attendees.length === 0);
}

/**
 * The only input keys a `ccOwnedOnly` approval accepts, from `CalendarProvider` (02 §9.3).
 * Every other key, including aliases such as `id` or a nested `event`, could name a different
 * event to the connector than the one the ownership check looked at, so it never matches.
 * `eventId` is accepted only when it is an event ID CC recorded on the named instance.
 */
const CC_OWNED_INPUT_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  upsert_event: new Set([
    'calendarId',
    'ccInstanceId',
    'ccSeriesId',
    'ccWorkspaceHash',
    'ccRev',
    'eventId',
    'summary',
    'description',
    'start',
    'end',
    'busy',
    'reminderMinutes',
    'colour',
    'attendees',
    'ifMatch',
  ]),
  delete_event: new Set(['calendarId', 'ccInstanceId', 'eventId', 'ifMatch']),
};

function onlyCcOwnedInputKeys(action: string, payload: Readonly<Record<string, unknown>>): boolean {
  const allowed = CC_OWNED_INPUT_KEYS[action];
  return allowed !== undefined && Object.keys(payload).every((key) => allowed.has(key));
}

/**
 * Whether `upsert_event` or `delete_event` targets an event CC owns on `(binding, calendarId)`
 * according to the core's own meeting records (C-02-01, 02 §9.2 rule 5). For `upsert_event`,
 * `ccInstanceId` and `ccSeriesId` must name a materialised CC instance routed to that calendar
 * and `ccWorkspaceHash` must equal `workspaceHash`. For `delete_event`, `ccInstanceId` must
 * name such an instance, or `eventId` must be an external event ID CC already recorded on it.
 * The payload may use only the keys of `CC_OWNED_INPUT_KEYS`.
 */
export function isCcOwnedCalendarWrite(input: ApprovalMatchInput): boolean {
  const { binding, action, payload, workspaceHash, ccCalendarEvents } = input;
  const calendarId = payload['calendarId'];
  if (typeof calendarId !== 'string' || calendarId.length === 0) return false;
  if (!onlyCcOwnedInputKeys(action.name, payload)) return false;
  const known = (ccCalendarEvents ?? []).filter(
    (entry) => entry.bindingId === binding.bindingId && entry.calendarId === calendarId,
  );
  // A named external eventId must be one CC recorded on that same instance; a CC instance ID
  // never vouches for some other event on the calendar.
  const eventIdFits = (entry: CcCalendarEvent): boolean =>
    !('eventId' in payload) ||
    (typeof payload['eventId'] === 'string' && entry.eventIds.includes(payload['eventId']));
  if (action.name === 'upsert_event') {
    if (workspaceHash === undefined || payload['ccWorkspaceHash'] !== workspaceHash) return false;
    const instanceId = payload['ccInstanceId'];
    const seriesId = payload['ccSeriesId'];
    if (typeof instanceId !== 'string' || typeof seriesId !== 'string') return false;
    return known.some(
      (entry) =>
        entry.instanceId === instanceId && entry.seriesId === seriesId && eventIdFits(entry),
    );
  }
  if (action.name === 'delete_event') {
    const instanceId = payload['ccInstanceId'];
    if (typeof instanceId === 'string') {
      return known.some((entry) => entry.instanceId === instanceId && eventIdFits(entry));
    }
    const eventId = payload['eventId'];
    if (typeof eventId === 'string') {
      return known.some((entry) => entry.eventIds.includes(eventId));
    }
    return false;
  }
  return false;
}

/** Whether `constraints` hold for this payload, and today's use is within `maxPerDay`. */
export function constraintsMatch(
  constraints: StandingApproval['constraints'],
  payload: Readonly<Record<string, unknown>>,
  nowMs: number,
  expiresAtMs: number,
  usedToday: number,
): boolean {
  if (nowMs >= expiresAtMs) return false;
  if (hasAmbiguousConstraintKeys(payload)) return false;
  if (constraints.maxPerDay !== undefined && usedToday >= constraints.maxPerDay) return false;
  if (constraints.calendarId !== undefined && payload['calendarId'] !== constraints.calendarId) {
    return false;
  }
  if (constraints.noAttendees === true && !hasNoAttendees(payload)) return false;
  if (constraints.destination !== undefined && payload['destination'] !== constraints.destination) {
    return false;
  }
  return true;
}

/** The one scope-based `send_publish` approval: the scheduled ticket run (04 §7.4 rule 5). */
export function isTicketRunApproval(
  connectorId: string,
  action: string,
  constraints: StandingApproval['constraints'],
): boolean {
  return (
    connectorId === 'github' &&
    action === 'create_issue' &&
    constraints.repo !== undefined &&
    constraints.repo.length > 0 &&
    sameStrings(constraints.labels, ['cc:request']) &&
    constraints.issueTemplate === 'connector-request' &&
    constraints.maxPerDay !== undefined
  );
}

function matchesTicketRun(
  input: ApprovalMatchInput,
  constraints: StandingApproval['constraints'],
): boolean {
  if (!isTicketRunApproval(input.binding.connectorId, input.action.name, constraints)) {
    return false;
  }
  // constraintsMatch has already refused alias keys (repository, template).
  if (input.payload['repo'] !== constraints.repo) return false;
  // Never covers adding or removing labels, so it can never apply cc:approved or cc:rejected.
  if (!sameStrings(stringList(input.payload['labels']), ['cc:request'])) return false;
  return input.payload['issueTemplate'] === 'connector-request';
}

/** Whether a standing approval allows this exact operation now (04 §7.4). */
export function standingApprovalCovers(input: ApprovalMatchInput): boolean {
  const { approval, action, payload, payloadHash } = input;
  if (approval.bindingId !== input.binding.bindingId || approval.action !== action.name) {
    return false;
  }
  if (approval.risk !== action.risk) return false;
  const createdMs = Date.parse(approval.createdAt);
  const expiresMs = Date.parse(approval.expiresAt);
  if (Number.isNaN(createdMs) || Number.isNaN(expiresMs) || input.nowMs < createdMs) return false;
  if (!constraintsMatch(approval.constraints, payload, input.nowMs, expiresMs, input.usedToday)) {
    return false;
  }

  switch (approval.risk) {
    case 'write_external':
      return approval.constraints.ccOwnedOnly !== true || isCcOwnedCalendarWrite(input);
    case 'send_publish':
      if (approval.payloadHashes !== undefined) return approval.payloadHashes.includes(payloadHash);
      return matchesTicketRun(input, approval.constraints);
    case 'destructive':
      // Only deleting CC-owned calendar events (04 §7.4 rule 3).
      return (
        action.name === 'delete_event' &&
        approval.constraints.ccOwnedOnly === true &&
        approval.constraints.calendarId !== undefined &&
        isCcOwnedCalendarWrite(input)
      );
  }
}

/**
 * Why a requested standing approval is not allowed by 04 §7.4, or `undefined` when it is.
 * `send_publish` needs exact payload hashes except for the ticket run; `destructive` is only
 * for CC-owned calendar deletes; `credential` and `financial` never get one (schema).
 */
export function standingApprovalGrantProblem(input: GrantCheckInput): string | undefined {
  switch (input.risk) {
    case 'write_external':
      return undefined;
    case 'send_publish': {
      if (isTicketRunApproval(input.connectorId, input.action, input.constraints)) {
        return input.payloadHashes === undefined
          ? undefined
          : 'The ticket-run standing approval is scope-based and takes no payloadHashes (04 §7.4 rule 5)';
      }
      if (
        input.constraints.repo !== undefined ||
        input.constraints.labels !== undefined ||
        input.constraints.issueTemplate !== undefined
      ) {
        return 'Ticket-run constraints (repo, labels, issueTemplate, maxPerDay) are allowed only on github create_issue (04 §7.4 rule 5)';
      }
      if (input.payloadHashes !== undefined && input.payloadHashes.length > 0) return undefined;
      return 'A send_publish standing approval needs exact payload hashes, except the ticket-run approval of 04 §7.4 rule 5';
    }
    case 'destructive':
      if (
        input.action === 'delete_event' &&
        input.constraints.ccOwnedOnly === true &&
        input.constraints.calendarId !== undefined
      ) {
        return undefined;
      }
      return 'A destructive standing approval is allowed only for deleting CC-owned calendar events (04 §7.4 rule 3)';
  }
}
