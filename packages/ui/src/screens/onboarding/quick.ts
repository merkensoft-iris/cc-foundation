/**
 * Quick mode, the first run's default (01 §3.4): one screen that asks only what cannot be
 * guessed (what the user runs here, and for a company its size and business type), and shows
 * every other answer filled in, detected from the computer or set to a standard answer, beside
 * the recommendation and the composed meetings. One Accept commits it all (row 65). Advanced
 * mode asks all 67 questions of 01 §3.1 with these answers filled in.
 *
 * A check that fires on the filled-in answers (rows 49 to 51) is answered here before Accept;
 * nothing is ever confirmed on the user's behalf (C-01-01).
 */
import type { OnboardingStep, WorkstreamAnswers } from '@cc/schemas';

import { errorText, type Ui } from '../../app/screen.js';
import { button, chip, field, localTime, section, select, table } from '../../ui/parts.js';
import { h, type Child, type VNode } from '../../ui/vnode.js';
import { BUSINESS_TYPES, enumOptions, KINDS } from './basics.js';
import { budgetAnswer, noSlotAnswer, notices, placementAnswer, seriesTable } from './finish.js';
import {
  ask,
  leadershipGroupOf,
  newWorkstream,
  numberOf,
  slugOf,
  STANDARD,
  WEEKDAY_NAMES,
  workweekOf,
  type WizardState,
  type Work,
} from './model.js';

/** Rows 19 and 23 are asked in quick mode only for these kinds; the others keep their defaults. */
const SIZED: readonly WorkstreamAnswers['kind'][] = ['company', 'business_unit'];

/** Saves the answers so far without marking a step, then loads the screen again (01 §3: persist after every step). */
async function keep(ui: Ui, work: Work): Promise<void> {
  try {
    await ui.call('onboarding.save', {
      profile: work.profile,
      ...(work.calendarMapping.routes.length === 0
        ? {}
        : { calendarMapping: work.calendarMapping }),
    });
  } catch (error) {
    ui.flash(errorText(error), 'error');
  }
  await ui.reload();
}

function addWorkstream(ui: Ui, work: Work): void {
  const list = work.profile.workstreams;
  const form = work.forms.stream;
  const key = slugOf(form.name);
  if (form.name.trim() === '' || key === '') {
    ui.flash('A workstream needs a name.', 'error');
    return;
  }
  if (list.some((w) => w.key === key)) {
    ui.flash(`There is a workstream ${key} already.`, 'error');
    return;
  }
  // Row 14's guess: a client engagement or a project runs under the first company listed.
  const parent =
    form.kind === 'client_engagement' || form.kind === 'project'
      ? list.find((w) => SIZED.includes(w.kind))
      : undefined;
  const stream = newWorkstream({
    key,
    kind: form.kind,
    name: form.name.trim(),
    principal: { kind: 'self' },
    ...(parent === undefined ? {} : { parentKey: parent.key }),
  });
  if (SIZED.includes(form.kind)) {
    stream.headcount = Math.max(1, Math.round(numberOf(form.headcount, 1)));
    stream.leadershipGroupSize = leadershipGroupOf(stream.headcount);
    stream.businessType = form.businessType;
  }
  list.push(stream);
  work.forms.stream = { ...form, name: '', headcount: '1' };
  void keep(ui, work);
}

function removeWorkstream(ui: Ui, work: Work, key: string): void {
  const profile = work.profile;
  profile.workstreams = profile.workstreams.filter((w) => w.key !== key);
  profile.tailoring = profile.tailoring?.filter((t) => t.workstreamKey !== key);
  void keep(ui, work);
}

/** Rows 11 to 13, 19 and 23. */
function whatYouRun(state: WizardState, ui: Ui): VNode {
  const work = state.work;
  const form = work.forms.stream;
  const sized = SIZED.includes(form.kind);
  return section(
    'What do you want to run here?',
    ask(
      11,
      table(
        ['Name', 'Kind', 'People', 'Business', ''],
        work.profile.workstreams.map((w) =>
          h(
            'tr',
            { test: `quick-workstream-${w.key}` },
            h('td', null, w.name),
            h('td', null, w.kind.replace(/_/g, ' ')),
            h('td', null, SIZED.includes(w.kind) ? String(w.headcount) : ''),
            h('td', null, SIZED.includes(w.kind) ? w.businessType.replace(/_/g, ' ') : ''),
            h(
              'td',
              null,
              button('Remove', () => removeWorkstream(ui, work, w.key), {
                test: `quick-remove-${w.key}`,
              }),
            ),
          ),
        ),
        'Nothing yet. Add each company, business unit, client engagement, personal goal area, or goal you run for someone else.',
      ),
    ),
    h(
      'div',
      { class: 'form', test: 'quick-add-workstream' },
      ask(
        12,
        select(
          'Kind',
          form.kind,
          KINDS,
          (value) => {
            form.kind = value;
            ui.render();
          },
          'stream-kind',
        ),
      ),
      ask(
        13,
        field('Name', form.name, (value) => (form.name = value), { test: 'stream-name' }),
      ),
      sized
        ? ask(
            19,
            field(
              'People doing the work, you included',
              form.headcount,
              (value) => (form.headcount = value),
              { type: 'number', test: 'stream-headcount' },
            ),
          )
        : null,
      sized
        ? ask(
            23,
            select(
              'Business type',
              form.businessType,
              enumOptions(BUSINESS_TYPES) as {
                value: WorkstreamAnswers['businessType'];
                label: string;
              }[],
              (value) => (form.businessType = value),
              'stream-business',
            ),
          )
        : null,
      button('Add', () => addWorkstream(ui, work), { test: 'quick-add', primary: true }),
    ),
  );
}

