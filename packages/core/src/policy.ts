/**
 * The core's Policy Engine (04 §7, C-04-01, C-05-02, C-04-07):
 * - reads the binding's installed manifest actions from `ConnectorCatalog` (the Connector Host
 *   of P2-02 supplies it; tests supply fixture manifests) and validates `input` against the
 *   action's `inputSchema` once the policy rules have not denied the caller (05 §5, §10.1);
 * - evaluates every invoke through `@cc/policy` in the order of 04 §7.2, with server-derived
 *   workstream privacy, workspace hash and CC-owned calendar events;
 * - records every non-`read` evaluation as a `policy.evaluated` domain event;
 * - turns `confirm` into a payload-bound `ConfirmationRequest`, and consumes an approved
 *   confirmation once after its run succeeds, refusing a changed payload on a named
 *   confirmation with `E_PAYLOAD_CHANGED` and a new confirmation request (AC-04-05).
 */
import { createHash } from 'node:crypto';

import { localDate } from '@cc/domain';
import {
  evaluatePolicy,
  payloadHashOf,
  type BindingPolicyInfo,
  type CcCalendarEvent,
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
import type { ReadTx, Store } from '@cc/store';
import { Ajv2020 } from 'ajv/dist/2020.js';

import type { Clock } from './clock.js';
import {
  approvalFromRow,
  confirmationFromRow,
  confirmationNotPending,
  claimConfirmation,
  isClaimed,
  settleConfirmation,
  settleConfirmationIn,
  createConfirmation,
  payloadChangedError,
  readConfirmation,
} from './confirmations.js';
import type { HandlerContext } from './dispatch.js';
import { CoreError } from './errors.js';
import { findWorkstream, notFound, Visibility } from './handlers/common.js';
import { seesActionItem } from './policy-visibility.js';
import type { BindingRow } from './store-records.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** How often `connectors.invoke` with `waitSeconds` re-reads a pending confirmation. */
export const INVOKE_WAIT_POLL_MS = 1000;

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
  readonly waitSeconds?: number;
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

type InputValidator = (value: unknown) => string[];

function compileInputSchema(schema: Record<string, unknown>): InputValidator {
  const ajv = new Ajv2020({
    allErrors: true,
    strict: true,
    allowUnionTypes: true,
    validateFormats: false,
    code: { optimize: false },
  });
  const validate = ajv.compile(schema);
  return (value) => {
    if (validate(value)) return [];
    const issues = (validate.errors ?? []).map(
      (error) =>
        `${error.instancePath === '' ? '(root)' : error.instancePath.slice(1).replaceAll('/', '.')}: ${error.message ?? 'invalid'} (JSON Schema)`,
    );
    return [...new Set(issues)];
  };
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

/** CC meeting instances routed to each bound calendar, from the core's own records (02 §9). */
function ccCalendarEventsOf(tx: ReadTx): CcCalendarEvent[] {
  const seriesById = new Map(
    tx.list('meeting_series').map((series) => [series.id as string, series]),
  );
  return tx.list('meeting_instances').flatMap((instance) => {
    const series = seriesById.get(instance.seriesId);
    if (series === undefined) return [];
    return series.calendars.map((calendar) => ({
      instanceId: instance.id as string,
      seriesId: instance.seriesId as string,
      bindingId: calendar.bindingId as string,
      calendarId: calendar.calendarId,
      eventIds: instance.calendarEvents
        .filter(
          (event) =>
            event.bindingId === calendar.bindingId && event.calendarId === calendar.calendarId,
        )
        .map((event) => event.eventId),
    }));
  });
}

function sameRequester(a: Actor, b: Actor): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'agent' && b.kind === 'agent') return a.principalId === b.principalId;
  if (a.kind === 'system' && b.kind === 'system') return a.component === b.component;
  return true;
}

export class PolicyEngine {
  readonly #store: Store;
  readonly #clock: Clock;
  readonly #catalog: ConnectorCatalog;
  readonly #executor: ConnectorActionExecutor | undefined;
  readonly #ttlMs: number | undefined;
  readonly #validators = new WeakMap<Record<string, unknown>, InputValidator>();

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

