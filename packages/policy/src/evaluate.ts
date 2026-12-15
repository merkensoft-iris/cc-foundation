/**
 * The Policy Engine's evaluation order (docs/design/04-platform.md §7.2, C-04-01, C-05-02).
 * The first rule that decides wins:
 *
 * 1. Human-only operation and actor is not `user`: deny `E_HUMAN_REQUIRED`.
 * 2. Agent actor lacks the scope (method scope, or `connectors:invoke` for a non-read action):
 *    deny `E_FORBIDDEN`.
 * 3. Agent actor's workstream filter or sensitive access excludes the binding's workstreams
 *    or a named target workstream/item, or the named workstream is not served by the binding:
 *    deny `E_FORBIDDEN`.
 * 4. Connector action missing from the installed manifest, or an OAuth scope the binding was
 *    not granted: deny `E_PERMISSION`.
 * 5. Rate limit exceeded: deny `E_RATE_LIMIT` with a retry time.
 * 6. Risk class: `read`/`write_internal`/`write_external_draft` allow; `write_external` allows
 *    under a standing approval, else confirms; `send_publish` allows only on an exact
 *    pre-approved payload hash (or the ticket run, §7.4 rule 5), else confirms; `destructive`
 *    confirms with a typed reason (standing approval only for CC-owned calendar deletes);
 *    `credential` confirms only inside a discovery run, else denies; `financial` denies.
 * 7. `confirmation: 'always'` on the step, the binding override or the manifest turns any
 *    `allow` above into `confirm`.
 */
import type { RiskClass, StandingApproval } from '@cc/schemas';

import { standingApprovalCovers } from './approvals.js';
import { payloadHashOf } from './canonical.js';
import type {
  BindingPolicyInfo,
  ConnectorActionInfo,
  PolicyActor,
  PolicyDecision,
  PolicyOperation,
} from './types.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

function deny(
  code: Extract<PolicyDecision, { kind: 'deny' }>['code'],
  message: string,
  help: readonly string[],
  retryAt?: string,
): PolicyDecision {
  return { kind: 'deny', code, message, help, ...(retryAt === undefined ? {} : { retryAt }) };
}

function confirm(risk: RiskClass): PolicyDecision {
  return { kind: 'confirm', risk, reasonRequired: risk === 'destructive' };
}

function missingScope(actor: PolicyActor, scope: string, what: string): PolicyDecision | undefined {
  if (actor.kind !== 'agent' || actor.scopes.includes(scope)) return undefined;
  return deny('E_FORBIDDEN', `principal ${actor.principalName} lacks scope ${scope} for ${what}`, [
    'Ask the user to change this principal in Settings → Agent access',
  ]);
}

function checkWorkstreamFilter(
  actor: PolicyActor,
  binding: BindingPolicyInfo | undefined,
  operation: PolicyOperation,
): PolicyDecision | undefined {
  if (actor.kind !== 'agent') return undefined;
  const refuse = (reason: string): PolicyDecision =>
    deny(
      'E_FORBIDDEN',
      `principal ${actor.principalName} is not allowed on the workstreams of ${operation.method}: ${reason}`,
      [
        `Allowed workstreams: ${actor.workstreamFilter === 'all' ? 'all non-sensitive' : actor.workstreamFilter.join(', ') || '(none)'}`,
        'Ask the user to widen its workstream filter or sensitive access in Settings → Agent access',
      ],
    );

  if (operation.actionItemSensitive === true && !actor.sensitiveAccess) {
    return refuse('the action item is marked sensitive');
  }

  const bindingTargets = binding?.workstreamIds ?? [];
  const explicit = [operation.workstreamId, operation.actionItemWorkstreamId].filter(
    (id): id is NonNullable<typeof id> => id !== undefined,
  );
  // A caller-named workstream narrows within the binding's workstreams; it never replaces them.
  if (
    binding !== undefined &&
    bindingTargets.length > 0 &&
    explicit.some((id) => !bindingTargets.includes(id))
  ) {
    return refuse(`binding ${binding.label} does not serve the named workstream`);
  }

  const targets = [...new Set([...bindingTargets, ...explicit])];
  if (targets.length === 0) {
    return actor.workstreamFilter === 'all'
      ? undefined
      : refuse('the principal is restricted to named workstreams');
  }
  const sees = (id: (typeof targets)[number]): boolean => {
    if (actor.workstreamFilter !== 'all' && !actor.workstreamFilter.includes(id)) return false;
    const privacy = operation.workstreamPrivacy?.[id];
    if (privacy === undefined) return false;
    return privacy !== 'sensitive' || actor.sensitiveAccess;
  };
  const excluded = targets.filter((id) => !sees(id));
  if (excluded.length === 0) return undefined;
  // Never name the excluded workstreams: a sensitive one's ID is itself hidden (07 §5).
  return refuse(
    `${String(excluded.length)} target workstream(s) are outside its filter or sensitive access`,
  );
}