type Source = 'detected' | 'default' | 'yours' | 'recommended';

const SOURCE_TEXT: Readonly<Record<Source, string>> = {
  detected: 'detected',
  default: 'standard',
  yours: 'your answer',
  recommended: 'from your answers',
};

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const rangesText = (list: readonly { start: string; end: string }[]): string =>
  list.length === 0 ? 'none' : list.map((r) => `${r.start}–${r.end}`).join(', ');

/** One filled-in answer: what it is, its value, where the value came from, and where to change it. */
function filled(
  ui: Ui,
  test: string,
  answer: string,
  value: Child,
  source: Source,
  how: string,
  step: OnboardingStep,
): VNode {
  return h(
    'tr',
    { test: `filled-${test}` },
    h('td', null, answer),
    h('td', null, value),
    h(
      'td',
      null,
      chip(SOURCE_TEXT[source], source === 'yours' ? 'good' : 'neutral'),
      h('span', { class: 'muted' }, ` ${how}`),
    ),
    h(
      'td',
      null,
      button('Change', () => ui.go({ screen: 'onboarding', step }), { test: `change-${test}` }),
    ),
  );
}

/** Everything quick mode does not ask: detected, standard, or recommended (01 §3.4). */
function filledIn(state: WizardState, ui: Ui): VNode {
  const work = state.work;
  const ws = work.profile.workspace;
  const host = work.host;
  const preview = state.preview;
  const detectedWeek = workweekOf(host.locale);
  const backup = state.status.profile?.workspace.backup;
  const instances = preview?.frameworkInstances ?? [];
  const tailored = (work.profile.tailoring ?? []).length > 0;
  const own = (standard: unknown, value: unknown): Source =>
    same(standard, value) ? 'default' : 'yours';
  const rows: VNode[] = [
    filled(
      ui,
      'zone',
      'Time zone',
      ws.timeZone,
      ws.timeZone === host.timeZone ? 'detected' : 'yours',
      'your computer’s time zone',
      'workspace',
    ),
    filled(
      ui,
      'clock',
      'Time there now',
      localTime(new Date(ui.now()).toISOString(), ws.timeZone),
      'detected',
      'your computer’s clock: check it reads right',
      'workspace',
    ),
    filled(
      ui,
      'workweek',
      'Work week',
      ws.workweek.map((day) => WEEKDAY_NAMES[day]).join(' '),
      same(ws.workweek, detectedWeek) ? 'detected' : 'yours',
      `the usual week for ${host.locale}`,
      'workspace',
    ),
    filled(
      ui,
      'hours',
      'Working hours',
      rangesText(ws.workingHours),
      own(STANDARD.workingHours, ws.workingHours),
      'a common office day',
      'workspace',
    ),
    filled(
      ui,
      'blocks',
      'Protected blocks',
      ws.protectedBlocks.length === 0 ? 'none' : ws.protectedBlocks.map((b) => b.label).join(', '),
      ws.protectedBlocks.length === 0 ? 'default' : 'yours',
      'nothing is held back from meetings',
      'workspace',
    ),
    filled(
      ui,
      'budget',
      'Time for meetings and reviews',
      `${String(ws.weeklyManagementMinutes)} minutes a week`,
      own(STANDARD.weeklyManagementMinutes, ws.weeklyManagementMinutes),
      'about four hours a week',
      'workspace',
    ),
    filled(
      ui,
      'quiet',
      'Quiet hours',
      rangesText(ws.quietHours),
      own(STANDARD.quietHours, ws.quietHours),
      'no notifications at night',
      'workspace',
    ),
    filled(
      ui,
      'backups',
      'Backups',
      backup?.passphraseSet !== true
        ? 'not set up yet'
        : backup.destination === undefined
          ? 'on this computer only'
          : `copied to ${backup.destination.label}`,
      backup?.passphraseSet === true ? 'yours' : 'default',
      'set a passphrase and a destination when you like; the weekly review reminds you',
      'workspace',
    ),
    filled(
      ui,
      'frameworks',
      'Framework',
      instances.length === 0
        ? 'shown once you add a workstream'
        : instances
            .map(
              (i) =>
                `${i.workstream}: ${i.templateId}, ${i.mode}${i.packs.length === 0 ? '' : ` (${i.packs.join(', ')})`}`,
            )
            .join('; '),
      work.profile.accepted === undefined ? 'recommended' : 'yours',
      'the recommendation for what you run (01 §6)',
      'recommendation',
    ),
    filled(
      ui,
      'tailoring',
      'Decisions, reviews and escalation',
      'one decider per decision; you review items before they close; an item escalates after 2 and 4 carries, or 30 days overdue',
      tailored ? 'yours' : 'default',
      'the framework’s own defaults',
      'tailoring',
    ),
    filled(
      ui,
      'scorecard',
      'Scorecard lines and first priorities',
      'none yet',
      tailored ? 'yours' : 'default',
      'you add them at your first weekly meeting and quarterly planning',
      'tailoring',
    ),
    filled(
      ui,
      'tools',
      'Tools and calendars',
      work.profile.tools.length === 0
        ? 'none: meetings stay in Command Center, and export as .ics'
        : work.profile.tools.map((t) => t.toolName).join(', '),
      work.profile.tools.length === 0 ? 'default' : 'yours',
      'connectors are added later',
      'tools',
    ),
    filled(
      ui,
      'ai',
      'AI provider',
      work.profile.ai.provider === 'none' ? 'none' : work.profile.ai.provider,
      work.profile.ai.provider === 'none' ? 'default' : 'yours',
      'AI steps start in a later release',
      'ai',
    ),
  ];
  return section(
    'Everything else, filled in for you',
    h(
      'p',
      { class: 'muted' },
      'Detected from your computer or set to a common answer. Accept them all at once, or change any of them in Advanced mode.',
    ),
    table(['Answer', 'Value', 'From', ''], rows, ''),
    preview === undefined || preview.series.length === 0
      ? null
      : h(
          'div',
          { test: 'quick-meetings' },
          h('h3', null, 'Your meetings'),
          seriesTable(preview),
          h(
            'p',
            { test: 'time-budget', class: 'muted' },
            `About ${String(Math.round(preview.timeBudget.averageWeeklyMinutes))} minutes a week, against a budget of ${String(preview.timeBudget.weeklyManagementMinutes)}.`,
          ),
        ),
  );
}

