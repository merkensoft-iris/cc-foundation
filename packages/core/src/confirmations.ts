/**
 * Confirmation requests in the workspace store (04 §7.3, C-04-07, AC-04-05).
 *
 * - Requests are idempotent while pending: repeating the same operation with the same
 *   canonical payload returns the same pending request (rule 3).
 * - An approval is single-use and bound to `payloadHash` (rule 2). Editing the payload in the
 *   app changes its hash; the edited payload is what gets approved (rule 1). Presenting an
 *   approved confirmation with another payload fails `E_PAYLOAD_CHANGED` and asks for a new
 *   confirmation (AC-04-05).
 * - A pending request past `expiresAt` (24 h by default, or the scheduled time) becomes
 *   `expired` in the store, so every reader sees the same state.
 */
import { createHash } from 'node:crypto';

import { canonicalJson, payloadHashOf, previewPayload } from '@cc/policy';
import {
  subjectRisk,
  type Actor,
  type ConfirmationId,
  type ConfirmationRequest,
  type ConfirmationStatus,
  type ConfirmationSubject,
  type StandingApproval,
} from '@cc/schemas';
import type { ConfirmationRow, StandingApprovalRow, Store, WriteTx } from '@cc/store';

import type { Clock } from './clock.js';
import { CoreError } from './errors.js';
import { deepLink } from './human-only.js';
import { newId } from './ids.js';

/** 04 §7.3: confirmations expire after 24 hours unless they are scheduled content. */
export const DEFAULT_CONFIRMATION_TTL_MS = 24 * 60 * 60_000;

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** The API record of a confirmation row, without the store's audit envelope. */
export function confirmationFromRow(row: ConfirmationRow): ConfirmationRequest {
  const request: Record<string, unknown> = { ...row };
  delete request['createdBy'];
  delete request['updatedAt'];
  delete request['updatedBy'];
  delete request['version'];
  return request as unknown as ConfirmationRequest;
}

/** The API record of a standing approval row, without the store's audit envelope. */
export function approvalFromRow(row: StandingApprovalRow): StandingApproval {
  const approval: Record<string, unknown> = { ...row };
  delete approval['updatedAt'];
  delete approval['updatedBy'];
  delete approval['version'];
  return approval as unknown as StandingApproval;
}

export function payloadHashOfInput(payload: Record<string, unknown>): string {
  return payloadHashOf(payload, sha256);
}

export interface ConfirmationListFilter {
  readonly status?: ConfirmationStatus;
  readonly limit: number;
}

export interface CreateConfirmationInput {
  readonly requestedBy: Actor;
  readonly subject: ConfirmationSubject;
  readonly payload: Record<string, unknown>;
  readonly bindingLabel?: string;
  readonly actionItemId?: ConfirmationRequest['actionItemId'];
  readonly scheduledAt?: string;
  readonly ttlMs?: number;
}

/** Marks pending rows whose expiry has passed as `expired`, each with its event. */
export function expireDueConfirmations(store: Store, clock: Clock, onlyId?: string): void {
  const nowMs = clock.now().getTime();
  const nowIso = clock.now().toISOString();
  store.command({ actor: { kind: 'system', component: 'scheduler' } }, (tx) => {
    const due = tx
      .list('confirmations')
      .filter(
        (row) =>
          row.status === 'pending' &&
          (onlyId === undefined || row.id === onlyId) &&
          Date.parse(row.expiresAt) <= nowMs,
      );
    for (const row of due) {
      tx.update(
        'confirmations',
        {
          ...row,
          status: 'expired',
          decidedAt: nowIso,
          updatedAt: nowIso,
          updatedBy: { kind: 'system', component: 'scheduler' },
        },
        row.version,
      );
      tx.event({
        type: 'confirmation.expired',
        entity: { kind: 'confirmation', id: row.id },
        before: { status: 'pending' },
        after: { status: 'expired' },
      });
    }
  });
}

export function readConfirmation(store: Store, clock: Clock, id: string): ConfirmationRequest {
  const row = store.read((tx) => tx.get('confirmations', id));
  if (row === undefined) {
    throw new CoreError('E_NOT_FOUND', `no confirmation ${id}`, [
      'A confirmation ID comes from a pending_confirmation result, or `cc-axi confirmations list`',
    ]);
  }
  if (row.status === 'pending' && Date.parse(row.expiresAt) <= clock.now().getTime()) {
    expireDueConfirmations(store, clock, id);
  }
  const current = store.read((tx) => tx.get('confirmations', id)) ?? row;
  return confirmationFromRow(current);
}

