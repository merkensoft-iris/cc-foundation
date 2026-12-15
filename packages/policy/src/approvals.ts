/**
 * Standing approvals and pre-approved payloads (04 §7.4, C-04-07, C-04-11).
 *
 * - `write_external`: scope-based constraints (calendar `cc_ws` ownership, calendar ID, no
 *   attendees, destination, `maxPerDay`).
 * - `send_publish`: exact pre-approved payload hashes (rule 2), with the single scope-based
 *   exception of the ticket run (rule 5, C-04-11): `create_issue` on the `github` binding in
 *   the user's engine repository with exactly `["cc:request"]` and the `connector-request`
 *   template.
 * - `destructive`: only deleting CC-owned calendar events inside the calendar standing
 *   approval (rule 3, 02 §9.2).
 */
import type { StandingApproval } from '@cc/schemas';

import type { BindingPolicyInfo, ConnectorActionInfo } from './types.js';

export interface ApprovalMatchInput {
  readonly approval: StandingApproval;
  readonly binding: BindingPolicyInfo;
  readonly action: ConnectorActionInfo;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly payloadHash: string;
  readonly nowMs: number;
  /** How many times this approval already allowed an action today. */
  readonly usedToday: number;
  readonly workspaceId?: string;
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

function stringAt(payload: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const direct = payload[key];
  if (typeof direct === 'string') return direct;
  const nested = payload['event'];
  if (isRecord(nested) && typeof nested[key] === 'string') return nested[key];
  return undefined;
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

/** Whether the payload writes or deletes only an event CC owns (`cc_ws`, 02 §9.2 rule 5). */
export function isCcOwnedEvent(
  payload: Readonly<Record<string, unknown>>,
  workspaceId?: string,
): boolean {
  if (payload['ccOwned'] === true) return true;
  if (workspaceId === undefined) return false;
  if (payload['ccWs'] === workspaceId || payload['cc_ws'] === workspaceId) return true;
  const extended =
    payload['extendedProperties'] ??
    (isRecord(payload['event']) ? payload['event']['extendedProperties'] : undefined);
  return isRecord(extended) && extended['cc_ws'] === workspaceId;
}

function hasNoAttendees(payload: Readonly<Record<string, unknown>>): boolean {
  const direct = payload['attendees'];
  if (direct !== undefined && (!Array.isArray(direct) || direct.length > 0)) return false;
  const event = payload['event'];
  if (isRecord(event) && event['attendees'] !== undefined) {
    return Array.isArray(event['attendees']) && event['attendees'].length === 0;
  }
  return true;
}

/** Whether `constraints` hold for this payload, and today's use is within `maxPerDay`. */
export function constraintsMatch(
  constraints: StandingApproval['constraints'],
  payload: Readonly<Record<string, unknown>>,
  nowMs: number,
  expiresAtMs: number,
  usedToday: number,
  workspaceId?: string,
): boolean {
  if (nowMs >= expiresAtMs) return false;
  if (constraints.maxPerDay !== undefined && usedToday >= constraints.maxPerDay) return false;
  if (constraints.ccOwnedOnly === true && !isCcOwnedEvent(payload, workspaceId)) return false;
  if (
    constraints.calendarId !== undefined &&
    stringAt(payload, 'calendarId') !== constraints.calendarId
  ) {
    return false;
  }
  if (constraints.noAttendees === true && !hasNoAttendees(payload)) return false;
  if (
    constraints.destination !== undefined &&
    stringAt(payload, 'destination') !== constraints.destination
  ) {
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
  const repo = stringAt(input.payload, 'repo') ?? stringAt(input.payload, 'repository');
  if (repo !== constraints.repo) return false;
  // Never covers adding or removing labels, so it can never apply cc:approved or cc:rejected.
  if (!sameStrings(stringList(input.payload['labels']), ['cc:request'])) return false;
  const template = stringAt(input.payload, 'issueTemplate') ?? stringAt(input.payload, 'template');
  return template === 'connector-request';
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
  if (
    !constraintsMatch(
      approval.constraints,
      payload,
      input.nowMs,
      expiresMs,
      input.usedToday,
      input.workspaceId,
    )
  ) {
    return false;
  }

  switch (approval.risk) {
    case 'write_external':
      return true;
    case 'send_publish':
      if (approval.payloadHashes !== undefined) return approval.payloadHashes.includes(payloadHash);
      return matchesTicketRun(input, approval.constraints);
    case 'destructive':
      // Only deleting CC-owned calendar events (04 §7.4 rule 3).
      return (
        action.name === 'delete_event' &&
        approval.constraints.ccOwnedOnly === true &&
        approval.constraints.calendarId !== undefined &&
        isCcOwnedEvent(payload, input.workspaceId) &&
        stringAt(payload, 'calendarId') === approval.constraints.calendarId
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
    case 'send_publish':
      if (input.payloadHashes !== undefined && input.payloadHashes.length > 0) return undefined;
      if (isTicketRunApproval(input.connectorId, input.action, input.constraints)) return undefined;
      return 'A send_publish standing approval needs exact payload hashes, except the ticket-run approval of 04 §7.4 rule 5';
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
