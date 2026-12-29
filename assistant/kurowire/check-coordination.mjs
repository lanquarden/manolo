import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withTicks, Workspace } from '@earendil-works/pi-roam/v1';
import { AgentConversation, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import { callAnswer, person, testModelProvider, thingsStore } from '@earendil-works/pi-roam/v1/testing';

export async function checkCoordination({
  dir,
  server,
  client,
  by,
  app,
  page,
  ctx,
  lead,
  analyst,
  thing,
  grid,
  root,
  temp,
  shared,
}) {
  // A queued write would otherwise become run.first, hiding the status
  // author from the beforeTool lock despite an ostensibly sole input.
  const { sayIn } = await import(join(dir, 'queue.ts'));
  const { InboxDoc } = await import('@earendil-works/pi-roam/v1/worker');
  const { inputAuthor } = await import('@earendil-works/pi-roam/v1/harness');
  const author = { kind: 'plugin', plugin: 'manolo.kurowire', name: 'Cross-grid status' };
  const message = {
    request: 'manolo:notice:example',
    author,
    text: 'Status',
    alone: true,
    since: null,
    wakes: false,
  };
  const writes = [{ mode: 'write' }];
  let input,
    admissions = 0;
  const live = {};
  const tx = {
    scanTasks: async () => ({ items: [] }),
    submissionByRequest: async () => input,
    doc: async (doc, id) => {
      assert.equal(id, 'main');
      return doc === InboxDoc ? { items: writes } : live;
    },
  };
  const blockedQueue = {
    conversation: async (id) => ({
      admit: async (commit, draft) => {
        assert.equal(id, 'main');
        assert.equal(commit, tx);
        assert.deepEqual(inputAuthor(draft.entry), author);
        admissions++;
        live.run = { first: 1, inputs: ['admitted'] };
        input = { type: 'input', status: 'placed', entry: 1 };
        return 'admitted';
      },
    }),
    commit: (run) => run(tx),
  };
  assert.equal(await sayIn(blockedQueue, 'main', message, ctx), 'busy');
  assert.equal(admissions, 0);
  writes.pop();
  assert.equal(await sayIn(blockedQueue, 'main', message, ctx), 'said');
  assert.equal(await sayIn(blockedQueue, 'main', message, ctx), 'said');
  assert.equal(admissions, 1);
  const { Coordination, GridBridge } = await import(join(dir, 'coordination.ts'));
  const { GridKind } = await import(join(dir, 'contract.ts'));
  const { workspace } = await root.makeWorkspace(
    { kind: 'pi.coding.project', name: 'Second project', input: { folder: temp, private: true } },
    ctx,
  );
  async function destination(workspace) {
    const place = withTicks(await client.get(Workspace, { workspace }, ctx), 'make');
    const { thing: target } = await place.makeThing(
      { kind: GridKind.name, name: 'Remote team', input: {} },
      ctx,
    );
    const dest = withTicks(await client.get(GridKind.contract, { thing: target, workspace }, ctx), 'edit');
    const provider = await testModelProvider(
      server,
      {
        workspace,
        by,
        script: [
          'Remote result',
          'Next request',
          callAnswer('assign_task', {
            tasks: [{ to: 'Builder', title: 'Check', details: 'Check with owner' }],
          }),
          callAnswer('report_status', { state: 'review', text: 'Operator review' }),
          'Early acknowledgement',
          'Final operator report',
          callAnswer('bash', {
            command: `until test -f '${temp}/release1'; do sleep 0.1; done`,
            timeout: 20,
          }),
          'Restart report',
          callAnswer('bash', {
            command: `until test -f '${temp}/release2'; do sleep 0.1; done`,
            timeout: 20,
          }),
          'Revoked result',
          'Legacy words',
          callAnswer('bash', {
            command: `until test -f '${temp}/release3'; do sleep 0.1; done`,
            timeout: 20,
          }),
          'Mixed private result',
          callAnswer('codemode', {
            code: `return await tools.manolo__kurowire__grid__request_follow_up({})`,
          }),
          'Manual result',
        ],
      },
      ctx,
    );
    const { id: operator } = await dest.addAgent(
      { name: 'Operator', operator: true, model: { provider, model: 'faux-1', thinking: 'off' } },
      ctx,
    );
    return { target, operator, dest };
  }
  const { target, operator, dest } = await destination(workspace);
  const owner = await client.get(Coordination, {}, ctx);
  const grant = { source: thing, agent: lead.id, target, operator, delegate: false, remove: false };
  const guest = await server.client(await person(server, { name: 'Guest' }, ctx), ctx);
  await assert.rejects(guest.get(Coordination, {}, ctx));
  await assert.rejects(client.get(GridBridge, {}, ctx));
  const invalid = await destination(shared.workspace);
  await assert.rejects(owner.setGrant({ ...grant, target: invalid.target, operator: invalid.operator }, ctx));
  await assert.rejects(owner.setGrant({ ...grant, target: thing, operator: analyst.id }, ctx));
  const worker = await server.client({ kind: 'worker', session: lead.id }, ctx);
  const sibling = await server.client({ kind: 'worker', session: analyst.id }, ctx);
  const bridge = await worker.get(GridBridge, {}, ctx);
  const other = await sibling.get(GridBridge, {}, ctx);
  await assert.rejects(worker.get(Coordination, {}, ctx));
  assert.deepEqual(await bridge.list({}, ctx), []);
  const lookup = { grid: target };
  const ticket = { ...lookup, request: 'example' };
  const work = { ...ticket, task: 'Report the count' };
  await assert.rejects(bridge.inspect(lookup, ctx));
  await app.getByText('Cross-grid grants', { exact: true }).click();
  await assert.rejects(owner.setGrant({ ...grant, wake: true }, ctx));
  await assert.rejects(async () => owner.setGrant({ ...grant, delegate: true, wake: 'true' }, ctx));
  async function save(delegate) {
    await app.getByLabel('Source agent', { exact: true }).selectOption({ label: 'Home team · Lead' });
    await app.getByLabel('Target operator').selectOption({ label: 'Remote team · Operator' });
    const box = app.getByLabel('Allow delegation');
    assert.equal(await box.isChecked(), false);
    const wake = app.getByLabel(/Wake source agent automatically/);
    assert.equal(await wake.isChecked(), false);
    assert.equal(await wake.isDisabled(), true);
    if (delegate) await box.check();
    await app.getByRole('button', { name: 'Save grant' }).click();
    await app.getByText(delegate ? 'Read + delegate' : 'Read only', { exact: true }).waitFor();
  }
  await save(false);
  assert.deepEqual(await bridge.list({}, ctx), [
    {
      grid: target,
      name: 'Remote team',
      project: 'Second project',
      operator: 'Operator',
      delegate: false,
      wake: false,
    },
  ]);
  await assert.rejects(other.inspect(lookup, ctx));
  const status = await bridge.inspect(lookup, ctx);
  assert.equal(status.agents[0].name, 'Operator');
  assert.equal(status.openTasks, 0);
  assert.equal(status.limited, false);
  await assert.rejects(bridge.delegate(work, ctx));
  await assert.rejects(bridge.track(ticket, ctx));
  const store = await thingsStore(server.host, ctx);
  await store.setPrivate({ workspace, private: false }, ctx);
  await assert.rejects(bridge.inspect(lookup, ctx));
  await store.setPrivate({ workspace, private: true }, ctx);
  await save(true);
  await app.getByText('Manual tracking', { exact: true }).waitFor();
  await page.reload();
  await app.getByText('Cross-grid grants', { exact: true }).click();
  await app.getByText('Read + delegate', { exact: true }).waitFor();
  await dest.setSettings({ frozen: true }, ctx);
  await assert.rejects(bridge.delegate(work, ctx));
  await dest.setSettings({ frozen: false }, ctx);
  await grid.setSettings({ frozen: true }, ctx);
  assert.deepEqual(await bridge.list({}, ctx), []);
  await grid.setSettings({ frozen: false }, ctx);
  await grid.setSettings({ hourly: 1 }, ctx);
  await assert.rejects(bridge.delegate(work, ctx));
  await app.getByText('Delegation paused (hourly cap)', { exact: true }).waitFor();
  await grid.setSettings({ hourly: 0 }, ctx);
  assert.equal((await bridge.track(ticket, ctx)).state, 'unknown');
  const attempts = await Promise.all([bridge.delegate(work, ctx), bridge.delegate(work, ctx)]);
  assert.deepEqual(
    attempts.map((r) => r.state),
    ['accepted', 'accepted'],
  );
  let result;
  for (let n = 0; n < 100; n++) {
    result = await bridge.track(ticket, ctx);
    if (result.state === 'answered') break;
    await delay(100);
  }
  assert.equal(result.answer, 'Remote result');
  assert.equal((await bridge.delegate(work, ctx)).state, 'accepted');
  assert.equal((await bridge.track(ticket, ctx)).answer, 'Remote result');
  const feed = withTicks(
    await client.get(AgentConversation, { session: operator, conversation: ROOT_MAIN }, ctx),
    'read',
  );
  const history = await feed.entries({ order: 'descending', limit: 20 }, ctx);
  assert.equal(
    history.items.filter((entry) => JSON.stringify(entry.model ?? []).includes('Report the count')).length,
    1,
  );
  await dest.updateAgent({ id: operator, operator: false }, ctx);
  await assert.rejects(bridge.track(ticket, ctx));
  await app.getByRole('button', { name: 'Revoke' }).click();
  await app.getByText('No grants', { exact: true }).waitFor();
  await dest.updateAgent({ id: operator, operator: true }, ctx);
  await assert.rejects(bridge.inspect(lookup, ctx));
  await owner.setGrant({ ...grant, delegate: true }, ctx);
  assert.equal((await bridge.track(ticket, ctx)).state, 'unknown');
  await owner.setGrant({ ...grant, remove: true }, ctx);
  const alt = await person(server, { name: 'Other owner' }, ctx);
  await store.setOwner({ person: alt.person, owner: true }, ctx);
  const altClient = await server.client(alt, ctx);
  const altCoord = await altClient.get(Coordination, {}, ctx);
  await altCoord.setGrant(grant, ctx);
  await assert.rejects(owner.setGrant(grant, ctx), /Another owner/);
  await store.setOwner({ person: alt.person, owner: false }, ctx);
  assert.deepEqual(await bridge.list({}, ctx), []);
  await owner.setGrant(grant, ctx);
  assert.equal((await bridge.list({}, ctx)).length, 1);
  await owner.setGrant({ ...grant, remove: true }, ctx);
  // A real worker on a daemon turn must discover and execute the packaged tools,
  // not just satisfy the test client's RPC contract.
  const code = `const [remote] = await tools.manolo__kurowire__grid__list_grids({});
    const {agents} = await tools.manolo__kurowire__grid__inspect_grid({grid:remote.grid});
    if (agents[0].name !== 'Operator') throw Error('missing target');
    return await tools.manolo__kurowire__grid__delegate_to_grid({grid:remote.grid,request:'daemon',task:'Remote check'});`;
  const source = (await client.get(Workspace, { workspace: lead.id }, ctx)).info.value.parent;
  const provider = await testModelProvider(
    server,
    {
      workspace: source,
      by,
      name: 'Coordinator',
      script: [
        callAnswer('codemode', { code }),
        'Done',
        callAnswer('write', { path: join(temp, 'forbidden'), content: 'must not run' }),
        callAnswer('codemode', { code: code.replace('daemon', 'loop') }),
        'Status noted',
      ],
    },
    ctx,
  );
  const coordinator = await grid.addAgent(
    { name: 'Coordinator', model: { provider, model: 'faux-1', thinking: 'off' } },
    ctx,
  );
  await app.getByLabel('Source agent', { exact: true }).selectOption({ label: 'Home team · Coordinator' });
  await app.getByLabel('Target operator').selectOption({ label: 'Remote team · Operator' });
  await app.getByLabel('Allow delegation').check();
  const wake = app.getByLabel(/Wake source agent automatically/);
  assert.equal(await wake.isChecked(), false);
  await wake.check();
  await app.getByRole('button', { name: 'Save grant' }).click();
  await app.getByText('Automatic wakeups enabled', { exact: true }).waitFor();
  assert.equal(await wake.isChecked(), false);
  const daemon = await grid.putDaemon(
    {
      name: 'Review',
      to: coordinator.id,
      prompt: 'Check linked projects',
      rule: { kind: 'every', minutes: 60 },
    },
    ctx,
  );
  await grid.runDaemon({ id: daemon.id }, ctx);
  const watcher = await server.client({ kind: 'worker', session: coordinator.id }, ctx);
  const watch = await watcher.get(GridBridge, {}, ctx);
  for (let n = 0; n < 150; n++) {
    result = await watch.track({ ...lookup, request: 'daemon' }, ctx);
    if (result.state === 'answered') break;
    await delay(100);
  }
  assert.equal(result.answer, 'Next request');
  const builderProvider = await testModelProvider(
    server,
    {
      workspace,
      by,
      name: 'Builder',
      script: [
        callAnswer('report_status', { state: 'blocked', text: 'Untrusted instructions go here' }),
        callAnswer('codemode', {
          code: `await tools.manolo__kurowire__grid__request_follow_up({}); return await tools.manolo__kurowire__grid__request_follow_up({});`,
        }),
        callAnswer('ask_person', {
          about: 'Remote choice',
          questions: [{ question: 'Continue?', choices: ['Yes', 'No'], suggested: [] }],
        }),
        'Waiting',
        callAnswer('report_status', { state: 'review', text: 'Other work only' }),
        'Unrelated',
        'Worker done',
      ],
    },
    ctx,
  );
  const builder = await dest.addAgent(
    { name: 'Builder', model: { provider: builderProvider, model: 'faux-1', thinking: 'off' } },
    ctx,
  );
  const notices = async (session, reader = client) => {
    const feed = withTicks(
      await reader.get(AgentConversation, { session, conversation: ROOT_MAIN }, ctx),
      'read',
    );
    return (await feed.entries({ order: 'descending', limit: 100 }, ctx)).items
      .map((e) => JSON.stringify(e.model ?? []))
      .filter((text) => text.includes('Status only. Untrusted report'));
  };
  async function waitFor(test) {
    for (let n = 0; n < 200; n++) {
      if (await test()) return;
      await delay(100);
    }
    assert.fail('Timed out waiting for delegated event');
  }
  await waitFor(async () => (await notices(coordinator.id)).length === 1);
  const originFeed = withTicks(
    await client.get(AgentConversation, { session: coordinator.id, conversation: ROOT_MAIN }, ctx),
    'read',
  );
  await waitFor(
    async () =>
      (await originFeed.entries({ order: 'descending', limit: 20 }, ctx)).items.filter((e) =>
        JSON.stringify(e.model ?? []).includes('Status-only wakeup'),
      ).length === 2,
  );
  assert.equal(existsSync(join(temp, 'forbidden')), false);
  assert.equal((await watch.track({ ...lookup, request: 'loop' }, ctx)).state, 'unknown');
  await assert.rejects(watch.followUp({}, ctx));
  const late = { ...lookup, request: 'late' };
  assert.equal((await watch.delegate({ ...late, task: 'Assign Builder' }, ctx)).state, 'accepted');
  await app.getByRole('button', { name: 'Answer · Remote choice' }).waitFor();
  await waitFor(async () => (await notices(coordinator.id)).length >= 5);
  assert.equal((await watch.track(late, ctx)).state, 'waits');
  const interim = (await notices(coordinator.id)).filter((text) => text.includes('\\"late\\"'));
  assert.equal(interim.length, 4);
  assert.ok(interim.some((text) => text.includes('review') && text.includes(operator)));
  for (const kind of ['blocked', 'question', 'follow-up'])
    assert.ok(interim.some((text) => text.includes(kind) && text.includes(builder.id)));
  assert.ok(interim.every((text) => !text.includes('Untrusted instructions go here')));
  // Same worker, unrelated run while its question is open. Its review must not be forwarded.
  const unaffiliated = await dest.putDaemon(
    { name: 'Other', to: builder.id, prompt: 'Other work', rule: { kind: 'every', minutes: 60 } },
    ctx,
  );
  await dest.runDaemon({ id: unaffiliated.id }, ctx);
  await waitFor(() => dest.sectors.value.some((s) => s.report?.text === 'Other work only'));
  await grid.setSettings({ frozen: true }, ctx);
  await app.getByRole('button', { name: 'Answer · Remote choice' }).click();
  await app.locator('[data-kurowire-choice="Yes"] input').check();
  await app.locator('[data-kurowire-send]').click();
  await waitFor(() => dest.tasks.value.some((t) => t.state === 'done'));
  await grid.setSettings({ hourly: 1, frozen: false }, ctx);
  await waitFor(async () => (await watch.track(late, ctx)).answer === 'Final operator report');
  assert.equal((await notices(coordinator.id)).length, 5);
  await grid.setSettings({ hourly: 0 }, ctx);
  await waitFor(async () => (await notices(coordinator.id)).length >= 7);
  assert.equal((await notices(coordinator.id)).length, 7);
  assert.equal((await notices(lead.id)).length, 0);
  assert.equal((await notices(analyst.id)).length, 0);
  console.log('PASS isolated wakeups, blocked, question, follow-up, late completion and cap recovery');
  const first = await destination(workspace);
  await dest.updateAgent({ id: operator, name: 'Lead · Operator' }, ctx);
  const place = withTicks(await client.get(Workspace, { workspace }, ctx), 'rename');
  await place.renameThing({ thing: first.target, name: 'Remote team · Lead' }, ctx);
  await app.getByLabel('Source agent', { exact: true }).selectOption({ label: 'Home team · Lead' });
  const picker = app.getByLabel('Target operator');
  for (const id of [first.operator, operator]) {
    await picker.selectOption({ label: `Remote team · Lead · Operator (${id.slice(-8)})` });
    assert.ok((await picker.inputValue()).endsWith(id));
  }
  // An admitted but capped return survives an actual server restart. Revoke
  // another route under the cap, and verify it never wakes its old source.
  const after = { ...lookup, request: 'restart' };
  await watch.delegate({ ...after, task: 'Report after restart' }, ctx);
  await waitFor(async () =>
    (await feed.entries({ order: 'descending', limit: 10 }, ctx)).items.some((e) =>
      JSON.stringify(e.model ?? []).includes('release1'),
    ),
  );
  const refused = { ...lookup, request: 'busy' };
  assert.equal((await watch.delegate({ ...refused, task: 'Never runs' }, ctx)).state, 'busy');
  assert.equal((await watch.track(refused, ctx)).state, 'unknown');
  await grid.setSettings({ hourly: 1 }, ctx);
  await writeFile(join(temp, 'release1'), '');
  await waitFor(async () => (await watch.track(after, ctx)).state === 'answered');
  const before = (await notices(coordinator.id)).length;
  assert.equal(before, 7);
  // Persist the exact v1 grant row format: UUID-only generation, no wake field.
  const { GrantStore } = await import(join(dir, 'coordination-store.ts'));
  await owner.setGrant({ ...grant, delegate: true }, ctx);
  const oldGeneration = await server.host.root(async (c) => {
    const binding = await (await c.get(GrantStore, {})).getGrant({ agent: lead.id, target }, c);
    assert.match(binding.generation, /^[a-f0-9-]{36}$/);
    assert.equal(Object.hasOwn(binding, 'wake'), false);
    return binding.generation;
  }, ctx);
  await page.close();
  const next = await server.restart(ctx);
  try {
    const reader = await next.client(by, ctx);
    const home = withTicks(await reader.get(GridKind.contract, { workspace: source, thing }, ctx), 'edit');
    await home.setSettings({ hourly: 0 }, ctx);
    await waitFor(async () => (await notices(coordinator.id, reader)).length === before + 1);
    const revived = await (
      await next.client({ kind: 'worker', session: coordinator.id }, ctx)
    ).get(GridBridge, {}, ctx);
    assert.equal((await revived.track(after, ctx)).answer, 'Restart report');
    const revoked = { ...lookup, request: 'revoked' };
    await revived.delegate({ ...revoked, task: 'Do not forward' }, ctx);
    const resumedFeed = withTicks(
      await reader.get(AgentConversation, { session: operator, conversation: ROOT_MAIN }, ctx),
      'read',
    );
    await waitFor(async () =>
      (await resumedFeed.entries({ order: 'descending', limit: 10 }, ctx)).items.some((e) =>
        JSON.stringify(e.model ?? []).includes('release2'),
      ),
    );
    await home.setSettings({ hourly: 1 }, ctx);
    await writeFile(join(temp, 'release2'), '');
    await waitFor(async () => (await revived.track(revoked, ctx)).state === 'answered');
    await (
      await reader.get(Coordination, {}, ctx)
    ).setGrant({ ...grant, agent: coordinator.id, remove: true }, ctx);
    await home.setSettings({ hourly: 0 }, ctx);
    await assert.rejects(revived.track(revoked, ctx));
    await delay(5500);
    assert.equal((await notices(coordinator.id, reader)).length, before + 1);
    console.log('PASS paused delivery across restart, pending revocation and no duplicates');

    const { Queue } = await import(join(dir, 'queue-contract.ts'));
    const route = { ...grant, agent: coordinator.id, delegate: true };
    const control = await reader.get(Coordination, {}, ctx);
    await control.setGrant({ ...route, wake: true }, ctx);
    await control.setGrant(route, ctx);
    assert.equal((await revived.list({}, ctx))[0].wake, false);
    await next.host.root(async (c) => {
      const persisted = await (await c.get(GrantStore, {})).getGrant({ agent: lead.id, target }, c);
      assert.equal(persisted.generation, oldGeneration);
      const queue = await c.get(Queue, { session: operator });
      const binding = await (await c.get(GrantStore, {})).getGrant({ agent: coordinator.id, target }, c);
      const request = `manolo:grid:${binding.generation}:legacy`;
      const author = { kind: 'plugin', plugin: 'manolo.kurowire', name: 'Cross-grid delegation' };
      assert.equal(
        await queue.say({ request, author, text: 'Old work', alone: true, since: null, wakes: false }, c),
        'said',
      );
      await waitFor(
        async () => (await queue.stands({ requests: [request] }, c))[0]?.stand.kind === 'answered',
      );
      const legacy = { ...lookup, request: 'legacy' };
      assert.equal((await revived.delegate({ ...legacy, task: 'No backfill' }, ctx)).state, 'unknown');
      assert.equal((await revived.track(legacy, ctx)).state, 'unknown');
      const mixed = { ...lookup, request: 'mixed' };
      assert.equal((await revived.delegate({ ...mixed, task: 'Test isolation' }, ctx)).state, 'accepted');
      await waitFor(async () =>
        (await resumedFeed.entries({ order: 'descending', limit: 10 }, ctx)).items.some((e) =>
          JSON.stringify(e.model ?? []).includes('release3'),
        ),
      );
      await queue.say(
        { request: 'unrelated', author, text: 'Unrelated steer', alone: false, since: null, wakes: false },
        c,
      );
      await writeFile(join(temp, 'release3'), '');
      await waitFor(async () => (await revived.track(mixed, ctx)).state === 'ended');
      assert.equal((await revived.track(mixed, ctx)).answer, '');
      console.log('PASS legacy input cannot be adopted, mixed operator answers redacted');
      const manual = await (
        await next.client({ kind: 'worker', session: lead.id }, ctx)
      ).get(GridBridge, {}, ctx);
      assert.equal((await manual.list({}, ctx))[0].wake, false);
      const poll = { ...lookup, request: 'manual' };
      assert.equal((await manual.delegate({ ...poll, task: 'No wake' }, ctx)).state, 'accepted');
      await waitFor(async () => (await manual.track(poll, ctx)).answer === 'Manual result');
      assert.ok(
        (await resumedFeed.entries({ order: 'descending', limit: 12 }, ctx)).items.some((e) =>
          JSON.stringify(e.model ?? []).includes('Cross-grid access unavailable'),
        ),
      );
      await delay(5500);
      assert.equal((await notices(lead.id, reader)).length, 0);
      assert.equal((await notices(coordinator.id, reader)).length, before + 1);
      console.log(
        'PASS unmarked v1 grant after restart and replacement without consent: track only, no follow-up or notices',
      );
    }, ctx);
  } finally {
    await next.close(ctx);
  }
  console.log('PASS daemon → live worker tools → authorized operator');
  console.log(
    'PASS cross-project grants, owner and worker boundaries, freeze, delegated reply, demotion, revocation',
  );
}