/** Rows 49 to 51 when a check fired on the filled-in answers, rows 66 and 67 when an outward action is due after it, and row 65. */
function accept(state: WizardState, ui: Ui, confirm: () => void): VNode {
  const preview = state.preview;
  const blockers = preview?.blockers ?? [];
  const placements = blockers.some((b) => b.overlap !== undefined);
  const budget = blockers.some((b) => b.code === 'W-TIME-BUDGET');
  const noSlot = blockers.some((b) => b.code === 'W-NO-SLOT');
  const ready = state.work.profile.workstreams.length > 0 && preview !== undefined;
  const blocked = blockers.length > 0;
  const calendar = preview?.outwardActions.filter((a) => a.kind === 'calendar_batch') ?? [];
  const signIns = preview?.outwardActions.filter((a) => a.kind === 'sign_in') ?? [];
  return section(
    'Accept',
    state.problem === undefined ? null : h('p', { class: 'failure' }, state.problem),
    blocked ? h('p', null, 'One thing needs your answer first:') : null,
    placements ? ask(49, ...placementAnswer(state, ui)) : null,
    budget ? ask(50, ...budgetAnswer(state, ui)) : null,
    noSlot ? ask(51, ...noSlotAnswer(state, ui)) : null,
    notices(
      blockers.filter(
        (b) => b.overlap === undefined && b.code !== 'W-TIME-BUDGET' && b.code !== 'W-NO-SLOT',
      ),
      'error',
      'commit-blockers',
    ),
    preview === undefined || preview.warnings.length === 0
      ? null
      : h(
          'details',
          { test: 'quick-warnings' },
          h('summary', null, `${String(preview.warnings.length)} things to fill in as you go`),
          notices(preview.warnings, 'warn', 'commit-warnings'),
        ),
    h(
      'p',
      { class: 'muted' },
      'Nothing outside Command Center changes now. Accept writes these records in one step; calendar writes and sign-ins each wait for their own approval.',
    ),
    calendar.length === 0
      ? null
      : ask(
          66,
          h(
            'ul',
            null,
            calendar.map((a) => h('li', null, a.text)),
          ),
        ),
    signIns.length === 0
      ? null
      : ask(
          67,
          h(
            'ul',
            { test: 'sign-ins' },
            signIns.map((a) => h('li', null, a.text)),
          ),
        ),
    ask(
      65,
      button(
        !ready
          ? 'Add what you run first'
          : blocked
            ? 'Answer the check above first'
            : 'Accept and set up',
        confirm,
        { test: 'quick-accept', primary: true, disabled: !ready || blocked },
      ),
    ),
  );
}

/** The quick mode screen (01 §3.4). */
export function quickView(state: WizardState, ui: Ui, confirm: () => void): VNode {
  return h(
    'div',
    { test: 'onboarding-quick' },
    whatYouRun(state, ui),
    filledIn(state, ui),
    accept(state, ui, confirm),
  );
}
