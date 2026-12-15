/**
 * AC-04-04 (04 §4.3, §7.3 rule 1 and 4, C-04-05, C-07-02):
 * "`cc-axi confirmations approve <id>` does not exist. Any attempt to approve through MCP
 * returns E_HUMAN_REQUIRED with a deep link."
 *
 * Runs against the real headless core and a real Policy Engine confirmation request, over the
 * in-process CLI and the stdio MCP relay.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { COMMANDS, findCommand } from '../src/spec.js';
import { cli } from './support/run.js';
import { startTestCore, testEnv, type TestCore } from './support/core.js';
import { createProfileDir, type ProfileDir } from '@cc/test-kit';
import { startRelay, type McpClient } from './support/mcp.js';

let profile: ProfileDir;
let core: TestCore;
const relays: McpClient[] = [];

beforeEach(async () => {
  profile = createProfileDir();
  core = await startTestCore({ profileDir: profile.path, connectors: true });
});

afterEach(async () => {
  for (const relay of relays.splice(0)) await relay.close();
  await core.close();
  profile.cleanup();
});

async function pendingConfirmation(): Promise<string> {
  await core.core.principals.create(
    { kind: 'user' },
    {
      name: 'everything',
      kind: 'external_framework',
      scopes: ['read', 'connectors:read', 'connectors:invoke', 'items:write', 'items:claim'],
    },
  );
  const run = await cli(
    profile.path,
    [
      'connectors',
      'invoke',
      'gmail-alderwick',
      'send_draft',
      '--input',
      '{"draftId":"d-1","body":"Phase one is $4,000."}',
      '--principal',
      'everything',
    ],
    {},
  );
  expect(run.code).toBe(0);
  expect(run.output['invoke']).toMatchObject({ status: 'pending_confirmation' });
  return (run.output['invoke'] as { confirmation: string }).confirmation;
}

describe('AC-04-04 confirmations are human-only in the CLI and MCP (04 §4.3, C-07-02)', () => {
  it('AC-04-04 `cc-axi confirmations approve <id>` does not exist in the catalogue or on the command line', async () => {
    expect(findCommand('confirmations approve')).toBeUndefined();
    expect(findCommand('confirmations deny')).toBeUndefined();
    for (const command of COMMANDS) {
      expect(command.path.split(' ')).not.toContain('approve');
      expect(command.path.split(' ')).not.toContain('deny');
      expect(command.methods).not.toContain('confirmations.approve');
      expect(command.methods).not.toContain('confirmations.deny');
    }

    const help = await cli(profile.path, ['confirmations', '--help']);
    expect(help.code).toBe(0);
    expect(JSON.stringify(help.output)).not.toContain('approve');

    const attempt = await cli(profile.path, ['confirmations', 'approve', 'cfm_7q2']);
    expect(attempt.code).toBe(2);
    expect(attempt.output['code']).toBe('E_USAGE');
    expect(attempt.output['error']).toContain('unknown subcommand "approve"');
    expect((attempt.output['help'] as string[]).join('\n')).toContain(
      'done by the user in the app',
    );
  });

  it('AC-04-04 any attempt to approve or deny a real pending confirmation through MCP returns E_HUMAN_REQUIRED with its deep link and changes nothing', async () => {
    const id = await pendingConfirmation();
    const link = `commandcenter://confirmations/${id}`;
    const session = startRelay(profile.path, 'everything', testEnv(profile.path));
    relays.push(session);
    await session.initialize();

    const listed = await session.request('tools/list');
    const names = ((listed.result?.['tools'] as { name: string }[]) ?? []).map((tool) => tool.name);
    expect(names).not.toContain('cc_approve');
    expect(names).not.toContain('cc_approve_confirmation');

    for (const tool of ['cc_approve', 'cc_approve_confirmation', 'cc_deny']) {
      const answer = await session.call(tool, { id });
      expect(answer.isError, tool).toBe(true);
      expect(answer.output['code'], tool).toBe('E_HUMAN_REQUIRED');
      const help = (answer.output['help'] as string[]).join('\n');
      expect(help, tool).toContain(link);
      expect(help, tool).toContain(`cc-axi open ${id}`);
    }

    // Even a direct JSON-RPC call naming a guessed approval method never ran: still pending.
    const view = await cli(profile.path, [
      'confirmations',
      'view',
      id,
      '--principal',
      'everything',
    ]);
    expect(view.code).toBe(0);
    expect(view.output['confirmation']).toMatchObject({ id, status: 'pending' });
  });

  it('AC-04-04 `cc-axi confirmations list | view | wait` read and wait on requests without deciding them', async () => {
    const id = await pendingConfirmation();
    const list = await cli(profile.path, ['confirmations', 'list', '--status', 'pending']);
    expect(list.code).toBe(0);
    expect(list.output['count']).toBe('1 of 1 confirmations (pending)');

    const view = await cli(profile.path, ['confirmations', 'view', id]);
    expect(view.code).toBe(0);
    expect(view.output['confirmation']).toMatchObject({ id, status: 'pending' });

    const wait = await cli(profile.path, ['confirmations', 'wait', id, '--timeout', '1']);
    expect(wait.code).toBe(0);
    expect(wait.output['confirmation']).toMatchObject({ id, status: 'pending', timed_out: true });
  });
});
