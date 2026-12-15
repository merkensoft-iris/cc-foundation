/**
 * The human-readable preview of a confirmation payload (04 §7.3: exact full text, recipients,
 * URLs, counts). Written by the core from the canonical payload, never supplied by a caller
 * or by the UI (C-04-12).
 */
import type { ConfirmationSubject } from '@cc/schemas';

import { canonicalJson } from './canonical.js';

const LEAD_KEYS = [
  'to',
  'cc',
  'bcc',
  'subject',
  'calendarId',
  'repo',
  'title',
  'labels',
  'url',
  'scheduledAt',
] as const;

const BODY_KEYS = ['body', 'text', 'message', 'content', 'description', 'summary'] as const;

function shown(value: unknown): string {
  if (typeof value === 'string') return value;
  return canonicalJson(value);
}

/** Formats the subject line and every payload field, with body text in full and uncut. */
export function previewPayload(
  subject: ConfirmationSubject,
  payload: Readonly<Record<string, unknown>>,
  bindingLabel?: string,
): string {
  const lines: string[] = [];
  switch (subject.kind) {
    case 'connector_action':
      lines.push(
        `Action: ${subject.action} on ${bindingLabel ?? subject.bindingId} (risk: ${subject.risk})`,
      );
      break;
    case 'discovery_step':
      lines.push(`Discovery step (risk: ${subject.risk}): ${subject.description}`);
      break;
    case 'calendar_batch':
      lines.push(
        `Calendar batch: ${String(subject.eventCount)} events on ${subject.calendarId} (series ${subject.seriesIds.join(', ') || 'none'})`,
      );
      break;
    case 'session_create':
      lines.push(`Browser session for ${subject.service}`);
      break;
  }

  const entries = Object.entries(payload).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return lines.join('\n');

  const lead = LEAD_KEYS.filter((key) => payload[key] !== undefined).map(
    (key) => `${key}: ${shown(payload[key])}`,
  );
  if (lead.length > 0) lines.push('', ...lead);

  const bodies = BODY_KEYS.filter((key) => typeof payload[key] === 'string').map(
    (key) => `${key}:\n${String(payload[key])}`,
  );
  if (bodies.length > 0) lines.push('', ...bodies);

  const rest = entries.filter(
    ([key, value]) =>
      !(LEAD_KEYS as readonly string[]).includes(key) &&
      !((BODY_KEYS as readonly string[]).includes(key) && typeof value === 'string'),
  );
  if (rest.length > 0) {
    lines.push('', ...rest.map(([key, value]) => `- ${key}: ${shown(value)}`));
  }
  return lines.join('\n');
}
