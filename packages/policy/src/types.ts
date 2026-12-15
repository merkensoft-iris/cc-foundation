/**
 * Inputs and decisions of the Policy Engine (docs/design/04-platform.md §7.2).
 * Pure data: the core supplies the actor, the binding's installed manifest actions, the
 * standing approvals, the clock and the SHA-256 function.
 */
import type { ErrorCode, RiskClass, StandingApproval, Workstream } from '@cc/schemas';

export type BindingId = StandingApproval['bindingId'];
export type WorkstreamId = Workstream['id'];

export interface PolicyAgent {
  readonly kind: 'agent';
  readonly principalId: string;
  readonly principalName: string;
  readonly scopes: readonly string[];
  readonly workstreamFilter: 'all' | readonly WorkstreamId[];
  /** May act on sensitive workstreams and items (07 §5); default false. */
  readonly sensitiveAccess: boolean;
}

export type PolicyActor = { readonly kind: 'user' } | PolicyAgent;

/** One action of an installed connector manifest (05 §5 `ActionSpec`, C-05-02). */
export interface ConnectorActionInfo {
  readonly name: string;
  readonly risk: RiskClass;
  readonly confirmation: 'policy' | 'always';
  /** JSON Schema (draft 2020-12) of the action's input (05 §5); validated before evaluation. */
  readonly inputSchema?: Record<string, unknown>;
  /** OAuth scopes this action needs; the binding must have been granted every one. */
  readonly requiredOAuthScopes?: readonly string[];
  readonly rateLimit?: {
    readonly perMinute?: number;
    readonly perHour?: number;
  };
}

/** A binding as the Policy Engine sees it (05 §9). */
export interface BindingPolicyInfo {
  readonly bindingId: BindingId;
  readonly label: string;
  readonly connectorId: string;
  readonly grantedScopes: readonly string[];
  readonly workstreamIds: readonly WorkstreamId[];
  readonly confirmationOverrides: Readonly<Record<string, 'always'>>;
  readonly actions: readonly ConnectorActionInfo[];
}

/**
 * A CC meeting instance routed to one `(bindingId, calendarId)`, derived by the core from
 * `meeting_instances` and `meeting_series.calendars` (02 §9.1–§9.3). `eventIds` are the
 * external event IDs CC has already written and recorded on that instance.
 */
export interface CcCalendarEvent {
  readonly instanceId: string;
  readonly seriesId: string;
  readonly bindingId: string;
  readonly calendarId: string;
  readonly eventIds: readonly string[];
}

export interface PolicyOperation {
  /** The local API method, e.g. `connectors.invoke`. */
  readonly method: string;
  readonly humanOnly: boolean;
  /** The method's principal scope (07 §5); a non-read connector action also needs `connectors:invoke`. */
  readonly requiredScope?: string;
  readonly actor: PolicyActor;
  readonly now: string;
  readonly binding?: BindingPolicyInfo;
  readonly action?: string;
  /** The canonical action payload, whose hash binds any confirmation. */
  readonly payload: Record<string, unknown>;
  readonly workstreamId?: WorkstreamId;
  readonly actionItemWorkstreamId?: WorkstreamId;
  /** Privacy of each target workstream, read by the core from `workstreams` (07 §5). */
  readonly workstreamPrivacy?: Readonly<Record<string, 'normal' | 'sensitive'>>;
  /** Whether the target action item itself is marked sensitive (03 §5.7). */
  readonly actionItemSensitive?: boolean;
  /** A step's `confirmation: 'always'` (03 §5.8); can only make the policy stricter. */
  readonly confirmation?: 'policy' | 'always';
  /** Credential actions are confirmed only inside a discovery run (04 §7.2 rule 6). */
  readonly inDiscoveryRun?: boolean;
  /** Timestamps of recent allowed invocations of this binding and action (rate limit, rule 5). */
  readonly recentInvocations?: readonly string[];
  /** How many times each standing approval already allowed an action today (`maxPerDay`). */
  readonly approvalUsesToday?: Readonly<Record<string, number>>;
  /** 64-char lowercase hex SHA-256 of the workspace ID (ADR 0010 decision 1); never the raw ID. */
  readonly workspaceHash?: string;
  /** Server-derived CC calendar instances for this workspace (02 §9.2 rule 5, C-02-01). */
  readonly ccCalendarEvents?: readonly CcCalendarEvent[];
}

export type PolicyDecision =
  | {
      readonly kind: 'allow';
      readonly via: 'risk' | 'standing_approval' | 'preapproved_payload';
      readonly approvalId?: string;
    }
  | {
      readonly kind: 'confirm';
      readonly risk: RiskClass;
      /** `destructive` requires a typed reason (04 §7.2 rule 6). */
      readonly reasonRequired: boolean;
    }
  | {
      readonly kind: 'deny';
      readonly code: ErrorCode;
      readonly message: string;
      readonly help: readonly string[];
      readonly retryAt?: string;
    };
