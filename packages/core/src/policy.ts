/**
 * The core's Policy Engine (04 §7, C-04-01, C-05-02, C-04-07):
 * - reads the binding's installed manifest actions from `ConnectorCatalog` (the Connector Host
 *   of P2-02 supplies it; tests supply fixture manifests);
 * - evaluates every invoke through `@cc/policy` in the order of 04 §7.2;
 * - records every non-`read` evaluation as a `policy.evaluated` domain event;
 * - turns `confirm` into a payload-bound `ConfirmationRequest`, and consumes an approved
 *   confirmation once, refusing a changed payload with `E_PAYLOAD_CHANGED` and a new
 *   confirmation request (AC-04-05).
 */
import { createHash } from 'node:crypto';

import { localDate } from '@cc/domain';
import {
  evaluatePolicy,
  payloadHashOf,
  type BindingPolicyInfo,
  type ConnectorActionInfo,
  type PolicyDecision,
  type WorkstreamId,
} from '@cc/policy';
import type {
  Actor,
  ConfirmationId,
  ConfirmationRequest,
  Run,
  Scope,
  StandingApproval,
} from '@cc/schemas';
import type { Store } from '@cc/store';

import type { Clock } from './clock.js';
import {
  approvalFromRow,
  confirmationFromRow,
  confirmationNotPending,
  consumeConfirmation,
  createConfirmation,
  payloadChangedError,
  readConfirmation,
} from './confirmations.js';
import type { HandlerContext } from './dispatch.js';
import { CoreError } from './errors.js';
import { findWorkstream, Visibility } from './handlers/common.js';
import type { BindingRow } from './store-records.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** The installed manifest and granted permissions of one binding (05 §5, §9). */
export type ConnectorCatalog = (binding: BindingRow) => BindingPolicyInfo | undefined;

export interface ConnectorInvocation {
  readonly binding: BindingPolicyInfo;
  readonly action: ConnectorActionInfo;
  readonly input: Record<string, unknown>;
  readonly actor: Actor;
  readonly confirmationId?: ConfirmationId;
  readonly actionItemId?: ConfirmationRequest['actionItemId'];
  readonly reason?: string;
}

export interface ConnectorExecution {
  readonly status: 'ok' | 'running';
  readonly runId?: Run['id'];
  readonly output?: unknown;
}

/** Runs an allowed connector action; supplied by the Connector Host (P2-02) or a fixture. */
export type ConnectorActionExecutor = (
  invocation: ConnectorInvocation,
) => Promise<ConnectorExecution> | ConnectorExecution;

export interface InvokeParams {
  readonly binding: string;
  readonly action: string;
  readonly input?: Record<string, unknown>;
  readonly confirmationId?: ConfirmationId;
  readonly reason?: string;
  readonly workstream?: string;
  readonly actionItemId?: ConfirmationRequest['actionItemId'];
}

export interface InvokeResult {
  readonly binding: string;
  readonly action: string;
  readonly status: 'ok' | 'running' | 'pending_confirmation';
  readonly runId?: string;
  readonly confirmation?: ConfirmationId;
  readonly expires?: string;
  readonly output?: unknown;
}

export interface PolicyEngineOptions {
  readonly store: Store;
  readonly clock: Clock;
  readonly catalog?: ConnectorCatalog;
  readonly executor?: ConnectorActionExecutor;
  readonly ttlMs?: number;
}

function rowOf(store: Store, ref: string): BindingRow | undefined {
  return store.read((tx) => {
    for (const row of tx.list('connector_bindings')) {
      const { label, connectorId } = row.doc;
      if (
        typeof label === 'string' &&
        typeof connectorId === 'string' &&
        (row.id === ref || label === ref)
      ) {
        return { id: row.id as BindingRow['id'], label, connectorId };
      }
    }
    return undefined;
  });
}

/** A known binding whose connector has no installed manifest yet: every action is missing. */
function uninstalledManifest(row: BindingRow): BindingPolicyInfo {
  return {
    bindingId: row.id,
    label: row.label,
    connectorId: row.connectorId,
    grantedScopes: [],
    workstreamIds: [],
    confirmationOverrides: {},
    actions: [],
  };
}

export class PolicyEngine {
  readonly #store: Store;
  readonly #clock: Clock;
  readonly #catalog: ConnectorCatalog;
  readonly #executor: ConnectorActionExecutor | undefined;
  readonly #ttlMs: number | undefined;

  constructor(options: PolicyEngineOptions) {
    this.#store = options.store;
    this.#clock = options.clock;
    this.#catalog = options.catalog ?? (() => undefined);
    this.#executor = options.executor;
    this.#ttlMs = options.ttlMs;
  }