function checkManifest(
  binding: BindingPolicyInfo | undefined,
  actionName: string,
): { readonly action: ConnectorActionInfo } | { readonly decision: PolicyDecision } {
  if (binding === undefined) {
    return {
      decision: deny('E_PERMISSION', `no connector binding for ${actionName}`, [
        'Check the binding label or ID with `cc-axi connectors actions`',
      ]),
    };
  }
  const action = binding.actions.find((entry) => entry.name === actionName);
  if (action === undefined) {
    return {
      decision: deny(
        'E_PERMISSION',
        `no connector action ${actionName} on binding ${binding.label} in its installed manifest`,
        ['The action is missing from the installed connector manifest (04 §7.2 rule 4)'],
      ),
    };
  }
  const missing = (action.requiredOAuthScopes ?? []).filter(
    (scope) => !binding.grantedScopes.includes(scope),
  );
  if (missing.length > 0) {
    return {
      decision: deny(
        'E_PERMISSION',
        `binding ${binding.label} was not granted the OAuth scope(s) ${missing.join(', ')} needed by ${actionName}`,
        ['Reconnect the binding in Settings → Connectors and grant the missing scopes (05 §8)'],
      ),
    };
  }
  return { action };
}

function checkRateLimit(
  action: ConnectorActionInfo,
  recent: readonly string[],
  nowMs: number,
): PolicyDecision | undefined {
  const { perMinute, perHour } = action.rateLimit ?? {};
  const inWindow = (windowMs: number): number[] =>
    recent
      .map((stamp) => Date.parse(stamp))
      .filter((at) => !Number.isNaN(at) && at > nowMs - windowMs && at <= nowMs)
      .sort((a, b) => a - b);
  if (perMinute !== undefined) {
    const hits = inWindow(MINUTE_MS);
    if (hits.length >= perMinute) {
      const retryAt = new Date((hits[hits.length - perMinute] ?? nowMs) + MINUTE_MS).toISOString();
      return deny(
        'E_RATE_LIMIT',
        `${action.name} exceeds its limit of ${String(perMinute)} per minute`,
        [`Retry at ${retryAt}`],
        retryAt,
      );
    }
  }
  if (perHour !== undefined) {
    const hits = inWindow(HOUR_MS);
    if (hits.length >= perHour) {
      const retryAt = new Date((hits[hits.length - perHour] ?? nowMs) + HOUR_MS).toISOString();
      return deny(
        'E_RATE_LIMIT',
        `${action.name} exceeds its limit of ${String(perHour)} per hour`,
        [`Retry at ${retryAt}`],
        retryAt,
      );
    }
  }
  return undefined;
}

