import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT as context, withTicks } from '@earendil-works/pi-roam/v1';
import { owner, testServer, thingsStore } from '@earendil-works/pi-roam/v1/testing';
import { Feedback } from './plugin/requests.ts';
import { Orchestration } from './plugin/contract.ts';

test('live upgrade retains an existing v1 preference and allows the next answer', async (t) => {
  const dir = mkdtempSync(join(import.meta.dirname, '.feedback-'));
  const before = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  let server;
  t.after(async () => {
    await server?.close(context);
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    rmSync(dir, { recursive: true, force: true });
  });
  const plugin = join(dir, 'manolo.assistant');
  const source = join(import.meta.dirname, 'plugin');
  // Last pre-link release. Read the actual legacy RPC contract and persisted schema, not a mock.
  const archive = execFileSync('git', ['archive', 'e25bbfd547a18c2fc62bd48e9d39add41b47f82f:assistant/plugin']);
  mkdirSync(plugin);
  execFileSync('tar', ['xf', '-', '-C', plugin], { input: archive });
  server = await testServer({ plugins: [plugin] }, context);
  const person = await owner(server, context);
  const client = await server.client(person, context);
  const legacy = await import(join(plugin, 'contract.ts'));
  const board = await client.get(legacy.Orchestration, {}, context);
  const { main } = await board.act({ op: 'setup' }, context);
  const workspace = main.session;
  const rows = await (await thingsStore(server.host, context)).placesIn(workspace, context);
  const binding = { workspace, thing: rows.find((row) => row.kind === Feedback.name).thing };
  const ask = (kind = Feedback) => server.host.root(async (ctx) => {
    const ref = await ctx.get(kind.contract, binding);
    return withTicks(ref, 'askFeedback').ask({ question: 'Where?', choices: ['Here', 'There'] }, ctx);
  }, context, { principal: { kind: 'worker', session: workspace } });
  const ticket = await ask((await import(join(plugin, 'requests.ts'))).Feedback);
  await client.close(context);
  cpSync(source, plugin, { recursive: true });
  const result = await server.apply(context);
  assert.ok(!result.stopped);
  for (const step of result.steps) {
    for (const host of step.hosts) {
      assert.equal(host.kind, 'reloaded');
      assert.deepEqual(host.report.failed.map((failure) => String(failure.error)), []);
    }
  }
  const next = await server.client(person, context);
  assert.equal((await (await next.get(Orchestration, {}, context)).read(context)).main.session, workspace);
  const inbox = withTicks(await next.get(Feedback.contract, binding, context), 'respondFeedback');
  assert.equal((await inbox.pending(context)).id, ticket.id);
  await inbox.respond({ ...ticket, index: 1 }, context);
  assert.equal((await inbox.receipt(context)).choice, 'There');
  await inbox.respond({ ...await ask(), index: -1, custom: 'Elsewhere' }, context);
  assert.equal((await inbox.receipt(context)).choice, 'Elsewhere');
  await next.close(context);
});