  /** The binding with its manifest actions, by label or `bnd_` ID. */
  binding(ref: string): BindingPolicyInfo | undefined {
    const row = rowOf(this.#store, ref);
    return row === undefined ? undefined : (this.#catalog(row) ?? uninstalledManifest(row));
  }

  /** Every binding's manifest actions, or one binding's (for `connectors.actions`). */
  actions(
    bindingRef?: string,
  ): { binding: string; action: string; risk: ConnectorActionInfo['risk'] }[] {
    const rows = this.#store.read((tx) =>
      tx.list('connector_bindings').flatMap((row) => {
        const { label, connectorId } = row.doc;
        if (typeof label !== 'string' || typeof connectorId !== 'string') return [];
        if (bindingRef !== undefined && row.id !== bindingRef && label !== bindingRef) return [];
        return [{ id: row.id as BindingRow['id'], label, connectorId }];
      }),
    );
    return rows.flatMap((row) => {
      const info = this.#catalog(row);
      if (info === undefined) return [];
      return info.actions.map((action) => ({
        binding: info.label,
        action: action.name,
        risk: action.risk,
      }));
    });
  }

  #standingApprovals(): readonly StandingApproval[] {
    return this.#store.read((tx) => tx.list('standing_approvals').map(approvalFromRow));
  }