export function listConfirmations(
  store: Store,
  clock: Clock,
  filter: ConfirmationListFilter,
): { confirmations: ConfirmationRequest[]; total: number } {
  expireDueConfirmations(store, clock);
  return store.read((tx) => {
    const matches = tx
      .list('confirmations')
      .filter((row) => filter.status === undefined || row.status === filter.status)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    return {
      confirmations: matches.slice(0, filter.limit).map(confirmationFromRow),
      total: matches.length,
    };
  });
}

function sameSubject(a: ConfirmationSubject, b: ConfirmationSubject): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/** Creates a pending request, or returns the identical pending one (04 §7.3 rule 3). */
export function createConfirmation(
  store: Store,
  clock: Clock,
  input: CreateConfirmationInput,
): { confirmation: ConfirmationRequest; created: boolean } {
  expireDueConfirmations(store, clock);
  const nowIso = clock.now().toISOString();
  const payloadHash = payloadHashOf(input.payload, sha256);
  const existing = store.read((tx) =>
    tx
      .list('confirmations')
      .find(
        (row) =>
          row.status === 'pending' &&
          row.payloadHash === payloadHash &&
          sameSubject(row.subject, input.subject),
      ),
  );
  if (existing !== undefined) {
    return { confirmation: confirmationFromRow(existing), created: false };
  }

  const expiresAt =
    input.scheduledAt ??
    new Date(clock.now().getTime() + (input.ttlMs ?? DEFAULT_CONFIRMATION_TTL_MS)).toISOString();
  const id = newId('cfm', clock);
  return store.command({ actor: input.requestedBy, correlationId: id }, (tx) => {
    const row = tx.insert('confirmations', {
      id,
      createdAt: nowIso,
      expiresAt,
      requestedBy: input.requestedBy,
      subject: input.subject,
      ...(input.actionItemId === undefined ? {} : { actionItemId: input.actionItemId }),
      payloadPreview: previewPayload(input.subject, input.payload, input.bindingLabel),
      payloadHash,
      payload: input.payload,
      status: 'pending',
      createdBy: input.requestedBy,
      updatedAt: nowIso,
      updatedBy: input.requestedBy,
      version: 1,
    });
    tx.event({
      type: 'confirmation.requested',
      entity: { kind: 'confirmation', id },
      after: { status: 'pending', payloadHash, subject: input.subject },
    });
    return { confirmation: confirmationFromRow(row), created: true };
  });
}

export interface ApproveConfirmationInput {
  readonly id: ConfirmationId;
  readonly payloadHash?: string;
  readonly editedPayload?: Record<string, unknown>;
  readonly decisionNote?: string;
}

/**
 * Approves a pending confirmation as the user (04 §7.3 rules 1 and 2). The caller has already
 * passed the human-only gate and, for `write_external` and above, the shell's confirm window.
 */
export function approveConfirmation(
  store: Store,
  clock: Clock,
  input: ApproveConfirmationInput,
): { confirmation: ConfirmationRequest; changed: boolean } {
  const current = readConfirmation(store, clock, input.id);
  if (current.status !== 'pending') {
    throw confirmationNotPending(current);
  }
  const payload = input.editedPayload ?? current.payload ?? {};
  const payloadHash = payloadHashOf(payload, sha256);
  if (input.payloadHash !== undefined && input.payloadHash !== payloadHash) {
    throw payloadChangedError(current.id, input.payloadHash, payloadHash);
  }
  if (
    subjectRisk(current.subject) === 'destructive' &&
    (input.decisionNote === undefined || input.decisionNote.trim().length === 0)
  ) {
    throw new PayloadUsageError(
      'a destructive action needs a typed reason in decisionNote (04 §7.2 rule 6)',
    );
  }
  const nowIso = clock.now().toISOString();
  const row = store.read((tx) => tx.require('confirmations', input.id));
  const updated = store.command({ actor: { kind: 'user' }, correlationId: input.id }, (tx) => {
    const bindingLabel =
      row.subject.kind === 'connector_action'
        ? tx.get('connector_bindings', row.subject.bindingId)?.doc['label']
        : undefined;
    const next = tx.update(
      'confirmations',
      {
        ...row,
        payload,
        payloadHash,
        payloadPreview: previewPayload(
          row.subject,
          payload,
          typeof bindingLabel === 'string' ? bindingLabel : undefined,
        ),
        status: 'approved',
        decidedAt: nowIso,
        ...(input.decisionNote === undefined ? {} : { decisionNote: input.decisionNote }),
        updatedAt: nowIso,
        updatedBy: { kind: 'user' },
      },
      row.version,
    );
    tx.event({
      type: 'confirmation.approved',
      entity: { kind: 'confirmation', id: input.id },
      before: { status: 'pending', payloadHash: row.payloadHash },
      after: {
        status: 'approved',
        payloadHash,
        edited: payloadHash !== row.payloadHash,
        ...(input.decisionNote === undefined ? {} : { decisionNote: input.decisionNote }),
      },
    });
    if (row.subject.kind === 'calendar_batch') {
      grantCalendarStandingApprovals(tx, clock, row.subject, input.id, nowIso);
    }
    return next;
  });
  return { confirmation: confirmationFromRow(updated), changed: true };
}