  /** The workstreams a binding serves, for visibility filtering of policy records (07 §5). */
  bindingWorkstreams(bindingId: string): readonly string[] | undefined {
    const row = rowOf(this.#store, bindingId);
    if (row === undefined) return undefined;
    return (this.#catalog(row) ?? uninstalledManifest(row)).workstreamIds;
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

  #validateInput(action: ConnectorActionInfo, payload: Record<string, unknown>): void {
    const schema = action.inputSchema;
    if (schema === undefined) return;
    let validator = this.#validators.get(schema);
    if (validator === undefined) {
      try {
        validator = compileInputSchema(schema);
      } catch (error) {
        throw new CoreError(
          'E_PERMISSION',
          `action ${action.name} has an invalid inputSchema in its installed manifest`,
          [error instanceof Error ? error.message : String(error)],
        );
      }
      this.#validators.set(schema, validator);
    }
    const issues = validator(payload);
    if (issues.length > 0) {
      throw new CoreError(
        'E_USAGE',
        `input for ${action.name} does not match its inputSchema: ${issues.join('; ')}`,
        [`See the inputSchema of ${action.name} in its connector manifest (05 §5)`],
      );
    }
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
      readonly workstreamPrivacy?: Readonly<Record<string, 'normal' | 'sensitive'>>;
      readonly actionItemSensitive?: boolean;
      readonly confirmation?: 'policy' | 'always';
      readonly inDiscoveryRun?: boolean;
      /**
       * Checks the input once rules 1–6 did not deny it, before anything is recorded, so a
       * refused principal never learns the input schema and invalid input is never counted.
       */
      readonly validate?: () => void;
    },
  ): { decision: PolicyDecision; payloadHash: string; risk: ConnectorActionInfo['risk'] | 'read' } {
    const bindingId = input.binding?.bindingId;
    const { approvalUsesToday, recentInvocations } = this.#usage(bindingId, input.action);
    const snapshot = this.#store.read((tx) => ({
      workspaceId: tx.list('workspace', { limit: 1 })[0]?.id,
      ccCalendarEvents: ccCalendarEventsOf(tx),
    }));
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
                sensitiveAccess: context.principal.sensitiveAccess,
              },
        now,
        ...(input.binding === undefined ? {} : { binding: input.binding }),
        ...(input.action === undefined ? {} : { action: input.action }),
        payload: input.payload,
        ...(input.workstreamId === undefined ? {} : { workstreamId: input.workstreamId }),
        ...(input.actionItemWorkstreamId === undefined
          ? {}
          : { actionItemWorkstreamId: input.actionItemWorkstreamId }),
        ...(input.workstreamPrivacy === undefined
          ? {}
          : { workstreamPrivacy: input.workstreamPrivacy }),
        ...(input.actionItemSensitive === undefined
          ? {}
          : { actionItemSensitive: input.actionItemSensitive }),
        ...(input.confirmation === undefined ? {} : { confirmation: input.confirmation }),
        ...(input.inDiscoveryRun === undefined ? {} : { inDiscoveryRun: input.inDiscoveryRun }),
        recentInvocations,
        approvalUsesToday,
        ...(snapshot.workspaceId === undefined
          ? {}
          : { workspaceHash: sha256(snapshot.workspaceId) }),
        ccCalendarEvents: snapshot.ccCalendarEvents,
      },
      this.#standingApprovals(),
      sha256,
    );
    if (decision.kind !== 'deny') input.validate?.();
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
   *   confirmation for this exact payload hash and requester is run and consumed;
   * - a named approved confirmation presented with a changed payload fails `E_PAYLOAD_CHANGED`
   *   and creates a new confirmation request (AC-04-05); an unnamed invoke never consumes an
   *   approval made for another payload.
   */
  async invoke(context: HandlerContext, params: InvokeParams): Promise<InvokeResult> {
    const payload = params.input ?? {};
    if (params.reason !== undefined && params.reason.trim().length === 0) {
      throw new CoreError('E_USAGE', 'reason must not be blank', [
        'Pass a non-empty typed reason for a destructive action',
      ]);
    }
    const row = rowOf(this.#store, params.binding);
    const binding =
      row === undefined ? undefined : (this.#catalog(row) ?? uninstalledManifest(row));
    const label = binding?.label ?? params.binding;
    const manifestAction = binding?.actions.find((entry) => entry.name === params.action);

    const target = this.#store.read((tx) => {
      const visibility = new Visibility(tx, context);
      const workstreamId =
        params.workstream === undefined
          ? undefined
          : findWorkstream(tx, visibility, params.workstream).id;
      let actionItemWorkstreamId: WorkstreamId | undefined;
      let actionItemSensitive = false;
      let confirmation: 'policy' | 'always' | undefined;
      if (params.actionItemId !== undefined) {
        const item = tx.get('action_items', params.actionItemId);
        if (item === undefined || !seesActionItem(visibility, context, item)) {
          throw notFound('action item', params.actionItemId, 'cc-axi items list');
        }
        actionItemWorkstreamId = item.workstreamId;
        actionItemSensitive = item.privacy === 'sensitive';
        const step = item.execution.steps.find(
          (entry) =>
            entry.performer.kind === 'connector' &&
            binding !== undefined &&
            entry.performer.bindingId === binding.bindingId &&
            entry.performer.action === params.action,
        );
        if (step?.confirmation === 'always') confirmation = 'always';
      }
      const ids = new Set<string>([
        ...(binding?.workstreamIds ?? []),
        ...(workstreamId === undefined ? [] : [workstreamId as string]),
        ...(actionItemWorkstreamId === undefined ? [] : [actionItemWorkstreamId as string]),
      ]);
      const workstreamPrivacy: Record<string, 'normal' | 'sensitive'> = {};
      for (const id of ids) {
        const workstream = tx.get('workstreams', id);
        if (workstream !== undefined) workstreamPrivacy[id] = workstream.privacy;
      }
      return {
        workstreamId,
        actionItemWorkstreamId,
        actionItemSensitive,
        confirmation,
        workstreamPrivacy,
      };
    });

    const { decision, payloadHash, risk } = this.evaluate(context, {
      method: 'connectors.invoke',
      humanOnly: false,
      requiredScope: 'connectors:read',
      ...(binding === undefined ? {} : { binding }),
      action: params.action,
      payload,
      ...(target.workstreamId === undefined ? {} : { workstreamId: target.workstreamId }),
      ...(target.actionItemWorkstreamId === undefined
        ? {}
        : { actionItemWorkstreamId: target.actionItemWorkstreamId }),
      workstreamPrivacy: target.workstreamPrivacy,
      actionItemSensitive: target.actionItemSensitive,
      ...(target.confirmation === undefined ? {} : { confirmation: target.confirmation }),
      validate: () => {
        if (manifestAction !== undefined) this.#validateInput(manifestAction, payload);
      },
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
    if (
      named !== undefined &&
      context.actor.kind !== 'user' &&
      !sameRequester(named.requestedBy, context.actor)
    ) {
      // 04 §7.3 rule 2: an approval belongs to the operation its requester asked for. Another
      // principal can neither run it under its own actor nor burn it with a changed payload.
      throw new CoreError(
        'E_FORBIDDEN',
        `confirmation ${named.id} was requested by another principal`,
        ['Invoke the action without confirmationId to request your own confirmation'],
      );
    }
    if (named !== undefined && named.status !== 'pending' && named.status !== 'approved') {
      throw confirmationNotPending(named);
    }

    if (named !== undefined) {
      if (named.payloadHash !== payloadHash) {
        // AC-04-05: the named confirmation cannot run changed text. It is left as it is (an
        // approval stays valid for the payload it was made for) and a new request is created.
        if (named.status === 'approved') this.#assertSameRisk(named, manifestAction);
        const next = this.#request(context, binding, params, payload, risk);
        throw payloadChangedError(named.id, named.payloadHash, payloadHash, next.id);
      }
      if (named.status === 'pending') {
        return decision.kind === 'confirm'
          ? this.#waitForDecision(context, binding, params, named)
          : this.#pending(binding.label, params.action, named);
      }
      this.#assertSameRisk(named, manifestAction);
      return this.#runApprovedPayload(context, binding, params, named, manifestAction);
    }

    if (decision.kind === 'confirm') {
      // No confirmation ID named: only an approval for this exact payload hash and requester
      // may run; an approval for another payload is left untouched (04 §7.3 rule 2).
      const approved = this.#approvedForHash(
        binding.bindingId,
        params.action,
        payloadHash,
        context.actor,
      );
      if (
        approved !== undefined &&
        (manifestAction === undefined ||
          approved.subject.kind !== 'connector_action' ||
          approved.subject.risk === manifestAction.risk)
      ) {
        return this.#runApprovedPayload(context, binding, params, approved, manifestAction);
      }
      const request = this.#request(context, binding, params, payload, risk);
      return this.#waitForDecision(context, binding, params, request);
    }
    return this.#run(context, binding, params, payload, undefined);
  }

  #isFor(request: ConfirmationRequest, binding: BindingPolicyInfo, action: string): boolean {
    return (
      request.subject.kind === 'connector_action' &&
      request.subject.bindingId === binding.bindingId &&
      request.subject.action === action
    );
  }

  #assertSameRisk(request: ConfirmationRequest, action: ConnectorActionInfo | undefined): void {
    if (
      action !== undefined &&
      request.subject.kind === 'connector_action' &&
      request.subject.risk !== action.risk
    ) {
      throw new CoreError(
        'E_CONFLICT',
        `the risk of ${action.name} changed from ${request.subject.risk} to ${action.risk} after confirmation ${request.id} was created`,
        ['Invoke the action again so the Policy Engine confirms it at its current risk (04 §7.2)'],
      );
    }
  }

  #approvedForHash(
    bindingId: BindingPolicyInfo['bindingId'],
    action: string,
    payloadHash: string,
    actor: Actor,
  ): ConfirmationRequest | undefined {
    const row = this.#store.read((tx) =>
      tx
        .list('confirmations')
        .filter(
          (entry) =>
            entry.status === 'approved' &&
            entry.payloadHash === payloadHash &&
            sameRequester(entry.requestedBy, actor) &&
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
   * (manifest, rate limit); it dispatches the stored payload and consumes the approval only
   * after the run succeeds, so a missing host or a failed run never burns the approval.
   * Non-connector subjects stay `approved` for their own runners (calendar, discovery, P2-07/P6).
   */
  async runApproved(
    context: HandlerContext,
    request: ConfirmationRequest,
  ): Promise<ConfirmationRequest> {
    const subject = request.subject;
    if (subject.kind !== 'connector_action' || this.#executor === undefined) return request;
    const binding = this.binding(subject.bindingId);
    if (binding === undefined) return request;
    const action = binding.actions.find((entry) => entry.name === subject.action);
    if (action === undefined) {
      throw new CoreError('E_PERMISSION', `no connector action ${subject.action}`, []);
    }
    this.#assertSameRisk(request, action);
    // Another runner (an agent's invoke) may already hold the claim: the action runs once,
    // there, and this call reports the request as it now stands.
    const claimed = claimConfirmation(this.#store, this.#clock, request.id, context.actor);
    if (claimed === undefined) return readConfirmation(this.#store, this.#clock, request.id);
    await this.#runClaimed(
      context,
      binding,
      action,
      { binding: binding.label, action: subject.action },
      claimed,
    );
    return readConfirmation(this.#store, this.#clock, request.id);
  }

  async #runApprovedPayload(
    context: HandlerContext,
    binding: BindingPolicyInfo,
    params: InvokeParams,
    approved: ConfirmationRequest,
    action: ConnectorActionInfo | undefined,
  ): Promise<InvokeResult> {
    const claimed = claimConfirmation(this.#store, this.#clock, approved.id, context.actor);
    if (claimed === undefined) {
      throw confirmationNotPending(readConfirmation(this.#store, this.#clock, approved.id));
    }
    return this.#runClaimed(context, binding, action, params, claimed);
  }

  /**
   * Runs a claimed confirmation's stored payload, then settles the claim:
   * `consumed` after a successful run, counted toward rate limits (§7.2 rule 5), or back to
   * released (still `approved`) when the run throws or no Connector Host exists (04 §7.3 rule 6).
   */
  async #runClaimed(
    context: HandlerContext,
    binding: BindingPolicyInfo,
    action: ConnectorActionInfo | undefined,
    params: InvokeParams,
    claimed: ConfirmationRequest,
  ): Promise<InvokeResult> {
    let result: InvokeResult;
    try {
      result = await this.#run(context, binding, params, claimed.payload ?? {}, claimed.id);
    } catch (error) {
      settleConfirmation(this.#store, this.#clock, claimed.id, context.actor, 'released');
      throw error;
    }
    this.#store.command({ actor: context.actor, correlationId: claimed.id }, (tx) => {
      settleConfirmationIn(tx, this.#clock, claimed.id, context.actor, 'consumed');
      if (action === undefined) return;
      tx.event({
        type: 'policy.evaluated',
        entity: { kind: 'connector_binding', id: binding.bindingId },
        after: {
          method: 'connectors.invoke',
          action: action.name,
          risk: action.risk,
          result: 'allow',
          via: 'confirmation',
          confirmationId: claimed.id,
          payloadHash: claimed.payloadHash,
        },
      });
    });
    return result;
  }

  #pending(label: string, action: string, request: ConfirmationRequest): InvokeResult {
    return {
      binding: label,
      action,
      status: 'pending_confirmation',
      confirmation: request.id,
      expires: request.expiresAt,
    };
  }

  async #waitForDecision(
    context: HandlerContext,
    binding: BindingPolicyInfo,
    params: InvokeParams,
    request: ConfirmationRequest,
  ): Promise<InvokeResult> {
    let left = (params.waitSeconds ?? 0) * 1000;
    let current = request;
    // While another runner holds the claim, keep waiting: it either consumes the approval (this
    // call then reports E_CONFLICT) or releases it after a failed run.
    while ((current.status === 'pending' || isClaimed(current)) && left > 0) {
      const step = Math.min(INVOKE_WAIT_POLL_MS, left);
      await new Promise<void>((resolve) => {
        this.#clock.setTimeout(resolve, step);
      });
      left -= step;
      current = readConfirmation(this.#store, this.#clock, current.id);
    }
    if (current.status === 'pending') return this.#pending(binding.label, params.action, current);
    if (current.status !== 'approved') throw confirmationNotPending(current);
    const action = binding.actions.find((entry) => entry.name === params.action);
    this.#assertSameRisk(current, action);
    return this.#runApprovedPayload(context, binding, params, current, action);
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
