/**
 * The confirmation methods of 04 §7.3 (09 P2-01):
 * - `confirmations.list`, `confirmations.get` and `confirmations.wait` read the store for any
 *   caller with `read`, filtered to the workstreams and sensitivity the principal may see
 *   (07 §5, C-03-03); a hidden request is `E_NOT_FOUND`, so its existence never leaks.
 * - `confirmations.approve` and `confirmations.deny` are human-only (04 §4.3, AC-04-04):
 *   agents get `E_HUMAN_REQUIRED` with the deep link. Approving a `write_external`,
 *   `send_publish`, `destructive` or `credential` request from the UI is Tier H and returns a
 *   shell confirmation intent first (`confirm-previews.ts`, C-04-12).
 */
import { methods } from '@cc/schemas';
import type { Store } from '@cc/store';

import type { Clock } from '../clock.js';
import {
  approveConfirmation,
  confirmationFromRow,
  denyConfirmation,
  expireDueConfirmations,
} from '../confirmations.js';
import type { Dispatcher, HandlerContext } from '../dispatch.js';
import { CoreError } from '../errors.js';
import { limitOf, Visibility } from './common.js';
import type { PolicyEngine } from '../policy.js';
import { seesConfirmation } from '../policy-visibility.js';

/** How often `confirmations.wait` looks at the request again. */
export const WAIT_POLL_MS = 1000;

function readVisibleConfirmation(
  store: Store,
  clock: Clock,
  id: string,
  context: HandlerContext,
  bindingWorkstreams: (bindingId: string) => readonly string[] | undefined,
) {
  expireDueConfirmations(store, clock, id);
  return store.read((tx) => {
    const row = tx.get('confirmations', id);
    if (
      row === undefined ||
      !seesConfirmation(tx, new Visibility(tx, context), context, row, bindingWorkstreams)
    ) {
      throw new CoreError('E_NOT_FOUND', `no confirmation ${id}`, [
        'A confirmation ID comes from a pending_confirmation result, or `cc-axi confirmations list`',
      ]);
    }
    return confirmationFromRow(row);
  });
}

export function registerConfirmationHandlers(
  dispatcher: Dispatcher,
  store: Store,
  clock: Clock,
  engine: PolicyEngine,
): void {
  const bindingWorkstreams = (bindingId: string): readonly string[] | undefined =>
    engine.bindingWorkstreams(bindingId);

  dispatcher.register(methods.confirmationsList, (params, context) => {
    expireDueConfirmations(store, clock);
    return store.read((tx) => {
      const visibility = new Visibility(tx, context);
      const matches = tx
        .list('confirmations')
        .filter((row) => params.status === undefined || row.status === params.status)
        .filter((row) => seesConfirmation(tx, visibility, context, row, bindingWorkstreams))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
      return {
        confirmations: matches.slice(0, limitOf(params)).map(confirmationFromRow),
        total: matches.length,
      };
    });
  });

  dispatcher.register(methods.confirmationsGet, (params, context) => ({
    confirmation: readVisibleConfirmation(store, clock, params.id, context, bindingWorkstreams),
  }));

  dispatcher.register(methods.confirmationsApprove, async (params, context) => {
    const { confirmation, changed } = approveConfirmation(store, clock, {
      id: params.id,
      ...(params.payloadHash === undefined ? {} : { payloadHash: params.payloadHash }),
      ...(params.editedPayload === undefined ? {} : { editedPayload: params.editedPayload }),
      ...(params.decisionNote === undefined ? {} : { decisionNote: params.decisionNote }),
    });
    if (!changed) return { status: 'no-op' as const, confirmation };
    const after = await engine.runApproved(context, confirmation);
    return { status: 'ok' as const, confirmation: after };
  });

  dispatcher.register(methods.confirmationsDeny, (params) => {
    const { confirmation, changed } = denyConfirmation(store, clock, {
      id: params.id,
      ...(params.decisionNote === undefined ? {} : { decisionNote: params.decisionNote }),
    });
    return { status: changed ? ('ok' as const) : ('no-op' as const), confirmation };
  });

  dispatcher.register(methods.confirmationsWait, async (params, context) => {
    // Waits count the clock's timer ticks rather than reading its time, so a test clock that
    // stands still still times out.
    let left = params.timeoutSeconds * 1000;
    let confirmation = readVisibleConfirmation(
      store,
      clock,
      params.id,
      context,
      bindingWorkstreams,
    );
    while (confirmation.status === 'pending') {
      if (left <= 0) return { confirmation, timedOut: true };
      const step = Math.min(WAIT_POLL_MS, left);
      await new Promise<void>((resolve) => {
        clock.setTimeout(resolve, step);
      });
      left -= step;
      confirmation = readVisibleConfirmation(store, clock, params.id, context, bindingWorkstreams);
    }
    return { confirmation, timedOut: false };
  });
}