/**
 * 02 §9.2 rule 5: approving a calendar batch creates a standing approval scoped to CC-owned
 * events on that calendar, with no attendees, until the end of the confirmed horizon.
 */
function grantCalendarStandingApprovals(
  tx: WriteTx,
  clock: Clock,
  subject: { readonly seriesIds: readonly string[]; readonly calendarId: string },
  confirmationId: string,
  nowIso: string,
): void {
  const fallbackExpiry = new Date(Date.parse(nowIso) + 366 * 86_400_000).toISOString();
  let horizonEnd: string | undefined;
  const targets = new Map<string, { bindingId: string; calendarId: string }>();
  for (const seriesId of subject.seriesIds) {
    const series = tx.get('meeting_series', seriesId);
    if (series === undefined) continue;
    for (const target of series.calendars) {
      if (target.calendarId === subject.calendarId) {
        targets.set(`${target.bindingId}:${target.calendarId}`, target);
      }
    }
  }
  for (const instance of tx.list('meeting_instances')) {
    if (!subject.seriesIds.includes(instance.seriesId)) continue;
    if (horizonEnd === undefined || instance.scheduledEnd > horizonEnd) {
      horizonEnd = instance.scheduledEnd;
    }
  }
  const expiresAt =
    horizonEnd === undefined
      ? fallbackExpiry
      : new Date(Date.parse(horizonEnd) + 86_400_000).toISOString();
  for (const target of targets.values()) {
    const existing = tx
      .list('standing_approvals')
      .find(
        (row) =>
          row.bindingId === target.bindingId &&
          row.action === 'upsert_event' &&
          row.risk === 'write_external' &&
          row.constraints.calendarId === target.calendarId &&
          row.constraints.ccOwnedOnly === true &&
          Date.parse(row.expiresAt) > Date.parse(nowIso),
      );
    if (existing !== undefined) continue;
    const approval = tx.insert('standing_approvals', {
      id: newId('sap', clock),
      bindingId: target.bindingId as never,
      action: 'upsert_event',
      risk: 'write_external',
      constraints: {
        ccOwnedOnly: true,
        calendarId: target.calendarId,
        noAttendees: true,
      },
      createdAt: nowIso,
      expiresAt,
      createdBy: { kind: 'user' },
      updatedAt: nowIso,
      updatedBy: { kind: 'user' },
      version: 1,
    });
    tx.event({
      type: 'standing_approval.granted',
      entity: { kind: 'standing_approval', id: approval.id },
      after: { bindingId: approval.bindingId, action: approval.action, confirmationId },
    });
  }
}

/** Whether another runner holds the single-use claim of an approved request (04 §7.3 rule 6). */
export function isClaimed(request: Pick<ConfirmationRequest, 'claimedAt'>): boolean {
  return request.claimedAt !== undefined;
}

/**
 * Claims an approved confirmation for one run (04 §7.3 rule 6): sets `claimedAt` and
 * `claimedBy` in a single store command whose update is version-checked, so two runners can
 * never both claim it. Returns `undefined`, writing nothing, when the request is not
 * `approved` or another runner already holds the claim.
 */
export function claimConfirmation(
  store: Store,
  clock: Clock,
  id: ConfirmationId,
  actor: Actor,
): ConfirmationRequest | undefined {
  const nowIso = clock.now().toISOString();
  return store.command({ actor, correlationId: id }, (tx) => {
    const row = tx.require('confirmations', id);
    if (row.status !== 'approved' || isClaimed(row)) return undefined;
    const next = tx.update(
      'confirmations',
      { ...row, claimedAt: nowIso, claimedBy: actor, updatedAt: nowIso, updatedBy: actor },
      row.version,
    );
    tx.event({
      type: 'confirmation.claimed',
      entity: { kind: 'confirmation', id },
      after: { status: 'approved', claimedAt: nowIso, payloadHash: row.payloadHash },
    });
    return confirmationFromRow(next);
  });
}

/**
 * Ends a claimed run: `consumed` when the run succeeded, or the claim cleared (the request
 * stays `approved`) when it failed or no Connector Host could run it, so the human's approval
 * is not lost. Refuses (`E_CONFLICT`) a request that is not approved and claimed.
 */
export function settleConfirmation(
  store: Store,
  clock: Clock,
  id: ConfirmationId,
  actor: Actor,
  outcome: 'consumed' | 'released',
): ConfirmationRequest {
  return store.command({ actor, correlationId: id }, (tx) =>
    settleConfirmationIn(tx, clock, id, actor, outcome),
  );
}

