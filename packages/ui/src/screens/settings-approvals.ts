/**
 * Settings → Approvals (04 §7.4 rule 4, 09 P2-01): lists the standing approvals and
 * pre-approved payload hashes the user has granted, and revokes them (human-only, Tier R).
 * Granting a standing approval (`approvals.grant`) is Tier H and is confirmed in the app
 * shell's confirm window (C-04-12).
 */
import type { ApprovalsListResult, StandingApprovalRow } from '../app/api.js';
import { act, type Ui } from '../app/screen.js';
import { button } from '../ui/parts.js';
import { h, type VNode } from '../ui/vnode.js';
import { advanced, card, pageHead, pill, row } from './settings-parts.js';

function summary(approval: StandingApprovalRow): string {
  const parts: string[] = [];
  const c = approval.constraints;
  if (c.ccOwnedOnly === true) parts.push('CC-owned events only');
  if (c.calendarId !== undefined) parts.push(`calendar ${c.calendarId}`);
  if (c.noAttendees === true) parts.push('no attendees');
  if (c.repo !== undefined) parts.push(`repo ${c.repo}`);
  if (c.labels !== undefined) parts.push(`labels ${c.labels.join(', ')}`);
  if (c.issueTemplate !== undefined) parts.push(`template ${c.issueTemplate}`);
  if (c.destination !== undefined) parts.push(`destination ${c.destination}`);
  if (c.maxPerDay !== undefined) parts.push(`at most ${String(c.maxPerDay)} per day`);
  if (approval.payloadHashes !== undefined) {
    parts.push(`${String(approval.payloadHashes.length)} pre-approved payload(s)`);
  }
  return parts.length === 0 ? 'Any payload of this action on this binding' : parts.join(' · ');
}

export function approvalsView(
  list: ApprovalsListResult,
  open: boolean,
  toggle: () => void,
  ui: Ui,
): VNode {
  return h(
    'div',
    { test: 'approvals' },
    pageHead(
      'Approvals',
      'Actions you allowed ahead of time. Anything outside these limits still asks you every time.',
    ),
    card(
      'approvals-card',
      list.approvals.length === 0
        ? row({
            label: 'No standing approvals',
            help: 'Calendar batches and content reviews you approve create them here.',
            value: pill('None', 'neutral'),
          })
        : list.approvals.map((approval) =>
            row({
              test: `approval-${approval.id}`,
              label: `${approval.action} (${approval.risk.replace('_', ' ')})`,
              help: summary(approval),
              value: `Expires ${approval.expiresAt.slice(0, 10)}`,
              action: button(
                'Revoke',
                () =>
                  void act(
                    ui,
                    () => ui.call('approvals.revoke', { id: approval.id }),
                    `Revoked ${approval.action} on ${approval.bindingId}.`,
                  ),
                { test: `revoke-${approval.id}` },
              ),
            }),
          ),
      advanced(
        {
          test: 'approvals-advanced',
          title: 'Advanced',
          summary: 'How standing approvals are limited.',
          open,
          toggle,
        },
        () => [
          row({
            label: 'Sending and publishing',
            value:
              'Allowed only for the exact text you approved, except scheduled ticket-run issues in your own engine repository.',
          }),
          row({
            label: 'Deleting',
            value:
              'Standing approval is never offered, except for Command Center’s own calendar events.',
          }),
          row({
            label: 'Credentials and payments',
            value: 'Never covered by a standing approval.',
          }),
        ],
      ),
    ),
  );
}
