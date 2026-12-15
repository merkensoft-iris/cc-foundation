/**
 * Standing approvals in Settings → Approvals (04 §7.4 rule 4, 09 P2-01):
 * `approvals.list` (read, filtered by workstream visibility), `approvals.grant` (human-only,
 * Tier H) and `approvals.revoke` (human-only, Tier R).
 */
import { canonicalJson, standingApprovalGrantProblem } from '@cc/policy';
import { methods } from '@cc/schemas';
import type { Store } from '@cc/store';

import type { Clock } from '../clock.js';
import { approvalFromRow } from '../confirmations.js';
import type { Dispatcher } from '../dispatch.js';
import { CoreError } from '../errors.js';
import { limitOf, Visibility } from './common.js';
import { newId } from '../ids.js';
import type { PolicyEngine } from '../policy.js';
import { seesStandingApproval } from '../policy-visibility.js';

function sameHashes(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = [...(a ?? [])].sort();
  const right = [...(b ?? [])].sort();
  return left.length === right.length && left.every((hash, index) => hash === right[index]);
}

export function registerApprovalHandlers(
  dispatcher: Dispatcher,
  store: Store,
  clock: Clock,
  engine: PolicyEngine,
): void {
  const bindingWorkstreams = (bindingId: string): readonly string[] | undefined =>
    engine.bindingWorkstreams(bindingId);

  dispatcher.register(methods.approvalsList, (params, context) => {
    const binding = params.binding === undefined ? undefined : engine.binding(params.binding);
    if (params.binding !== undefined && binding === undefined) {
      throw new CoreError('E_NOT_FOUND', `no connector binding ${params.binding}`, [
        'Run `cc-axi connectors actions` to list the bindings',
      ]);
    }
    return store.read((tx) => {
      const visibility = new Visibility(tx, context);
      const matches = tx
        .list('standing_approvals')
        .filter((row) => binding === undefined || row.bindingId === binding.bindingId)
        .filter((row) => seesStandingApproval(visibility, context, row, bindingWorkstreams))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
      return {
        approvals: matches.slice(0, limitOf(params)).map(approvalFromRow),
        total: matches.length,
      };
    });
  });

  dispatcher.register(methods.approvalsGrant, (params, context) => {
    const binding = engine.binding(params.binding);
    if (binding === undefined) {
      throw new CoreError('E_NOT_FOUND', `no connector binding ${params.binding}`, [
        'Run `cc-axi connectors actions` to list the bindings',
      ]);
    }
    const action = binding.actions.find((entry) => entry.name === params.action);
    if (action === undefined) {
      throw new CoreError(
        'E_PERMISSION',
        `no connector action ${params.action} on binding ${binding.label} in its installed manifest`,
        ['Check the action name with `cc-axi connectors actions`'],
      );
    }
    if (action.risk !== params.risk) {
      throw new CoreError(
        'E_USAGE',
        `action ${params.action} has risk ${action.risk} in the installed manifest, not ${params.risk}`,
        ["Pass the action's manifest risk class (05 §5)"],
      );
    }
    const problem = standingApprovalGrantProblem({
      connectorId: binding.connectorId,
      action: params.action,
      risk: params.risk,
      constraints: params.constraints,
      ...(params.payloadHashes === undefined ? {} : { payloadHashes: params.payloadHashes }),
    });
    if (problem !== undefined) {
      throw new CoreError('E_FORBIDDEN', problem, [
        'See 04 §7.4 for the standing approvals v1 allows',
      ]);
    }
    if (Date.parse(params.expiresAt) <= clock.now().getTime()) {
      throw new CoreError('E_USAGE', 'expiresAt must be in the future', [
        'Pass an RFC 3339 UTC timestamp after now',
      ]);
    }
    const constraintsKey = canonicalJson(params.constraints);
    const existing = store.read((tx) =>
      tx
        .list('standing_approvals')
        .find(
          (row) =>
            row.bindingId === binding.bindingId &&
            row.action === params.action &&
            row.risk === params.risk &&
            canonicalJson(row.constraints) === constraintsKey &&
            sameHashes(row.payloadHashes, params.payloadHashes) &&
            Date.parse(row.expiresAt) > clock.now().getTime(),
        ),
    );
    if (existing !== undefined) {
      return { status: 'no-op' as const, approval: approvalFromRow(existing) };
    }

    const nowIso = clock.now().toISOString();
    const approval = store.command({ actor: context.actor }, (tx) => {
      const row = tx.insert('standing_approvals', {
        id: newId('sap', clock),
        bindingId: binding.bindingId,
        action: params.action,
        risk: params.risk,
        constraints: params.constraints,
        ...(params.payloadHashes === undefined ? {} : { payloadHashes: params.payloadHashes }),
        createdAt: nowIso,
        expiresAt: params.expiresAt,
        createdBy: { kind: 'user' },
        updatedAt: nowIso,
        updatedBy: { kind: 'user' },
        version: 1,
      });
      tx.event({
        type: 'standing_approval.granted',
        entity: { kind: 'standing_approval', id: row.id },
        after: {
          bindingId: row.bindingId,
          action: row.action,
          risk: row.risk,
          expiresAt: row.expiresAt,
        },
      });
      return row;
    });
    return { status: 'ok' as const, approval: approvalFromRow(approval) };
  });

  dispatcher.register(methods.approvalsRevoke, (params, context) => {
    const existing = store.read((tx) => tx.get('standing_approvals', params.id));
    if (existing === undefined) {
      throw new CoreError('E_NOT_FOUND', `no standing approval ${params.id}`, [
        'Open Settings → Approvals to see the standing approvals',
      ]);
    }
    store.command({ actor: context.actor }, (tx) => {
      tx.remove('standing_approvals', params.id, existing.version);
      tx.event({
        type: 'standing_approval.revoked',
        entity: { kind: 'standing_approval', id: params.id },
        before: {
          bindingId: existing.bindingId,
          action: existing.action,
          risk: existing.risk,
        },
      });
    });
    return { status: 'ok' as const };
  });
}
