/**
 * The confirmation request of docs/design/04-platform.md §7.3, the risk classes of §7.1 and
 * the standing approvals of §7.4.
 *
 * P1-13 added `ConfirmationRequest` so `confirmations.get` and `confirmations.wait` have a
 * result schema. P2-01 adds `StandingApproval`, registers both in the record registry and
 * gives their tables real columns (migration 0004). `ConfirmationRequest.payload` holds the
 * canonical JSON payload behind `payloadHash`, so an approval executes exactly what was
 * hashed and the Confirmations screen can edit it before approving (04 §7.3 rule 1).
 */
import { z } from 'zod';

import {
  ActionItemId,
  Actor,
  ConnectorBindingId,
  id,
  JsonObject,
  MeetingSeriesId,
  RunId,
  Sha256,
  UtcTimestamp,
} from './common.js';

export const ConfirmationId = id('cfm');
export type ConfirmationId = z.infer<typeof ConfirmationId>;

export const StandingApprovalId = id('sap');
export type StandingApprovalId = z.infer<typeof StandingApprovalId>;

/** 04 §7.1. */
export const RiskClass = z.enum([
  'read',
  'write_internal',
  'write_external_draft',
  'write_external',
  'send_publish',
  'destructive',
  'credential',
  'financial',
]);
export type RiskClass = z.infer<typeof RiskClass>;

export const ConfirmationStatus = z.enum(['pending', 'approved', 'denied', 'expired', 'consumed']);
export type ConfirmationStatus = z.infer<typeof ConfirmationStatus>;

export const ConfirmationSubject = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('connector_action'),
    bindingId: ConnectorBindingId,
    action: z.string().min(1),
    risk: RiskClass,
  }),
  z.strictObject({
    kind: z.literal('discovery_step'),
    runId: RunId,
    description: z.string().min(1),
    risk: RiskClass,
  }),
  z.strictObject({
    kind: z.literal('calendar_batch'),
    seriesIds: z.array(MeetingSeriesId),
    eventCount: z.int().min(0),
    calendarId: z.string().min(1),
  }),
  z.strictObject({ kind: z.literal('session_create'), service: z.string().min(1) }),
]);
export type ConfirmationSubject = z.infer<typeof ConfirmationSubject>;

/** The risk class of a confirmation's subject (04 §7.1). */
export function subjectRisk(subject: ConfirmationSubject): RiskClass {
  switch (subject.kind) {
    case 'connector_action':
    case 'discovery_step':
      return subject.risk;
    case 'calendar_batch':
    case 'session_create':
      return 'write_external';
  }
}

export const ConfirmationRequest = z.strictObject({
  id: ConfirmationId,
  createdAt: UtcTimestamp,
  /** Default 24 h; for scheduled content, the scheduled time. */
  expiresAt: UtcTimestamp,
  requestedBy: Actor,
  subject: ConfirmationSubject,
  actionItemId: ActionItemId.optional(),
  /** The exact human-readable preview: full text, recipients, URLs, counts. */
  payloadPreview: z.string(),
  /** sha256 of the canonical JSON payload. */
  payloadHash: Sha256,
  /**
   * The canonical JSON payload behind `payloadHash` (04 §7.3 rule 1): stored so approval
   * runs exactly what was approved, and editable in the app before approval.
   */
  payload: JsonObject.optional(),
  status: ConfirmationStatus,
  decidedAt: UtcTimestamp.optional(),
  decisionNote: z.string().optional(),
  /**
   * The single-use run claim (04 §7.3 rule 6): set with `claimedBy` in one version-checked
   * write when a runner starts the approved action, and cleared if the run fails. While it is
   * set, no other runner may run or consume the approval; the status stays `approved`.
   */
  claimedAt: UtcTimestamp.optional(),
  claimedBy: Actor.optional(),
});
export type ConfirmationRequest = z.infer<typeof ConfirmationRequest>;

/** 04 §7.4 `StandingApproval.constraints`. */
export const StandingApprovalConstraints = z.strictObject({
  /** Calendar: events whose `cc_ws` matches the workspace (02 §9.2 rule 5). */
  ccOwnedOnly: z.boolean().optional(),
  calendarId: z.string().min(1).optional(),
  noAttendees: z.boolean().optional(),
  maxPerDay: z.int().min(1).optional(),
  /** Ticket run: the user's engine repository, "owner/name". */
  repo: z.string().min(1).optional(),
  /** Ticket run: exactly ["cc:request"]. */
  labels: z.array(z.string().min(1)).optional(),
  /** Ticket run: "connector-request". */
  issueTemplate: z.string().min(1).optional(),
  /** Backups: the destination label (04 §9.1). */
  destination: z.string().min(1).optional(),
});
export type StandingApprovalConstraints = z.infer<typeof StandingApprovalConstraints>;

/** 04 §7.4 `StandingApproval`. */
export const StandingApproval = z.strictObject({
  id: StandingApprovalId,
  bindingId: ConnectorBindingId,
  action: z.string().min(1),
  risk: z.enum(['write_external', 'send_publish', 'destructive']),
  constraints: StandingApprovalConstraints,
  /** Required for `send_publish` (except the ticket run of rule 5): exact pre-approved payloads. */
  payloadHashes: z.array(Sha256).min(1).optional(),
  createdAt: UtcTimestamp,
  expiresAt: UtcTimestamp,
  createdBy: z.strictObject({ kind: z.literal('user') }),
});
export type StandingApproval = z.infer<typeof StandingApproval>;
