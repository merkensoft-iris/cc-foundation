/**
 * Confirmations (04 §7.3, 09 P2-01, owner decision Q3): the app's screen for payload-bound
 * confirmation requests, opened directly or by `commandcenter://confirmations/<id>`.
 *
 * The user reviews the exact preview (full text, recipients, URLs, counts), may edit the
 * payload before approving (editing changes the hash; the edited payload is what gets
 * approved, rule 1), and gives a typed reason for a `destructive` action (04 §7.2 rule 6).
 * Approving a `write_external`, `send_publish`, `destructive` or `credential` request is
 * Tier H: the approving click happens in the app shell's confirm window, never on this screen
 * (04 §4.3 rule 4, C-04-12), and while that window is open the screen says "Confirm in the
 * window".
 */
import type { ConfirmationRow, ConfirmationsListResult } from '../app/api.js';
import type { AppRoute } from '../app/routes.js';
import {
  act,
  actInWindow,
  IN_WINDOW,
  waitingInWindow,
  type Screen,
  type Ui,
} from '../app/screen.js';
import {
  button,
  chip,
  field,
  inWindowNote,
  link,
  page,
  section,
  table,
  tabs,
} from '../ui/parts.js';
import { h, type VNode } from '../ui/vnode.js';

export type ConfirmationsTab = 'pending' | 'history';

export interface ConfirmationsState {
  tab: ConfirmationsTab;
  list: ConfirmationsListResult;
  selected?: ConfirmationRow;
  /** Typed notes and payload edits, by confirmation ID. */
  readonly text: Record<string, string>;
  readonly edits: Record<string, Record<string, unknown>>;
}

const TABS = [
  { id: 'pending', label: 'Pending' },
  { id: 'history', label: 'Decided' },
] as const;

const MULTILINE = new Set(['body', 'text', 'message', 'content', 'description', 'summary']);

function riskOf(row: ConfirmationRow): string {
  switch (row.subject.kind) {
    case 'connector_action':
    case 'discovery_step':
      return row.subject.risk;
    case 'calendar_batch':
    case 'session_create':
      return 'write_external';
  }
}

export function confirmationSubjectText(row: ConfirmationRow): string {
  const subject = row.subject;
  switch (subject.kind) {
    case 'connector_action':
      return `${subject.action} on ${subject.bindingId}`;
    case 'discovery_step':
      return subject.description;
    case 'calendar_batch':
      return `${String(subject.eventCount)} calendar events on ${subject.calendarId}`;
    case 'session_create':
      return `Browser session for ${subject.service}`;
  }
}

function toneOf(status: ConfirmationRow['status']): 'neutral' | 'good' | 'warn' | 'bad' {
  switch (status) {
    case 'pending':
      return 'warn';
    case 'approved':
    case 'consumed':
      return 'good';
    case 'denied':
    case 'expired':
      return 'neutral';
  }
}

function listView(state: ConfirmationsState, ui: Ui): VNode {
  const pending = state.list.confirmations.filter((row) => row.status === 'pending');
  const history = state.list.confirmations.filter((row) => row.status !== 'pending');
  const rows = state.tab === 'pending' ? pending : history;
  return section(
    state.tab === 'pending' ? 'Waiting for you' : 'Decided requests',
    table(
      ['ID', 'Action', 'Risk', 'Status', 'Expires'],
      rows.map((row) =>
        h(
          'tr',
          { test: `confirmation-row-${row.id}` },
          h(
            'td',
            null,
            link(row.id, () => ui.go({ screen: 'confirmations', id: row.id }), `open-${row.id}`),
          ),
          h('td', null, confirmationSubjectText(row)),
          h('td', null, chip(riskOf(row))),
          h('td', null, chip(row.status, toneOf(row.status))),
          h('td', null, row.expiresAt.slice(0, 16).replace('T', ' ')),
        ),
      ),
      state.tab === 'pending'
        ? 'No confirmations are waiting for you.'
        : 'No confirmations have been decided yet.',
    ),
  );
}

function editedPayload(row: ConfirmationRow, state: ConfirmationsState): Record<string, unknown> {
  return { ...(row.payload ?? {}), ...(state.edits[row.id] ?? {}) };
}

function isEdited(row: ConfirmationRow, state: ConfirmationsState): boolean {
  const edits = state.edits[row.id];
  if (edits === undefined) return false;
  return Object.entries(edits).some(([key, value]) => row.payload?.[key] !== value);
}

