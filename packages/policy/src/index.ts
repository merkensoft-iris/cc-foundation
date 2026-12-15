/**
 * @cc/policy: the Policy Engine (docs/design/04-platform.md §7): risk classes, the evaluation
 * order of §7.2, canonical payload hashes for §7.3 confirmations, standing approvals and
 * pre-approved payloads of §7.4, and core-written payload previews.
 *
 * Pure (D4): no I/O, clock or randomness. The core passes the clock, the store's records and
 * the SHA-256 function.
 */
export const PACKAGE_NAME = '@cc/policy';

export { canonicalJson, payloadHashOf } from './canonical.js';
export {
  constraintsMatch,
  isCcOwnedCalendarWrite,
  isTicketRunApproval,
  standingApprovalCovers,
  standingApprovalGrantProblem,
  type ApprovalMatchInput,
  type GrantCheckInput,
} from './approvals.js';
export { evaluatePolicy } from './evaluate.js';
export { previewPayload } from './preview.js';
export type {
  BindingId,
  BindingPolicyInfo,
  CcCalendarEvent,
  ConnectorActionInfo,
  PolicyActor,
  PolicyAgent,
  PolicyDecision,
  PolicyOperation,
  WorkstreamId,
} from './types.js';
