/**
 * The 67 onboarding questions of docs/design/01-onboarding-and-frameworks.md §3.1 (owner
 * decision Q10 (c), 10 Nov 2026: all 67 stay), with the step that asks each and the home quick
 * mode gives it (01 §3.4). The wizard tags every question's control with `q-<row>`, so a test
 * can check that each step asks all of its questions, and that quick mode asks only its own.
 * "App only" rows are answered here and never in a profile.json (01 §3.2).
 */
import type { OnboardingStep } from '@cc/schemas';

/**
 * Where a question lives in quick mode (01 §3.4): asked there (`quick`), filled from the
 * computer (`detected`), filled with a standard answer (`default`), or asked only in Advanced
 * mode because it follows from an answer given there (`advanced`). Every question is also asked,
 * filled in, in Advanced mode.
 */
export type Home = 'quick' | 'detected' | 'default' | 'advanced';

export interface Question {
  readonly row: number;
  readonly step: OnboardingStep;
  readonly text: string;
  readonly home: Home;
  /** A quick question asked only when the answers so far need it: a check fired, or an outward action is due. */
  readonly when?: 'needed';
  readonly appOnly?: true;
}

const q = (
  row: number,
  step: OnboardingStep,
  text: string,
  home: Home,
  options: { when?: 'needed'; appOnly?: true } = {},
): Question => ({ row, step, text, home, ...options });

export const QUESTIONS: readonly Question[] = [
  q(1, 'workspace', 'Workspace name', 'default'),
  q(2, 'workspace', 'Time zone', 'detected'),
  q(3, 'workspace', 'Work week', 'detected'),
  q(4, 'workspace', 'Working hours', 'default'),
  q(5, 'workspace', 'Protected blocks: times nothing may be booked into', 'default'),
  q(6, 'workspace', 'Is each block hard or soft?', 'advanced'),
  q(7, 'workspace', 'Weekly time budget for meetings and reviews', 'default'),
  q(8, 'workspace', 'Quiet hours', 'default'),
  q(9, 'workspace', 'Backup passphrase', 'default', { appOnly: true }),
  q(10, 'workspace', 'Off-machine backup destination', 'default', { appOnly: true }),
  q(11, 'workstreams', 'List everything you want to run here', 'quick'),
  q(12, 'workstreams', 'Kind', 'quick'),
  q(13, 'workstreams', 'Name', 'quick'),
  q(14, 'workstreams', 'Parent', 'default'),
  q(15, 'workstreams', 'Whose outcome is it?', 'default'),
  q(16, 'workstreams', 'Your relationship to that person', 'advanced'),
  q(17, 'workstreams', 'Their consent', 'advanced'),
  q(18, 'workstreams', 'Time zone', 'default'),
  q(19, 'profiles', 'Headcount', 'quick'),
  q(20, 'profiles', 'Leadership group size', 'default'),
  q(21, 'profiles', 'Teams under leads?', 'default'),
  q(22, 'profiles', 'Stage', 'default'),
  q(23, 'profiles', 'Business type', 'quick'),
  q(24, 'profiles', 'Primary goal', 'default'),
  q(25, 'profiles', 'Goal shape', 'default'),
  q(26, 'profiles', 'Deadline', 'default'),
  q(27, 'profiles', 'Role type (job search only)', 'default'),
  q(28, 'profiles', 'Target roles (job search only)', 'default'),
  q(29, 'profiles', 'Existing framework', 'default'),
  q(30, 'profiles', 'Keep the existing framework?', 'advanced'),
  q(31, 'profiles', 'Weight preference', 'default'),
  q(32, 'profiles', 'Confidentiality', 'default'),
  q(33, 'profiles', 'Notes', 'default'),
  q(
    34,
    'recommendation',
    'Accept the recommendation, or pick one of the two alternatives?',
    'default',
  ),
  q(35, 'tailoring', 'Day, time and length of each required meeting', 'default'),
  q(36, 'tailoring', 'Merge same-cadence meetings of workstreams you run alone?', 'default'),
  q(37, 'tailoring', 'Scorecard lines', 'default'),
  q(38, 'tailoring', 'First priorities, WIG or goals for this quarter', 'default'),
  q(39, 'tailoring', 'How are decisions made?', 'default'),
  q(40, 'tailoring', 'Memo for one-way doors?', 'default'),
  q(41, 'tailoring', 'Who owns which area?', 'default'),
  q(42, 'tailoring', 'How strict is review?', 'default'),
  q(43, 'tailoring', 'When does an unfinished item escalate?', 'default'),
  q(44, 'tailoring', 'What may AI see for this workstream?', 'default'),
  q(45, 'tailoring', 'Which grounding files define the candidate?', 'default'),
  q(46, 'tailoring', 'Who is told when items close?', 'default'),
  q(47, 'rhythm', 'Adjust the times in the composed weekly grid', 'default'),
  q(48, 'rhythm', 'Keep the daily start and daily shutdown?', 'default'),
  q(49, 'rhythm', 'Confirm a meeting in a soft block or outside working hours', 'quick', {
    when: 'needed',
  }),
  q(50, 'rhythm', 'Over the time budget: which fix?', 'quick', { when: 'needed' }),
  q(51, 'rhythm', 'A required meeting has no slot: change a time or a block', 'quick', {
    when: 'needed',
  }),
  q(52, 'tools', 'Which tools do you use, by category?', 'default'),
  q(53, 'tools', 'Where does your team track tasks?', 'default'),
  q(54, 'tools', 'For which workstreams?', 'advanced'),
  q(55, 'tools', 'Account label (optional)', 'advanced'),
  q(56, 'tools', 'For each tool: a connector, manual, find with AI or later?', 'advanced'),
  q(57, 'tools', 'Calendars: which calendars?', 'default'),
  q(58, 'tools', 'Which workstreams sync where?', 'advanced'),
  q(59, 'tools', 'Is each calendar target the primary or a mirror?', 'advanced'),
  q(60, 'ai', 'Which AI provider?', 'default'),
  q(61, 'ai', 'A provider with no adapter: its name, for find with AI', 'advanced'),
  q(62, 'ai', 'Model', 'default'),
  q(63, 'ai', 'Per-task routing (optional)', 'default'),
  q(64, 'ai', 'Daily budget', 'default'),
  q(65, 'commit', 'Confirm the full preview of every record and every outward action', 'quick'),
  q(66, 'commit', 'Approve the first calendar write batch', 'quick', {
    when: 'needed',
    appOnly: true,
  }),
  q(67, 'commit', 'Sign in to each service', 'quick', { when: 'needed', appOnly: true }),
];

/** S1 to S9 with their titles (01 §3). */
export const STEPS: readonly { readonly id: OnboardingStep; readonly title: string }[] = [
  { id: 'workspace', title: 'S1 Workspace' },
  { id: 'workstreams', title: 'S2 Workstreams' },
  { id: 'profiles', title: 'S3 Profiles' },
  { id: 'recommendation', title: 'S4 Recommendation' },
  { id: 'tailoring', title: 'S5 Tailoring' },
  { id: 'rhythm', title: 'S6 Rhythm' },
  { id: 'tools', title: 'S7 Tools' },
  { id: 'ai', title: 'S8 AI' },
  { id: 'commit', title: 'S9 Review and commit' },
];

export function questionsOf(step: OnboardingStep): readonly Question[] {
  return QUESTIONS.filter((question) => question.step === step);
}

export function question(row: number): Question {
  const found = QUESTIONS.find((entry) => entry.row === row);
  if (found === undefined) throw new Error(`no question ${String(row)}`);
  return found;
}