function detailView(row: ConfirmationRow, state: ConfirmationsState, ui: Ui): VNode {
  const risk = riskOf(row);
  const note = state.text[`note:${row.id}`] ?? '';
  const edited = isEdited(row, state);
  const destructive = risk === 'destructive';
  const waiting = waitingInWindow(ui, `approve:${row.id}`);
  const editableFields = Object.entries(row.payload ?? {}).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );

  const approve = (): void => {
    // Read from `state` at click time: typing into a field does not re-render (it keeps focus).
    const reason = (state.text[`note:${row.id}`] ?? '').trim();
    if (destructive && reason === '') {
      ui.flash('A destructive action needs a typed reason.', 'error');
      return;
    }
    const payload = editedPayload(row, state);
    void actInWindow(
      ui,
      `approve:${row.id}`,
      () =>
        ui.call('confirmations.approve', {
          id: row.id,
          ...(edited ? { editedPayload: payload } : { payloadHash: row.payloadHash }),
          ...(reason === '' ? {} : { decisionNote: reason }),
        }),
      edited
        ? `${row.id} approved with your edits; only the edited payload can run.`
        : `${row.id} approved; it can run once with this exact payload.`,
    ).then((ok) => {
      if (!ok) return;
      delete state.edits[row.id];
      delete state.text[`note:${row.id}`];
    });
  };

  return section(
    `Confirmation ${row.id}`,
    h('p', null, chip(risk), ' ', chip(row.status, toneOf(row.status))),
    h('p', null, h('strong', null, confirmationSubjectText(row))),
    h(
      'p',
      { class: 'muted' },
      `Requested ${row.createdAt.slice(0, 16).replace('T', ' ')} UTC · expires ${row.expiresAt.slice(0, 16).replace('T', ' ')} UTC`,
    ),
    h('h3', null, 'Exact payload'),
    h('pre', { class: 'payload-preview', test: 'payload-preview' }, row.payloadPreview),
    row.status === 'pending'
      ? h(
          'div',
          { class: 'confirm-actions' },
          editableFields.length === 0
            ? null
            : h(
                'div',
                { test: 'edit-payload' },
                h('h3', null, 'Edit before approving (optional)'),
                ...editableFields.map(([key, value]) =>
                  field(
                    key,
                    state.edits[row.id]?.[key] !== undefined
                      ? String(state.edits[row.id]?.[key])
                      : value,
                    (next) => {
                      state.edits[row.id] = { ...(state.edits[row.id] ?? {}), [key]: next };
                      ui.render();
                    },
                    {
                      test: `edit-${key}`,
                      multiline: MULTILINE.has(key) || value.length > 80,
                    },
                  ),
                ),
                edited
                  ? h(
                      'p',
                      { class: 'muted', role: 'note', test: 'edited-note' },
                      'Editing changes the payload hash. The confirm window shows the edited text, and only the edited payload can run.',
                    )
                  : null,
              ),
          field('Note or reason', note, (value) => (state.text[`note:${row.id}`] = value), {
            test: 'decision-note',
            placeholder: destructive ? 'Why this deletion is needed (required)' : 'Optional note',
          }),
          h(
            'div',
            { class: 'actions' },
            button('Approve…', approve, {
              test: 'approve',
              primary: true,
              disabled: waiting,
            }),
            button(
              'Deny',
              () => {
                const reason = (state.text[`note:${row.id}`] ?? '').trim();
                void act(
                  ui,
                  () =>
                    ui.call('confirmations.deny', {
                      id: row.id,
                      ...(reason === '' ? {} : { decisionNote: reason }),
                    }),
                  `${row.id} denied.`,
                ).then((ok) => {
                  if (!ok) return;
                  delete state.edits[row.id];
                  delete state.text[`note:${row.id}`];
                });
              },
              { test: 'deny', disabled: waiting },
            ),
          ),
          waiting ? inWindowNote(IN_WINDOW.confirm, 'confirm-in-window') : null,
        )
      : h(
          'p',
          { class: 'muted', test: 'decided-summary' },
          `Decided ${row.decidedAt?.slice(0, 16).replace('T', ' ') ?? ''} UTC`,
          row.decisionNote === undefined ? '' : ` · ${row.decisionNote}`,
        ),
  );
}

export const confirmationsScreen: Screen<ConfirmationsState> = {
  async load(ui, route: AppRoute) {
    // Typed notes, edits and the chosen tab survive the reload after an action (or a Cancel
    // in the shell's confirm window).
    const kept = ui.keep('confirmations', () => ({
      tab: 'pending' as ConfirmationsTab,
      text: {} as Record<string, string>,
      edits: {} as Record<string, Record<string, unknown>>,
    }));
    const list = await ui.call('confirmations.list', { limit: 200 });
    const id = route.screen === 'confirmations' ? route.id : undefined;
    const selected =
      id === undefined
        ? undefined
        : (list.confirmations.find((row) => row.id === id) ??
          (await ui.call('confirmations.get', { id })).confirmation);
    if (selected !== undefined && selected.status !== 'pending') kept.tab = 'history';
    return {
      tab: kept.tab,
      list,
      ...(selected === undefined ? {} : { selected }),
      text: kept.text,
      edits: kept.edits,
    };
  },
  view(state, ui) {
    const pendingCount = state.list.confirmations.filter((row) => row.status === 'pending').length;
    return page(
      'Confirmations',
      h(
        'p',
        { class: 'muted' },
        'Outward actions wait here until you approve their exact payload. High-risk approvals are confirmed in Command Center’s own window.',
      ),
      state.selected === undefined
        ? [
            tabs(state.tab, TABS, (next) => {
              state.tab = next;
              ui.keep<{ tab: ConfirmationsTab }>('confirmations', () => ({ tab: 'pending' })).tab =
                next;
              ui.render();
            }),
            listView(state, ui),
          ]
        : [
            h(
              'p',
              null,
              link('← All confirmations', () => ui.go({ screen: 'confirmations' }), 'back-to-list'),
            ),
            detailView(state.selected, state, ui),
          ],
      pendingCount === 0 && state.selected === undefined
        ? h('p', { class: 'muted', test: 'confirmations-clear' }, 'Nothing needs your approval.')
        : null,
    );
  },
};