  /** Today's standing-approval uses and recent allowed invocations, from `policy.evaluated`. */
  #usage(
    bindingId: string | undefined,
    action: string | undefined,
  ): {
    readonly approvalUsesToday: Record<string, number>;
    readonly recentInvocations: string[];
  } {
    const zone = this.#store.read((tx) => tx.list('workspace', { limit: 1 })[0]?.timeZone) ?? 'UTC';
    const today = localDate(this.#clock.now().toISOString(), zone);
    const approvalUsesToday: Record<string, number> = {};
    const recentInvocations: string[] = [];
    for (const event of this.#store.read((tx) => tx.events())) {
      if (event.type !== 'policy.evaluated') continue;
      const after = event.after as
        { result?: string; action?: string; approvalId?: string } | undefined;
      if (after?.result !== 'allow') continue;
      if (localDate(event.at, zone) === today && after.approvalId !== undefined) {
        approvalUsesToday[after.approvalId] = (approvalUsesToday[after.approvalId] ?? 0) + 1;
      }
      if (bindingId !== undefined && event.entity.id === bindingId && after.action === action) {
        recentInvocations.push(event.at);
      }
    }
    return { approvalUsesToday, recentInvocations };
  }

  /**
   * Evaluates one operation and records `policy.evaluated` for every non-`read` risk
   * (04 §7.2). Returns the decision and the canonical payload hash.
   */
  evaluate(
    context: HandlerContext,
    input: {
      readonly method: string;
      readonly humanOnly: boolean;
      readonly requiredScope?: Scope;
      readonly binding?: BindingPolicyInfo;
      readonly action?: string;
      readonly payload: Record<string, unknown>;
      readonly workstreamId?: WorkstreamId;
      readonly actionItemWorkstreamId?: WorkstreamId;
      readonly confirmation?: 'policy' | 'always';
      readonly inDiscoveryRun?: boolean;
    },
  ): { decision: PolicyDecision; payloadHash: string; risk: ConnectorActionInfo['risk'] | 'read' } {
    const bindingId = input.binding?.bindingId;
    const { approvalUsesToday, recentInvocations } = this.#usage(bindingId, input.action);
    const workspaceId = this.#store.read((tx) => tx.list('workspace', { limit: 1 })[0]?.id);
    const now = this.#clock.now().toISOString();
    const decision = evaluatePolicy(
      {
        method: input.method,
        humanOnly: input.humanOnly,
        ...(input.requiredScope === undefined ? {} : { requiredScope: input.requiredScope }),
        actor:
          context.principal === undefined
            ? { kind: 'user' }
            : {
                kind: 'agent',
                principalId: context.principal.id,
                principalName: context.principal.name,
                scopes: context.principal.scopes,
                workstreamFilter: context.principal.workstreamFilter,
              },
        now,
        ...(input.binding === undefined ? {} : { binding: input.binding }),
        ...(input.action === undefined ? {} : { action: input.action }),
        payload: input.payload,
        ...(input.workstreamId === undefined ? {} : { workstreamId: input.workstreamId }),
        ...(input.actionItemWorkstreamId === undefined
          ? {}
          : { actionItemWorkstreamId: input.actionItemWorkstreamId }),
        ...(input.confirmation === undefined ? {} : { confirmation: input.confirmation }),
        ...(input.inDiscoveryRun === undefined ? {} : { inDiscoveryRun: input.inDiscoveryRun }),
        recentInvocations,
        approvalUsesToday,
        ...(workspaceId === undefined ? {} : { workspaceId }),
      },
      this.#standingApprovals(),
      sha256,
    );
    const payloadHash = payloadHashOf(input.payload, sha256);
    const risk =
      input.action === undefined
        ? 'read'
        : (input.binding?.actions.find((entry) => entry.name === input.action)?.risk ?? 'read');

    if (risk !== 'read') {
      const actor: Actor = context.actor;
      this.#store.command({ actor }, (tx) => {
        tx.event({
          type: 'policy.evaluated',
          entity: {
            kind: input.binding === undefined ? 'policy' : 'connector_binding',
            id: bindingId ?? 'policy',
          },
          after: {
            method: input.method,
            ...(input.action === undefined ? {} : { action: input.action }),
            risk,
            result: decision.kind,
            payloadHash,
            ...(decision.kind === 'deny' ? { code: decision.code } : {}),
            ...(decision.kind === 'allow'
              ? { via: decision.via, approvalId: decision.approvalId }
              : {}),
          },
          ...(input.actionItemWorkstreamId === undefined
            ? {}
            : { correlationId: input.actionItemWorkstreamId }),
        });
      });
    }
    return { decision, payloadHash, risk };
  }

  /**
   * `connectors.invoke` (05 §10.1, 04 §7.2 and §7.3):
   * - `deny` throws the rule's error;
   * - `confirm` returns `pending_confirmation` with the idempotent request, unless an approved
   *   confirmation for the exact payload hash is consumed;
   * - an approved confirmation presented with a changed payload fails `E_PAYLOAD_CHANGED` and
   *   creates a new confirmation request (AC-04-05).
   */
  async invoke(context: HandlerContext, params: InvokeParams): Promise<InvokeResult> {
    const payload = params.input ?? {};
    const row = rowOf(this.#store, params.binding);
    const binding =
      row === undefined ? undefined : (this.#catalog(row) ?? uninstalledManifest(row));
    const label = binding?.label ?? params.binding;

    const { workstreamId, actionItemWorkstreamId } = this.#store.read((tx) => {
      const visibility = new Visibility(tx, context);
      const workstreamId =
        params.workstream === undefined
          ? undefined
          : findWorkstream(tx, visibility, params.workstream).id;
      const item =
        params.actionItemId === undefined ? undefined : tx.get('action_items', params.actionItemId);
      if (params.actionItemId !== undefined && item === undefined) {
        throw new CoreError('E_NOT_FOUND', `no action item ${params.actionItemId}`, [
          'Run `cc-axi items list` to find one',
        ]);
      }
      return { workstreamId, actionItemWorkstreamId: item?.workstreamId };
    });

    const { decision, payloadHash, risk } = this.evaluate(context, {
      method: 'connectors.invoke',
      humanOnly: false,
      requiredScope: 'connectors:read',
      ...(binding === undefined ? {} : { binding }),
      action: params.action,
      payload,
      ...(workstreamId === undefined ? {} : { workstreamId }),
      ...(actionItemWorkstreamId === undefined ? {} : { actionItemWorkstreamId }),
    });

    if (decision.kind === 'deny') {
      throw new CoreError(decision.code, decision.message, decision.help);
    }
    if (binding === undefined || row === undefined) {
      throw new CoreError('E_PERMISSION', `no connector binding ${params.binding}`, []);
    }

    const named =
      params.confirmationId === undefined
        ? undefined
        : readConfirmation(this.#store, this.#clock, params.confirmationId);
    if (named !== undefined && !this.#isFor(named, binding, params.action)) {
      throw new CoreError(
        'E_USAGE',
        `confirmation ${named.id} is not for ${params.action} on ${label}`,
        ['Pass the confirmation ID returned for this action and payload'],
      );
    }
    if (named !== undefined && named.status !== 'pending' && named.status !== 'approved') {
      throw confirmationNotPending(named);
    }

    if (decision.kind === 'confirm') {
      const approved = named ?? this.#latestApproved(binding.bindingId, params.action);
      if (approved !== undefined && approved.status === 'approved') {
        if (approved.payloadHash === payloadHash) {
          consumeConfirmation(this.#store, this.#clock, approved.id, context.actor);
          return this.#run(context, binding, params, payload, approved.id);
        }
        // AC-04-05: the approved draft's text changed before sending. The old approval is
        // single-use and cannot send the new text; ask for a new confirmation.
        consumeConfirmation(this.#store, this.#clock, approved.id, context.actor);
        const next = this.#request(context, binding, params, payload, risk);
        throw payloadChangedError(approved.id, approved.payloadHash, payloadHash, next.id);
      }
      if (named !== undefined && named.status === 'pending') {
        if (named.payloadHash === payloadHash) {
          return {
            binding: label,
            action: params.action,
            status: 'pending_confirmation',
            confirmation: named.id,
            expires: named.expiresAt,
          };
        }
        const next = this.#request(context, binding, params, payload, risk);
        throw payloadChangedError(named.id, named.payloadHash, payloadHash, next.id);
      }
      const request = this.#request(context, binding, params, payload, risk);
      return {
        binding: label,
        action: params.action,
        status: 'pending_confirmation',
        confirmation: request.id,
        expires: request.expiresAt,
      };
    }

    if (named !== undefined && named.status === 'approved' && named.payloadHash !== payloadHash) {
      consumeConfirmation(this.#store, this.#clock, named.id, context.actor);
      const next = this.#request(context, binding, params, payload, risk);
      throw payloadChangedError(named.id, named.payloadHash, payloadHash, next.id);
    }
    return this.#run(context, binding, params, payload, named?.id);
  }

  #isFor(request: ConfirmationRequest, binding: BindingPolicyInfo, action: string): boolean {
    return (
      request.subject.kind === 'connector_action' &&
      request.subject.bindingId === binding.bindingId &&
      request.subject.action === action
    );
  }

  #latestApproved(
    bindingId: BindingPolicyInfo['bindingId'],
    action: string,
  ): ConfirmationRequest | undefined {
    const row = this.#store.read((tx) =>
      tx
        .list('confirmations')
        .filter(
          (entry) =>
            entry.status === 'approved' &&
            entry.subject.kind === 'connector_action' &&
            entry.subject.bindingId === bindingId &&
            entry.subject.action === action,
        )
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
        .at(0),
    );
    return row === undefined ? undefined : confirmationFromRow(row);
  }

  #request(
    context: HandlerContext,
    binding: BindingPolicyInfo,
    params: InvokeParams,
    payload: Record<string, unknown>,
    risk: ConnectorActionInfo['risk'],
  ): ConfirmationRequest {
    const action = binding.actions.find((entry) => entry.name === params.action);
    const subjectRiskClass = action?.risk ?? risk;
    const { confirmation } = createConfirmation(this.#store, this.#clock, {
      requestedBy: context.actor,
      subject: {
        kind: 'connector_action',
        bindingId: binding.bindingId,
        action: params.action,
        risk: subjectRiskClass,
      },
      payload,
      bindingLabel: binding.label,
      ...(params.actionItemId === undefined ? {} : { actionItemId: params.actionItemId }),
      ...(this.#ttlMs === undefined ? {} : { ttlMs: this.#ttlMs }),
    });
    return confirmation;
  }

  /**
   * Runs an approved confirmation's stored payload once (04 §7.3 rule 2). The user already
   * confirmed this exact payload, so approval does not re-run invocation-time policy checks
   * (manifest, rate limit); it consumes the single-use approval and dispatches the stored
   * payload. Without a Connector Host (P2-02) nothing runs yet: the confirmation stays
   * `approved` until the runner that invokes the action consumes it then. Non-connector
   * subjects stay `approved` for their own runners (calendar, discovery, P2-07/P6).
   */
  async runApproved(
    context: HandlerContext,
    request: ConfirmationRequest,
  ): Promise<ConfirmationRequest> {
    const subject = request.subject;
    if (subject.kind !== 'connector_action' || this.#executor === undefined) return request;
    const binding = this.binding(subject.bindingId);
    if (binding === undefined) return request;
    consumeConfirmation(this.#store, this.#clock, request.id, context.actor);
    await this.#run(
      context,
      binding,
      { binding: binding.label, action: subject.action },
      request.payload ?? {},
      request.id,
    );
    return readConfirmation(this.#store, this.#clock, request.id);
  }

  async #run(
    context: HandlerContext,
    binding: BindingPolicyInfo,
    params: InvokeParams,
    payload: Record<string, unknown>,
    confirmationId?: ConfirmationId,
  ): Promise<InvokeResult> {
    if (this.#executor === undefined) {
      throw new CoreError(
        'E_NOT_FOUND',
        `the Connector Host is not installed in this build, so ${params.action} cannot run yet`,
        ['The Connector Host arrives in P2-02 (05 §10)'],
      );
    }
    const action = binding.actions.find((entry) => entry.name === params.action);
    if (action === undefined) {
      throw new CoreError('E_PERMISSION', `no connector action ${params.action}`, []);
    }
    const result = await this.#executor({
      binding,
      action,
      input: payload,
      actor: context.actor,
      ...(confirmationId === undefined ? {} : { confirmationId }),
      ...(params.actionItemId === undefined ? {} : { actionItemId: params.actionItemId }),
      ...(params.reason === undefined ? {} : { reason: params.reason }),
    });
    return {
      binding: binding.label,
      action: params.action,
      status: result.status,
      ...(result.runId === undefined ? {} : { runId: result.runId }),
      ...(result.output === undefined ? {} : { output: result.output }),
    };
  }
}