/** `settleConfirmation` inside a caller's store command, so it commits with the caller's events. */
export function settleConfirmationIn(
  tx: WriteTx,
  clock: Clock,
  id: ConfirmationId,
  actor: Actor,
  outcome: 'consumed' | 'released',
): ConfirmationRequest {
  const nowIso = clock.now().toISOString();
  const row = tx.require('confirmations', id);
  if (row.status !== 'approved' || !isClaimed(row)) {
    throw confirmationNotPending(confirmationFromRow(row));
  }
  const unclaimed: ConfirmationRow = { ...row };
  delete unclaimed.claimedAt;
  delete unclaimed.claimedBy;
  const status = outcome === 'consumed' ? 'consumed' : 'approved';
  const next = tx.update(
    'confirmations',
    { ...unclaimed, status, updatedAt: nowIso, updatedBy: actor },
    row.version,
  );
  tx.event({
    type: `confirmation.${outcome}`,
    entity: { kind: 'confirmation', id },
    before: { status: 'approved', claimedAt: row.claimedAt },
    after: { status, payloadHash: row.payloadHash },
  });
  return confirmationFromRow(next);
}

/**
 * Marks a confirmation `consumed` without a run: an approval is single-use (04 §7.3 rule 2).
 * Refuses (`E_CONFLICT`) a request that is not `approved`, so it can never consume one that
 * another runner has claimed or already consumed.
 */
export function consumeConfirmation(
  store: Store,
  clock: Clock,
  id: ConfirmationId,
  actor: Actor,
): ConfirmationRequest {
  if (claimConfirmation(store, clock, id, actor) === undefined) {
    throw confirmationNotPending(readConfirmation(store, clock, id));
  }
  return settleConfirmation(store, clock, id, actor, 'consumed');
}

export function denyConfirmation(
  store: Store,
  clock: Clock,
  input: { readonly id: ConfirmationId; readonly decisionNote?: string },
): { confirmation: ConfirmationRequest; changed: boolean } {
  const current = readConfirmation(store, clock, input.id);
  if (current.status === 'denied') return { confirmation: current, changed: false };
  if (current.status !== 'pending') throw confirmationNotPending(current);
  const nowIso = clock.now().toISOString();
  const row = store.read((tx) => tx.require('confirmations', input.id));
  const updated = store.command({ actor: { kind: 'user' }, correlationId: input.id }, (tx) => {
    const next = tx.update(
      'confirmations',
      {
        ...row,
        status: 'denied',
        decidedAt: nowIso,
        ...(input.decisionNote === undefined ? {} : { decisionNote: input.decisionNote }),
        updatedAt: nowIso,
        updatedBy: { kind: 'user' },
      },
      row.version,
    );
    tx.event({
      type: 'confirmation.denied',
      entity: { kind: 'confirmation', id: input.id },
      before: { status: 'pending' },
      after: {
        status: 'denied',
        ...(input.decisionNote === undefined ? {} : { decisionNote: input.decisionNote }),
      },
    });
    return next;
  });
  return { confirmation: confirmationFromRow(updated), changed: true };
}

/** The `E_PAYLOAD_CHANGED` refusal of 07 §4.4 and AC-04-05: names the new confirmation. */
export function payloadChangedError(
  id: ConfirmationId,
  expectedHash: string,
  actualHash: string,
  newConfirmationId?: ConfirmationId,
): CoreError {
  const link = newConfirmationId ?? id;
  return new CoreError(
    'E_PAYLOAD_CHANGED',
    `the payload differs from the one confirmation ${id} was approved for`,
    [
      `Approved hash ${expectedHash}; got ${actualHash}`,
      ...(newConfirmationId === undefined
        ? ['Review the payload and approve again in the app']
        : [`A new confirmation request was created: ${newConfirmationId}`]),
      `Review it in the app: ${deepLink('confirmations', link)}`,
    ],
  );
}

export function confirmationNotPending(request: ConfirmationRequest): CoreError {
  return new CoreError(
    'E_CONFLICT',
    `confirmation ${request.id} is ${isClaimed(request) && request.status === 'approved' ? 'running under another claim' : request.status}, not pending`,
    [
      request.status === 'approved' && isClaimed(request)
        ? 'Another run is using this approval now; check it with `cc-axi confirmations get`'
        : request.status === 'approved' || request.status === 'consumed'
          ? 'An approval is single-use; invoke the action again for a new confirmation'
          : 'Request a new confirmation in the app',
    ],
  );
}

class PayloadUsageError extends CoreError {
  constructor(message: string) {
    super('E_USAGE', message, ['Type a reason before approving a destructive action']);
  }
}
