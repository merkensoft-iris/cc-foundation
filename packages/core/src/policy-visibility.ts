/**
 * Workstream and sensitivity visibility of Policy Engine records (07 §5, C-03-03, 04 §7.3–§7.4).
 * A principal sees a confirmation or standing approval only when every workstream it touches is
 * in its filter, and sensitive workstreams or items only with `sensitiveAccess`.
 */
import type { ActionItem } from '@cc/schemas';
import type { ConfirmationRow, ReadTx, StandingApprovalRow } from '@cc/store';

import type { HandlerContext } from './dispatch.js';
import type { Visibility } from './handlers/common.js';

export function seesActionItem(
  visibility: Visibility,
  context: HandlerContext,
  item: ActionItem,
): boolean {
  if (!visibility.record(item)) return false;
  return (
    item.privacy !== 'sensitive' ||
    context.principal === undefined ||
    context.principal.sensitiveAccess
  );
}

function subjectWorkstreams(
  tx: ReadTx,
  row: ConfirmationRow,
  bindingWorkstreams: (bindingId: string) => readonly string[] | undefined,
): readonly string[] {
  const subject = row.subject;
  switch (subject.kind) {
    case 'connector_action':
      return bindingWorkstreams(subject.bindingId) ?? [];
    case 'calendar_batch':
      return subject.seriesIds.flatMap(
        (seriesId) => tx.get('meeting_series', seriesId)?.workstreamIds ?? [],
      );
    case 'discovery_step': {
      const itemId = tx.get('runs', subject.runId)?.actionItemId;
      const item = itemId === undefined ? undefined : tx.get('action_items', itemId);
      return item === undefined ? [] : [item.workstreamId];
    }
    case 'session_create':
      return [];
  }
}

export function seesConfirmation(
  tx: ReadTx,
  visibility: Visibility,
  context: HandlerContext,
  row: ConfirmationRow,
  bindingWorkstreams: (bindingId: string) => readonly string[] | undefined,
): boolean {
  if (row.actionItemId !== undefined) {
    const item = tx.get('action_items', row.actionItemId);
    if (item === undefined || !seesActionItem(visibility, context, item)) return false;
  }
  const targets = [
    ...subjectWorkstreams(tx, row, bindingWorkstreams),
    ...(row.actionItemId === undefined
      ? []
      : [tx.get('action_items', row.actionItemId)?.workstreamId]),
  ].filter((id): id is string => id !== undefined);
  if (targets.length === 0) {
    return context.principal === undefined || context.principal.workstreamFilter === 'all';
  }
  return [...new Set(targets)].every((id) => visibility.workstream(id));
}

export function seesStandingApproval(
  visibility: Visibility,
  context: HandlerContext,
  row: StandingApprovalRow,
  bindingWorkstreams: (bindingId: string) => readonly string[] | undefined,
): boolean {
  const targets = bindingWorkstreams(row.bindingId) ?? [];
  if (targets.length === 0) {
    return context.principal === undefined || context.principal.workstreamFilter === 'all';
  }
  return targets.every((id) => visibility.workstream(id));
}