/** Evaluates one operation against the standing approvals, in the order of 04 §7.2. */
export function evaluatePolicy(
  operation: PolicyOperation,
  standingApprovals: readonly StandingApproval[],
  sha256: (text: string) => string,
): PolicyDecision {
  // 1. Human-only.
  if (operation.humanOnly && operation.actor.kind !== 'user') {
    return deny('E_HUMAN_REQUIRED', `${operation.method} is human-only`, [
      'Only the user can do this, in the app (04 §4.3)',
    ]);
  }

  const { binding } = operation;
  const actionName = operation.action;

  // 2. Scopes.
  if (operation.requiredScope !== undefined) {
    const refused = missingScope(operation.actor, operation.requiredScope, operation.method);
    if (refused !== undefined) return refused;
  }
  const knownAction =
    binding !== undefined && actionName !== undefined
      ? binding.actions.find((entry) => entry.name === actionName)
      : undefined;
  if (knownAction !== undefined && knownAction.risk !== 'read') {
    const refused = missingScope(operation.actor, 'connectors:invoke', operation.method);
    if (refused !== undefined) return refused;
  }

  // 3. Workstream filter.
  const filtered = checkWorkstreamFilter(operation.actor, binding, operation);
  if (filtered !== undefined) return filtered;

  // 4. Installed manifest and granted OAuth scopes.
  let action: ConnectorActionInfo | undefined = knownAction;
  if (actionName !== undefined) {
    const checked = checkManifest(binding, actionName);
    if ('decision' in checked) return checked.decision;
    action = checked.action;
  }

  const nowMs = Date.parse(operation.now);

  // 5. Rate limit.
  if (action !== undefined) {
    const limited = checkRateLimit(action, operation.recentInvocations ?? [], nowMs);
    if (limited !== undefined) return limited;
  }

  // 6. Risk class.
  let decision: PolicyDecision;
  if (action === undefined) {
    decision = { kind: 'allow', via: 'risk' };
  } else {
    const payload = operation.payload ?? {};
    const payloadHash = payloadHashOf(payload, sha256);
    const covering = standingApprovals.find((approval) =>
      standingApprovalCovers({
        approval,
        binding: binding as BindingPolicyInfo,
        action,
        payload,
        payloadHash,
        nowMs,
        usedToday: operation.approvalUsesToday?.[approval.id] ?? 0,
        ...(operation.workspaceHash === undefined
          ? {}
          : { workspaceHash: operation.workspaceHash }),
        ...(operation.ccCalendarEvents === undefined
          ? {}
          : { ccCalendarEvents: operation.ccCalendarEvents }),
      }),
    );
    switch (action.risk) {
      case 'read':
      case 'write_internal':
      case 'write_external_draft':
        decision = { kind: 'allow', via: 'risk' };
        break;
      case 'write_external':
        decision =
          covering === undefined
            ? confirm('write_external')
            : { kind: 'allow', via: 'standing_approval', approvalId: covering.id };
        break;
      case 'send_publish':
        decision =
          covering === undefined
            ? confirm('send_publish')
            : {
                kind: 'allow',
                via:
                  covering.payloadHashes === undefined
                    ? 'standing_approval'
                    : 'preapproved_payload',
                approvalId: covering.id,
              };
        break;
      case 'destructive':
        decision =
          covering === undefined
            ? confirm('destructive')
            : { kind: 'allow', via: 'standing_approval', approvalId: covering.id };
        break;
      case 'credential':
        decision =
          operation.inDiscoveryRun === true
            ? confirm('credential')
            : deny(
                'E_FORBIDDEN',
                `credential action ${action.name} is allowed only inside a connector discovery run`,
                ['Start connector discovery in the app (06 §4)'],
              );
        break;
      case 'financial':
        decision = deny('E_FORBIDDEN', 'financial actions are not allowed in v1 (04 §7.1)', []);
        break;
    }
  }

  // 7. `confirmation: 'always'` (step, binding override, or manifest) only makes it stricter.
  if (
    decision.kind === 'allow' &&
    action !== undefined &&
    binding !== undefined &&
    (operation.confirmation === 'always' ||
      binding.confirmationOverrides[action.name] === 'always' ||
      action.confirmation === 'always')
  ) {
    return confirm(action.risk);
  }
  return decision;
}
