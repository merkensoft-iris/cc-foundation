/**
 * The connector methods of 07 §7 (`cc_connector_actions`, `cc_connector_invoke`) over the
 * Policy Engine (04 §7, C-05-02, 05 §10.1):
 * - `connectors.actions` lists the actions of the installed connector manifests and their
 *   risk classes.
 * - `connectors.invoke` validates and evaluates the action through the Policy Engine; an
 *   action that needs confirmation returns `pending_confirmation` with the request ID and
 *   expiry, and an approved confirmation is consumed once against the exact payload hash
 *   (04 §7.3 rule 2, AC-04-05).
 */
import { methods } from '@cc/schemas';

import type { Dispatcher } from '../dispatch.js';
import type { PolicyEngine } from '../policy.js';

export function registerConnectorHandlers(dispatcher: Dispatcher, engine: PolicyEngine): void {
  dispatcher.register(methods.connectorsActions, (params) => {
    const actions = engine.actions(params.binding);
    return { actions, total: actions.length };
  });

  dispatcher.register(methods.connectorsInvoke, (params, context) =>
    engine.invoke(context, {
      binding: params.binding,
      action: params.action,
      ...(params.input === undefined ? {} : { input: params.input }),
      ...(params.confirmationId === undefined ? {} : { confirmationId: params.confirmationId }),
      ...(params.reason === undefined ? {} : { reason: params.reason }),
      ...(params.workstream === undefined ? {} : { workstream: params.workstream }),
      ...(params.actionItemId === undefined ? {} : { actionItemId: params.actionItemId }),
      ...(params.waitSeconds === undefined ? {} : { waitSeconds: params.waitSeconds }),
    }),
  );
}
