/**
 * The confirmation methods of 04 §7.3 (09 P2-01):
 * - `confirmations.list`, `confirmations.get` and `confirmations.wait` read the store for any
 *   caller with `read` (07 §7 `cc_confirmation_status`).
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
  denyConfirmation,
  listConfirmations,
  readConfirmation,
} from '../confirmations.js';
import type { Dispatcher } from '../dispatch.js';
import { limitOf } from './common.js';
import type { PolicyEngine } from '../policy.js';

/** How often `confirmations.wait` looks at the request again. */
export const WAIT_POLL_MS = 1000;

export function registerConfirmationHandlers(
  dispatcher: Dispatcher,
  store: Store,
  clock: Clock,
  engine: PolicyEngine,
): void {
  dispatcher.register(methods.confirmationsList, (params) =>
    listConfirmations(store, clock, {
      ...(params.status === undefined ? {} : { status: params.status }),
      limit: limitOf(params),
    }),
  );

  dispatcher.register(methods.confirmationsGet, (params) => ({
    confirmation: readConfirmation(store, clock, params.id),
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

  dispatcher.register(methods.confirmationsWait, async (params) => {
    // Waits count the clock's timer ticks rather than reading its time, so a test clock that
    // stands still still times out.
    let left = params.timeoutSeconds * 1000;
    let confirmation = readConfirmation(store, clock, params.id);
    while (confirmation.status === 'pending') {
      if (left <= 0) return { confirmation, timedOut: true };
      const step = Math.min(WAIT_POLL_MS, left);
      await new Promise<void>((resolve) => {
        clock.setTimeout(resolve, step);
      });
      left -= step;
      confirmation = readConfirmation(store, clock, params.id);
    }
    return { confirmation, timedOut: false };
  });
}
