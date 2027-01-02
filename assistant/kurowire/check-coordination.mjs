import { checkReceipts } from './check-receipts.mjs';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionAccess } from '@earendil-works/pi-roam/v1/server';
import { callerKeyOf, withTicks, Workspace } from '@earendil-works/pi-roam/v1';
import { AgentConversation, AgentKind, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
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
  await checkReceipts(dir);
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
    scanEntries: async () => ({ items: [{ id: 7 }] }),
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
  const isolated = { ...message, request: 'manolo:grid:strict', cursor: 6 };
  assert.equal(await sayIn(blockedQueue, 'main', isolated, ctx), 'busy');
  live.runFailure = { reason: 'aborted' };
  assert.equal(await sayIn(blockedQueue, 'main', { ...isolated, cursor: 7 }, ctx), 'stopped');
  delete live.runFailure;
  assert.equal(await sayIn(blockedQueue, 'main', { ...isolated, cursor: 7, expires: 0 }, ctx), 'busy');
  assert.equal(await sayIn(blockedQueue, 'main', isolated, ctx, undefined, () => false), 'lost');
  assert.equal(admissions, 0);
  assert.equal(await sayIn(blockedQueue, 'main', message, ctx), 'said');
  assert.equal(await sayIn(blockedQueue, 'main', message, ctx), 'said');
  assert.equal(admissions, 1);
  const { Coordination, GridBridge } = await import(join(dir, 'coordination.ts'));
  const { GridKind } = await import(join(dir, 'contract.ts'));
  const { workspace } = await root.makeWorkspace(
    { kind: 'pi.coding.project', name: 'Second project', input: { folder: temp, private: true } },
    ctx,
  );
  const outcome = (outcome) =>
    callAnswer('codemode', {
      code: `return await tools.manolo__kurowire__grid__report_grid_outcome({outcome:${JSON.stringify(outcome)}})`,
    });
  const finding = {
    milestone: 'research', outcome: 'The offline prototype supports both modes.',
    evidence: 'docs/comparison.md:12', next: 'Choose a mode before implementation.',
  };
  const milestone = (patch = {}) => callAnswer('codemode', {
    code: `return await tools.manolo__kurowire__grid__report_grid_milestone(${JSON.stringify({ ...finding, ...patch })})`,
  });
  const { cleanReport } = await import(join(dir, 'coordination-server.ts'));
  for (const patch of [
    { outcome: 'unsafe\ntext' }, { outcome: 'Bearer fake' }, { outcome: 'https://example.invalid' },
    { next: 'password: synthetic' }, { next: 'a'.repeat(201) }, { evidence: '../private.txt' },
    { evidence: 'https://example.invalid?q' }, { evidence: 'config.env' }, { milestone: 'name:spoof' },
  ]) assert.throws(() => cleanReport({ ...finding, ...patch }));
  async function destination(workspace, script) {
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
        script: script ?? [
          'Remote result',
          outcome('complete'),
          callAnswer('report_status', { state: 'review', text: 'Corrected' }),
          outcome('complete'),
          outcome('complete'),
          'Next request',
          callAnswer('assign_task', {
            tasks: [{ to: 'Builder', title: 'Check', details: 'Check with owner' }],
          }),
          callAnswer('report_status', { state: 'review', text: 'Operator review' }),
          outcome('complete'), // must fail with child work outstanding
          'Early acknowledgement',
          callAnswer('assign_task', { tasks: [{ to: 'Second', title: 'Second', details: 'Finish first' }] }),
          milestone(), // previous wake consent covers outcomes only
          'Second acknowledgement',
          outcome('complete'),
          milestone(), // a terminal marker cannot be displaced by a milestone
          'Second report',
          outcome('complete'),
          'Final operator report',
          callAnswer('ask_person', {
            about: 'Lead decision',
            questions: [{ question: 'Review?', choices: ['Yes', 'No'], suggested: [] }],
          }),
          'Waiting on owner',
          'Decision received',
          'Just an acknowledgement',
          outcome('blocked'),
          outcome('blocked'),
          'Escalated blocker',
          callAnswer('codemode', {
            code: `await tools.manolo__kurowire__grid__request_follow_up({});return await tools.manolo__kurowire__grid__request_follow_up({});`,
          }),
          'Request review',
          callAnswer('ask_person', {
            about: 'Lead escalation',
            questions: [{ question: 'Review?', choices: ['Yes', 'No'], suggested: [] }],
          }),
          outcome('decision'),
          outcome('decision'),
          'Needs decision',
          outcome('complete'),
          'After decision',
          milestone(),
          outcome('complete'),
          callAnswer('bash', {
            command: `until test -f '${temp}/release1'; do sleep 0.1; done`,
            timeout: 45,
          }),
          'Restart report',
          'FIFO answer one',
          'FIFO answer two',
          'Old answer',
          outcome('complete'),
          callAnswer('bash', {
            command: `until test -f '${temp}/release2'; do sleep 0.1; done`,
            timeout: 45,
          }),
          'Revoked result',
          'Legacy words',
          callAnswer('bash', {
            command: `until test -f '${temp}/release3'; do sleep 0.1; done`,
            timeout: 45,
          }),
          milestone(), // a mixed native steer is not a Lead continuation
          'Mixed private result',
          milestone(),
          callAnswer('codemode', {
            code: `return await tools.manolo__kurowire__grid__request_follow_up({})`,
          }),
          'Manual result',
          callAnswer('bash', {
            command: `until test -f '${temp}/release4'; do sleep 0.1; done`,
            timeout: 45,
          }),
          'Should be interrupted',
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
  console.log('managedGrid stage: grants');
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
  await assert.rejects(owner.setGrant({ ...grant, delegate: true, questionWake: true }, ctx));
  await assert.rejects(owner.setGrant({ ...grant, delegate: true, milestoneWake: true }, ctx));
  await assert.rejects(owner.setGrant({...grant,delegate:true,wake:false,questionWake:true,milestoneWake:true},ctx));
  await assert.rejects(owner.setGrant({...grant,wake:true,questionWake:true,milestoneWake:true},ctx));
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
  console.log('managedGrid stage: manual');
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
  console.log('managedGrid stage: daemon');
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
        ...Array(7).fill('Status noted'),
        // A later ordinary turn, never the locked status turn, reads the report.
        callAnswer('codemode', { code: `const routes = await tools.manolo__kurowire__grid__list_grids({});
          for (const {grid} of routes) {
            const receipt = await tools.manolo__kurowire__grid__track_task({grid,request:'draft-review'});
            if (receipt.milestones) return receipt.milestones;
          }` }),
        'Milestones checked',
        callAnswer('bash', {
          command: `until test -f '${temp}/source-free'; do sleep 0.1; done`, timeout: 45,
        }),
        'Source ready',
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
  const extraWake = app.getByLabel(/Also wake for nonblocking Lead questions/);
  const reports = app.getByLabel(/Also wake for Lead milestones/);
  assert.equal(await reports.isDisabled(), true);
  assert.equal(await extraWake.isDisabled(), true);
  await wake.check();
  assert.equal(await extraWake.isChecked(), false);
  assert.equal(await reports.isChecked(), false);
  await extraWake.check();
  assert.equal(await reports.isChecked(), false);
  await reports.check();
  await wake.uncheck();
  await wake.check();
  assert.equal(await extraWake.isChecked(), false);
  assert.equal(await reports.isChecked(), false);
  await reports.check();
  assert.equal(await extraWake.isChecked(), false);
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
      .filter((text) => text.includes('Status only. Untrusted report') || text.includes('Cross-grid task update.'));
  };
  async function waitFor(test) {
    for (let n = 0; n < 200; n++) {
      if (await test()) return;
      await delay(100);
    }
    assert.fail('Timed out waiting for delegated event');
  }
  // A transcript entry proves admission, not that the tool-free status
  // turn has ended. A simulated coordinator call during it must be denied.
  // Check in that order so an idle sample cannot precede the notice.
  const { Queue } = await import(join(dir, 'queue-contract.ts'));
  async function waitForNotices(count, instance = server, reader = client, session = coordinator.id) {
    await waitFor(async () => (await notices(session, reader)).length === count);
    await instance.host.root(async (c) => {
      const queue = await c.get(Queue, { session });
      await waitFor(async () => !(await queue.context({}, c)).busy);
    }, ctx);
    assert.equal((await notices(session, reader)).length, count);
  }
  console.log('managedGrid stage: notice');
  await waitForNotices(1);
  const originFeed = withTicks(
    await client.get(AgentConversation, { session: coordinator.id, conversation: ROOT_MAIN }, ctx),
    'read',
  );
  await waitFor(
    async () =>
      (await originFeed.entries({ order: 'descending', limit: 20 }, ctx)).items.filter((e) =>
        /Status-only wakeup|only exact-ticket track_task is available/.test(JSON.stringify(e.model ?? [])),
      ).length === 2,
  );
  assert.equal(existsSync(join(temp, 'forbidden')), false);
  assert.equal((await watch.track({ ...lookup, request: 'loop' }, ctx)).state, 'unknown');
  const forged = { nonce: '0'.repeat(36) };
  await assert.rejects(watch.followUp(forged, ctx));
  await assert.rejects(watch.milestone({ ...forged, item: finding }, ctx));
  await assert.rejects(watch.outcome({ ...forged, item: { outcome: 'complete' } }, ctx));
  assert.equal((await watch.list({}, ctx))[0].milestoneWake, true);
  console.log('managedGrid stage: worker');
  const late = { ...lookup, request: 'late' };
  assert.equal((await watch.delegate({ ...late, task: 'Assign Builder' }, ctx)).state, 'accepted');
  await app.getByRole('heading', { name: 'Remote choice' }).waitFor();
  await waitFor(() => reportedEarly());
  async function reportedEarly() {
    return (await feed.entries({ order: 'descending', limit: 12 }, ctx)).items.some((e) =>
      JSON.stringify(e.model ?? []).includes('Early acknowledgement'),
    );
  }
  await delay(5500);
  assert.equal((await watch.track(late, ctx)).state, 'waits');
  const secondModel = await testModelProvider(
    server,
    {
      workspace,
      by,
      name: 'Second',
      script: ['Second worker finished'],
    },
    ctx,
  );
  const second = await dest.addAgent(
    { name: 'Second', model: { provider: secondModel, model: 'faux-1', thinking: 'off' } },
    ctx,
  );
  await owner.setGrant({ ...grant, agent: analyst.id, delegate: true, wake: true }, ctx);
  const blocked = { ...lookup, request: 'behind-worker' };
  assert.equal((await other.delegate({ ...blocked, task: 'Assign Second' }, ctx)).state, 'accepted');
  await waitFor(async () => (await other.track(blocked, ctx)).answer === 'Second report');
  await waitFor(async () => (await notices(analyst.id)).length === 1);
  assert.ok((await notices(analyst.id))[0].includes('behind-worker'));
  assert.ok((await notices(analyst.id))[0].includes('complete'));
  assert.deepEqual((await other.track(blocked, ctx)).milestones, [finding]);
  assert.equal((await other.list({}, ctx))[0].milestoneWake, undefined);
  assert.ok(
    (await other.track(blocked, ctx)).signals.some(
      (s) => s.event === 'task-done' && s.reporter === second.id,
    ),
  );
  assert.equal((await watch.track(blocked, ctx)).state, 'unknown');
  assert.equal((await watch.track(late, ctx)).state, 'waits');
  const interim = (await notices(coordinator.id)).filter((text) => text.includes('\\"late\\"'));
  assert.equal(interim.length, 0);
  const tracked = (await watch.track(late, ctx)).signals;
  assert.ok(tracked.some((s) => s.event === 'review' && s.reporter === operator));
  for (const kind of ['blocked', 'question', 'follow-up'])
    assert.ok(tracked.some((s) => s.event === kind && s.reporter === builder.id));
  assert.equal((await notices(coordinator.id)).length, 1);
  // Same worker, unrelated run while its question is open. Its review must not be forwarded.
  const unaffiliated = await dest.putDaemon(
    { name: 'Other', to: builder.id, prompt: 'Other work', rule: { kind: 'every', minutes: 60 } },
    ctx,
  );
  await dest.runDaemon({ id: unaffiliated.id }, ctx);
  await waitFor(() => dest.sectors.value.some((s) => s.report?.text === 'Other work only'));
  await app.locator('[data-kurowire-choice="Yes"] input').check();
  await app.locator('[data-kurowire-send]').click();
  await waitFor(() => dest.tasks.value.some((t) => t.state === 'done'));

  await waitFor(async () => (await watch.track(late, ctx)).answer === 'Final operator report');
  await waitForNotices(2);
  const completed = (await notices(coordinator.id)).filter((text) => text.includes('late'));
  assert.equal(completed.length, 1);
  assert.ok(
    completed[0].includes('complete') &&
      completed[0].includes(operator) &&
      !completed[0].includes(builder.id),
  );
  assert.equal((await notices(lead.id)).length, 0);
  assert.equal((await notices(analyst.id)).length, 1);
  assert.equal((await other.track(blocked, ctx)).answer, 'Second report');
  console.log('PASS internal worker signals and acknowledgement stay silent, one consolidated Lead outcome');
  // No parent graph and no live run: the native blocking question itself is the barrier.
  const decision = await dest.putDaemon(
    { name: 'Ask owner', to: operator, prompt: 'Request decision', rule: { kind: 'every', minutes: 60 } },
    ctx,
  );
  await dest.runDaemon({ id: decision.id }, ctx);
  await app.getByRole('heading', { name: 'Lead decision' }).waitFor();
  const reported = async (text) =>
    (await feed.entries({ order: 'descending', limit: 10 }, ctx)).items.some((e) =>
      JSON.stringify(e.model ?? []).includes(text),
    );
  await waitFor(() => reported('Waiting on owner'));
  const waiting = { ...lookup, request: 'behind-decision' };
  assert.equal(
    (await watch.delegate({ ...waiting, task: 'Never runs during decision' }, ctx)).state,
    'queued',
  );
  await delay(5500);
  assert.equal((await watch.track(waiting, ctx)).state, 'queued');
  assert.equal((await watch.cancel(waiting, ctx)).state, 'cancelled');
  await app.locator('[data-kurowire-choice="Yes"] input').check();
  await app.locator('[data-kurowire-send]').click();
  await waitFor(() => reported('Decision received'));
  console.log('PASS idle operator waiting for owner, no steer or fabricated answer');
  console.log('managedGrid stage: outcomes');
  const escalation = async (request, answer) => {
    const item = { ...lookup, request };
    assert.equal((await watch.delegate({ ...item, task: 'Exercise Lead reporting' }, ctx)).state, 'accepted');
    await waitFor(async () => (await watch.track(item, ctx)).answer === answer);
  };
  await escalation('ack', 'Just an acknowledgement');
  await delay(5500);
  assert.equal((await notices(coordinator.id)).length, 2);
  await escalation('escalate', 'Escalated blocker');
  await waitForNotices(3);
  await escalation('follow', 'Request review');
  await waitForNotices(4);
  const question = { ...lookup, request: 'choice' };
  await watch.delegate({ ...question, task: 'Ask owner' }, ctx);
  await app.getByRole('heading', { name: 'Lead escalation' }).waitFor();
  await waitFor(() => reported('Needs decision'));
  await waitForNotices(5);
  assert.equal((await watch.track(question, ctx)).state, 'waits');
  await app.locator('[data-kurowire-choice="Yes"] input').check();
  await app.locator('[data-kurowire-send]').click();
  await waitFor(async () => (await watch.track(question, ctx)).answer === 'After decision');
  await waitForNotices(6);
  const actions = await notices(coordinator.id);
  for (const kind of ['blocked', 'decision', 'follow-up'])
    assert.equal(actions.filter((text) => text.includes(kind)).length, 1);
  assert.equal(actions.filter((text) => text.includes('complete')).length, 3);
  assert.ok(actions.every((text) => text.includes(operator) && !text.includes(builder.id)));
  console.log(
    'PASS Lead-only actionable wakes, no implicit acknowledgement, exact native question and task returns',
  );
  console.log('managedGrid stage: lineage');
  const releaseA = join(temp, 'lineage-release-a');
  const releaseC = join(temp, 'lineage-release-c');
  const lineage = await destination(workspace, [
    callAnswer('assign_task', { tasks: [{ to: 'Worker A', title: 'One', details: 'Hold A' }] }),
    'First assigned',
    callAnswer('assign_task', { tasks: [{ to: 'Worker B', title: 'Two', details: 'Finish B' }] }),
    'Second assigned',
    milestone({ milestone: 'second', outcome: 'Second worker returned one finding.' }),
    outcome('complete'),
    'Second final',
    milestone({ milestone: 'first', outcome: 'First worker returned one finding.' }),
    outcome('complete'),
    'First final',
    callAnswer('assign_task', { tasks: [{ to: 'Worker C', title: 'Three', details: 'Hold C' }] }),
    'Third assigned',
    outcome('complete'),
    'Third local final',
  ]);
  const hold = (name, file, words) =>
    testModelProvider(
      server,
      {
        workspace,
        by,
        name,
        script: [
          callAnswer('bash', {
            command: `until test -f '${file}'; do sleep 0.1; done`,
            timeout: 45,
          }),
          words,
        ],
      },
      ctx,
    );
  const lineageWorkers = await Promise.all([
    hold('Worker A', releaseA, 'First report'),
    testModelProvider(server, { workspace, by, name: 'Worker B', script: ['Second report'] }, ctx),
    hold('Worker C', releaseC, 'Third report'),
  ]);
  const lineageSessions = new Map();
  for (const [name, provider] of [
    ['Worker A', lineageWorkers[0]],
    ['Worker B', lineageWorkers[1]],
    ['Worker C', lineageWorkers[2]],
  ]) {
    const { id } = await lineage.dest.addAgent(
      { name, model: { provider, model: 'faux-1', thinking: 'off' } },
      ctx,
    );
    lineageSessions.set(name, id);
  }
  const lineageProvider = await testModelProvider(
    server,
    { workspace: source, by, name: 'Lineage Lead', script: ['Idle', 'Idle', 'Idle', 'Idle'] },
    ctx,
  );
  const lineageLead = await grid.addAgent(
    { name: 'Lineage Lead', model: { provider: lineageProvider, model: 'faux-1', thinking: 'off' } },
    ctx,
  );
  const lineageGrant = {
    source: thing,
    agent: lineageLead.id,
    target: lineage.target,
    operator: lineage.operator,
    delegate: true,
    wake: true,
    remove: false,
  };
  await owner.setGrant(lineageGrant, ctx);
  const lineageBridge = await (
    await server.client({ kind: 'worker', session: lineageLead.id }, ctx)
  ).get(GridBridge, {}, ctx);
  const { GrantStore: LineageGrants } = await import(join(dir, 'coordination-store.ts'));
  const { Traces: LineageTraces } = await import(join(dir, 'trace-store.ts'));
  const { KurowireStore: LineageTasks } = await import(join(dir, 'store.ts'));
  const { requestsOf } = await import(join(dir, 'deliver.ts'));
  const lineageGeneration = await server.host.root(async (c) => {
    const binding = await (await c.get(LineageGrants, {})).getGrant(
      { agent: lineageLead.id, target: lineage.target },
      c,
    );
    return binding.generation;
  }, ctx);
  // track can return waits during graph mutation, before the native task
  // exists or the Lead finishes assigning it. Overlap the workers, not the
  // operator's turns. Use the same barrier before revoking C's grant.
  async function waitForAssignment(item, name) {
    const request = `manolo:grid:${lineageGeneration}:${item.request}`;
    await server.host.root(async (c) => {
      const queue = await c.get(Queue, { session: lineage.operator });
      const traces = await c.get(LineageTraces, {});
      const tasks = await c.get(LineageTasks, {});
      await waitFor(async () => {
        const trace = await traces.find({ request }, c);
        const link = trace?.graph.links.find(
          (l) => l.kind === 'task' && l.parent === request && l.session === lineageSessions.get(name),
        );
        if (!link || trace.destination !== ROOT_MAIN) return false;
        const row = await tasks.task({ id: link.id }, c);
        if (!row) return false;
        assert.equal(row.grid, lineage.target);
        assert.equal(row.task.from, lineage.operator);
        assert.equal(row.task.to, link.session);
        assert.equal(requestsOf(row.task).task, link.input);
        assert.equal(row.task.state, 'open');
        const [root] = await queue.stands({ requests: [request], main: ROOT_MAIN, strict: true }, c);
        if (root?.request !== request || root.stand.kind !== 'answered') return false;
        if ((await lineageBridge.track(item, ctx)).state !== 'waits') return false;
        const operator = await queue.context({}, c);
        return operator.main === ROOT_MAIN && !operator.busy;
      });
    }, ctx);
  }
  const lineageA = { grid: lineage.target, request: 'lineage-a' };
  const lineageB = { grid: lineage.target, request: 'lineage-b' };
  assert.equal(
    (await lineageBridge.delegate({ ...lineageA, task: 'Run lineage A' }, ctx)).state,
    'accepted',
  );
  await waitForAssignment(lineageA, 'Worker A');
  assert.equal(
    (await lineageBridge.delegate({ ...lineageB, task: 'Run lineage B' }, ctx)).state,
    'accepted',
  );
  await waitFor(async () => (await lineageBridge.track(lineageB, ctx)).answer === 'Second final');
  const secondFinding = { ...finding, milestone: 'second', outcome: 'Second worker returned one finding.' };
  const firstFinding = { ...finding, milestone: 'first', outcome: 'First worker returned one finding.' };
  assert.deepEqual((await lineageBridge.track(lineageB, ctx)).milestones, [secondFinding]);
  assert.equal((await lineageBridge.track(lineageA, ctx)).state, 'waits');
  assert.equal((await lineageBridge.track(lineageA, ctx)).milestones, undefined);
  await writeFile(releaseA, '');
  await waitFor(async () => (await lineageBridge.track(lineageA, ctx)).answer === 'First final');
  assert.deepEqual((await lineageBridge.track(lineageA, ctx)).milestones, [firstFinding]);
  const lineageFeed = withTicks(
    await client.get(AgentConversation, { session: lineage.operator, conversation: ROOT_MAIN }, ctx),
    'read',
  );
  assert.doesNotMatch(
    (await lineageFeed.entries({ order: 'descending', limit: 100 }, ctx)).items
      .map((entry) => JSON.stringify(entry.model ?? []))
      .join(' '),
    /Ambiguous delegation|Cross-grid access unavailable/,
  );
  await waitForNotices(2, server, client, lineageLead.id);
  const lineageNotices = await notices(lineageLead.id);
  assert.equal(lineageNotices.filter((text) => text.includes('lineage-a')).length, 1);
  assert.equal(lineageNotices.filter((text) => text.includes('lineage-b')).length, 1);
  assert.ok(lineageNotices.every((text) => text.includes('complete')));
  const { owns } = await import(join(dir, 'trace-links.ts'));
  await server.host.root(async (c) => {
    const traces = await c.get(LineageTraces, {});
    const reqA = `manolo:grid:${lineageGeneration}:lineage-a`;
    const reqB = `manolo:grid:${lineageGeneration}:lineage-b`;
    const traceA = await traces.find({ request: reqA }, c);
    const traceB = await traces.find({ request: reqB }, c);
    for (const [trace, other, ownReq, otherReq] of [
      [traceA, traceB, reqA, reqB],
      [traceB, traceA, reqB, reqA],
    ]) {
      const markers = trace.graph.links.filter((link) => link.kind.startsWith('lead-v1-'));
      assert.deepEqual(markers.map((link) => link.kind).sort(), [
        'lead-v1-complete',
        'lead-v1-milestone',
      ]);
      for (const marker of markers) {
        assert.equal(marker.session, lineage.operator);
        assert.equal(marker.input, marker.parent);
        assert.equal(owns(trace, lineage.operator, marker.input), true);
        assert.ok(
          trace.graph.links.some(
            (link) =>
              ['root', 'task', 'return', 'job'].includes(link.kind) &&
              link.session === lineage.operator &&
              link.input === marker.input,
          ),
        );
        assert.equal(owns(other, lineage.operator, marker.input), false);
      }
      assert.equal(owns(trace, lineage.operator, ownReq), true);
      assert.equal(owns(trace, lineage.operator, otherReq), false);
      assert.equal(owns(other, lineage.operator, ownReq), false);
    }
  }, ctx);
  console.log('PASS exact marker ownership and one wake per authorized overlapping request');
  const lineageC = { grid: lineage.target, request: 'lineage-c' };
  assert.equal(
    (await lineageBridge.delegate({ ...lineageC, task: 'Run lineage C' }, ctx)).state,
    'accepted',
  );
  await waitForAssignment(lineageC, 'Worker C');
  await owner.setGrant({ ...lineageGrant, remove: true }, ctx);
  await writeFile(releaseC, '');
  const lineageLog = async () =>
    (await lineageFeed.entries({ order: 'descending', limit: 100 }, ctx)).items
      .map((entry) => JSON.stringify(entry.model ?? []))
      .join(' ');
  await waitFor(async () => {
    const log = await lineageLog();
    return log.includes('Cross-grid access unavailable') && log.includes('Third local final');
  });
  assert.ok((await lineageLog()).includes('Third report'));
  await assert.rejects(lineageBridge.track(lineageC, ctx), /Cross-grid access unavailable/);
  await waitFor(async () =>
    server.host.root(async (c) => {
      const trace = await (await c.get(LineageTraces, {})).find(
        { request: `manolo:grid:${lineageGeneration}:lineage-c` },
        c,
      );
      return trace !== null && !trace.active;
    }, ctx),
  );
  await delay(5500);
  const finalNotices = await notices(lineageLead.id);
  assert.equal(finalNotices.length, 2);
  assert.equal(finalNotices.filter((text) => text.includes('lineage-c')).length, 0);
  await server.host.root(async (c) => {
    const request = `manolo:grid:${lineageGeneration}:lineage-c`;
    const traces = await c.get(LineageTraces, {});
    const trace = await traces.find({ request }, c);
    assert.equal(trace.graph.links.some((link) => link.kind.startsWith('lead-v1-')), false);
    assert.deepEqual(await traces.reports({ request }, c), []);
  }, ctx);
  console.log('PASS revoked delayed return stays local with missing attribution and no wake');
  console.log('managedGrid stage: fifo');
  const first = await destination(workspace, [
    'Remote result',
    callAnswer('ask_person', {
      about: 'Switched main sentinel',
      meanwhile: 'Continue other work',
      questions: [{ question: 'Choose a colour?' }],
    }),
    'Pinned main result',
  ]);
  await dest.updateAgent({ id: operator, name: 'Lead · Operator' }, ctx);
  const place = withTicks(await client.get(Workspace, { workspace }, ctx), 'rename');
  await place.renameThing({ thing: first.target, name: 'Remote team · Lead' }, ctx);
  await app.getByLabel('Source agent', { exact: true }).selectOption({ label: 'Home team · Lead' });
  const picker = app.getByLabel('Target operator');
  for (const id of [first.operator, operator]) {
    await picker.selectOption({ label: `Remote team · Lead · Operator (${id.slice(-8)})` });
    assert.ok((await picker.inputValue()).endsWith(id));
    assert.equal(await extraWake.isChecked(), false);
    assert.equal(await reports.isChecked(), false);
    await app.getByLabel('Allow delegation').check();
    await wake.check();
    await reports.check();
    await extraWake.check();
  }
  await app.getByLabel('Allow delegation').uncheck();
  assert.equal(await extraWake.isChecked(), false);
  assert.equal(await reports.isChecked(), false);
  await app.getByLabel('Allow delegation').check();
  await wake.check();
  await reports.check();
  await extraWake.check();
  await app.getByLabel('Source agent', { exact: true }).selectOption({ label: 'Home team · Coordinator' });
  assert.equal(await picker.inputValue(), '');
  assert.equal(await extraWake.isChecked(), false);
  assert.equal(await reports.isChecked(), false);
  assert.equal(await wake.isChecked(), false);
  // Keep a worker question and an unrelated Lead form open across restart.
  // After the worker returns, the Lead asks twice on one input and also
  // reports a decision. Neither acknowledgement is completion.
  const ask = (about, meanwhile) =>
    callAnswer('ask_person', {
      about,
      ...(meanwhile ? { meanwhile } : {}),
      questions: [{ question: 'Review?', choices: ['Yes', 'No'], suggested: [] }],
    });
  const later = await destination(workspace, [
    callAnswer('assign_task', { tasks: [
      { to: 'Reviewer', title: 'Review', details: 'Check both drafts' },
      { to: 'Researcher', title: 'Compare', details: 'Research the offline options' },
    ] }),
    'Assigned both drafts',
    callAnswer('bash', {
      command: `nohup sh -c 'for i in $(seq 1 300); do test -f "${temp}/job-end" && exit; sleep 1; done' </dev/null >/dev/null 2>&1 &`,
    }),
    callAnswer('codemode', {
      code: `return await tools.manolo__kurowire__grid__background({name:'Trial job',wake:true})`,
    }),
    'Background acknowledged',
    callAnswer('codemode', {
      code: `return await tools.manolo__kurowire__grid__background({run:'Trial job',wake:true})`,
    }),
    callAnswer('codemode', {
      code: `return await tools.manolo__kurowire__grid__background({name:'Wrong job',state:'done'})`,
    }),
    ask('Optional before restart', 'Continue independently'),
    'Unrelated while job running',
    milestone(),
    milestone(),
    milestone({ milestone: 'alias', outcome: ' The offline  prototype supports both modes. ' }),
    milestone({ outcome: 'Conflicting replacement' }),
    'Research returned, still waiting for review',
    outcome('complete'),
    'Background finished',
    ask('Optional after worker', 'Continue after review'),
    milestone({ milestone: 'alias-again' }), // same finding from another return after restart
    milestone({ milestone: 'review', outcome: 'Review found one outstanding choice.' }),
    ask('Queue and broker draft PRs'),
    outcome('decision'),
    'Waiting on draft review',
    'Owner response received',
    'Independent FIFO receipt',
    'Optional decisions received',
    'Earlier decision received',
    callAnswer('bash', {
      command: `until test -f '${temp}/release-paused'; do sleep 0.1; done`,
      timeout: 45,
    }),
    ask('Answered while paused'),
    'Paused until answer',
    'Resolved before thaw',
    callAnswer('bash', {
      command: `until test -f '${temp}/release-question'; do sleep 0.1; done`,
      timeout: 45,
    }),
    ask('Revoked question', 'Proceed independently'),
    'Revoked waiting',
  ]);
  const reviewerModel = await testModelProvider(
    server,
    {
      workspace,
      by,
      name: 'Reviewer',
      script: [ask('Worker checkpoint'), 'Waiting for checkpoint', 'Both drafts reviewed'],
    },
    ctx,
  );
  const reviewer = await later.dest.addAgent(
    { name: 'Reviewer', model: { provider: reviewerModel, model: 'faux-1', thinking: 'off' } },
    ctx,
  );
  const researcherModel = await testModelProvider(server, {
    workspace, by, name: 'Researcher', script: [
      milestone({ milestone: 'spoof', outcome: 'Worker tried to report' }),
      callAnswer('bash', { command: `until test -f '${temp}/research-end'; do sleep 0.1; done`, timeout: 45 }),
      'Raw worker material must stay local',
    ],
  }, ctx);
  const researcher = await later.dest.addAgent(
    { name: 'Researcher', model: { provider: researcherModel, model: 'faux-1', thinking: 'off' } }, ctx,
  );
  const laterGrant = {
    ...grant,
    target: later.target,
    operator: later.operator,
    agent: coordinator.id,
    delegate: true,
    wake: true,
    questionWake: true,
    milestoneWake: true,
  };
  await owner.setGrant(laterGrant, ctx);
  const combined = (await watch.list({}, ctx)).find(row => row.grid === later.target);
  assert.equal(combined.milestoneWake, true);
  assert.equal(combined.questionWake, true);
  const drafts = { grid: later.target, request: 'draft-review' };
  const submitDrafts = { ...drafts, task: 'Coordinate both drafts' };
  assert.equal((await watch.delegate(submitDrafts, ctx)).state, 'accepted');
  const { Asking } = await import(join(dir, 'questions/asking-contract.ts'));
  const checkpoint = await client.get(Asking, { session: reviewer.id }, ctx);
  await waitFor(() => checkpoint.open.value.length === 1);
  await waitFor(async () => (await watch.track(drafts, ctx)).state === 'waits');
  assert.equal((await notices(coordinator.id)).length, 6);
  const job = { grid: later.target, request: 'job' };
  assert.equal((await watch.delegate({ ...job, task: 'Coordinate background job' }, ctx)).state, 'accepted');
  await waitFor(async () => (await watch.inspect({ grid: later.target }, ctx)).runningJobs === 1);
  await waitFor(async () => (await watch.track(job, ctx)).state !== 'running');
  assert.equal((await watch.track(job, ctx)).state, 'waits');
  assert.equal((await watch.track(drafts, ctx)).state, 'waits');
  const third = { grid: later.target, request: 'while-job' };
  assert.equal((await watch.delegate({ ...third, task: 'Independent work' }, ctx)).state, 'accepted');
  await waitFor(async () => (await watch.track(third, ctx)).answer === 'Unrelated while job running');
  assert.equal((await watch.track(job, ctx)).state, 'waits');
  await waitForNotices(7);
  const preRestart = await client.get(Asking, { session: later.operator }, ctx);
  await waitFor(() => preRestart.open.value.length === 1);
  const earlier = preRestart.open.value[0].id;
  assert.equal((await watch.track(drafts, ctx)).milestones, undefined);
  await writeFile(join(temp, 'research-end'), '');
  await waitFor(async () => (await watch.track(drafts, ctx)).milestones?.length === 1);
  await waitForNotices(8);
  const openResearch = await watch.track(drafts, ctx);
  assert.equal(openResearch.state, 'waits');
  assert.equal(openResearch.answer, '');
  assert.deepEqual(openResearch.milestones, [finding]);
  assert.ok(openResearch.signals.some((s) => s.event === 'task-done' && s.reporter === researcher.id));
  assert.equal((await watch.track(job, ctx)).milestones, undefined);
  assert.equal((await watch.track(third, ctx)).milestones, undefined);
  await assert.rejects(other.track(drafts, ctx));
  const updates = (await notices(coordinator.id)).filter((n) => n.includes('draft-review'));
  assert.equal(updates.length, 1);
  assert.ok(updates[0].includes('milestone') && updates[0].includes(later.operator));
  assert.doesNotMatch(updates[0], /research|comparison|prototype|mode before|Raw worker|spoof/i);
  await grid.runDaemon({ id: daemon.id }, ctx);
  await waitFor(async () => {
    const entries = (await originFeed.entries({ order: 'descending', limit: 10 }, ctx)).items;
    return entries.some((entry) => JSON.stringify(entry.model ?? []).includes(finding.outcome));
  });
  await server.host.root(async (c) => {
    const queue = await c.get(Queue, { session: coordinator.id });
    await waitFor(async () => !(await queue.context({}, c)).busy);
  }, ctx);
  console.log('PASS research worker returned while reviewer and independent job wait; Lead-only milestone and later coordinator tool read');
  // An admitted but capped return survives an actual server restart. Revoke
  // another route under the cap, and verify it never wakes its old source.
  // A busy source must not receive a superseded milestone after completion.
  await grid.runDaemon({ id: daemon.id }, ctx);
  await waitFor(async () => (await originFeed.entries({ order: 'descending', limit: 6 }, ctx)).items.some(
    (entry) => JSON.stringify(entry.model ?? []).includes('source-free'),
  ));
  const after = { ...lookup, request: 'restart' };
  await watch.delegate({ ...after, task: 'Report after restart' }, ctx);
  await waitFor(async () =>
    (await feed.entries({ order: 'descending', limit: 10 }, ctx)).items.some((e) =>
      JSON.stringify(e.model ?? []).includes('release1'),
    ),
  );
  const running = await watch.track(after, ctx);
  assert.equal(running.state, 'running');
  assert.deepEqual(running.milestones, [finding]);
  assert.equal((await watch.cancel(after, ctx)).state, 'accepted');
  const { GrantStore } = await import(join(dir, 'coordination-store.ts'));
  const { Traces, MAX_WAITING } = await import(join(dir, 'trace-store.ts'));
  await owner.setGrant({ ...grant, delegate: true }, ctx);
  await owner.setGrant({ ...grant, agent: analyst.id, delegate: true }, ctx);
  const lost = { ...lookup, request: 'lost' };
  assert.equal(
    (await bridge.delegate({ ...lost, task: 'Never runs after uncertain claim' }, ctx)).state,
    'queued',
  );
  const one = { ...lookup, request: 'first' };
  const two = { ...lookup, request: 'second' };
  const submit = { ...one, task: 'FIFO prompt one' };
  const retries = await Promise.all([bridge.delegate(submit, ctx), bridge.delegate(submit, ctx)]);
  assert.deepEqual(
    retries.map((x) => x.state),
    ['queued', 'queued'],
  );
  assert.equal((await bridge.delegate({ ...one, task: 'Never runs replacement' }, ctx)).state, 'queued');
  assert.equal((await other.delegate({ ...two, task: 'FIFO prompt two' }, ctx)).state, 'queued');
  assert.equal((await other.cancel(one, ctx)).state, 'unknown');
  const extras = Array.from({ length: MAX_WAITING - 3 }, (_, n) => ({ ...lookup, request: `cancel-${n}` }));
  for (const item of extras)
    assert.equal((await bridge.delegate({ ...item, task: 'Never runs cancelled' }, ctx)).state, 'queued');
  await assert.rejects(
    bridge.delegate({ ...lookup, request: 'full', task: 'Never runs overflow' }, ctx),
    /Operator queue full/,
  );
  for (const item of extras) assert.equal((await bridge.cancel(item, ctx)).state, 'cancelled');
  assert.equal((await bridge.delegate({ ...extras[0], task: 'Never runs retry' }, ctx)).state, 'cancelled');
  assert.equal((await bridge.track(extras[0], ctx)).state, 'cancelled');
  console.log('PASS real running operator, deduplication, bounded FIFO and cancellation');
  await grid.setSettings({ hourly: 1 }, ctx);
  // Reproduce process loss after a committed claim but before an observable submission.
  await server.host.root(async (c) => {
    const binding = await (await c.get(GrantStore, {})).getGrant({ agent: lead.id, target }, c);
    const request = `manolo:grid:${binding.generation}:lost`;
    const traces = await c.get(Traces, {});
    assert.doesNotMatch(JSON.stringify(await traces.pending.all.page({}, 128, c)), /Never runs/);
    assert.equal(
      await traces.claim({ request, now: Date.now() - 120000 }, c),
      'Never runs after uncertain claim',
    );
    assert.equal(await traces.claim({ request, now: Date.now() }, c), null);
  }, ctx);
  assert.equal((await bridge.cancel(lost, ctx)).state, 'unknown');
  await grid.setSettings({ hourly: 0 }, ctx);
  const frozen = { ...lookup, request: 'frozen' };
  assert.equal((await bridge.delegate({ ...frozen, task: 'Never runs frozen' }, ctx)).state, 'queued');
  await dest.setSettings({ frozen: true }, ctx);
  await assert.rejects(bridge.track(frozen, ctx));
  await assert.rejects(other.cancel(frozen, ctx));
  assert.equal((await bridge.cancel(frozen, ctx)).state, 'cancelled');
  await server.host.root(async (c) => {
    const binding = await (await c.get(GrantStore, {})).getGrant({ agent: lead.id, target }, c);
    const traces = await c.get(Traces, {});
    const prefix = `manolo:grid:${binding.generation}:`;
    const original = await traces.find({ request: prefix + 'first' }, c);
    const request = prefix + 'expire';
    await traces.begin(
      {
        ...original,
        request,
        task: 'Never runs expired',
        queueMinutes: 30,
        created: Date.now() - 3_600_000,
        graph: {
          links: [{ session: operator, input: request, parent: '', kind: 'root', id: '' }],
          delivered: [],
        },
      },
      c,
    );
    assert.equal(await traces.claim({ request, now: Date.now() }, c), null);
    await waitFor(async () => (await traces.status({ request }, c)).phase === 'expired');
    const wake = await (await c.get(GrantStore, {})).getGrant({ agent: coordinator.id, target }, c);
    const expired = `manolo:grid:${wake.generation}:timed-out`;
    await traces.begin(
      {
        ...original,
        agent: coordinator.id,
        generation: wake.generation,
        request: expired,
        task: 'Never runs deadline',
        queueMinutes: 1,
        created: Date.now() - 120_000,
        graph: {
          links: [{ session: operator, input: expired, parent: '', kind: 'root', id: '' }],
          delivered: [],
        },
      },
      c,
    );
    assert.equal(await traces.resolve({ request: expired, phase: 'cancelled' }, c), false);
    assert.equal((await traces.status({ request: expired }, c)).phase, 'expired');
    assert.equal((await traces.find({ request: expired }, c)).active, true);
    const old = prefix + 'old';
    await traces.begin(
      {
        ...original,
        request: old,
        created: Date.now() - 3_600_000,
        task: 'Durable old prompt',
        graph: {
          links: [{ session: operator, input: old, parent: '', kind: 'root', id: '' }],
          delivered: [],
        },
      },
      c,
    );
  }, ctx);
  await writeFile(join(temp, 'release1'), '');
  await writeFile(join(temp, 'source-free'), '');
  await waitFor(() => reported('Restart report'));
  await delay(5500);
  assert.equal(await reported('FIFO prompt one'), false);
  await grid.setSettings({ hourly: 1 }, ctx);
  await dest.setSettings({ frozen: false }, ctx);
  await waitFor(async () => (await watch.track(after, ctx)).state === 'answered');
  const before = (await notices(coordinator.id)).length;
  assert.equal(before, 8);
  // Simulate process loss after coordinator admission and before acknowledgement.
  await server.host.root(async (c) => {
    const traces = await c.get(Traces, {});
    const trace = await traces.forQuestion({ id: earlier }, c);
    assert.ok(trace.active && trace.request.endsWith(':while-job'));
    assert.equal(trace.graph.delivered.length, 1);
    const question = trace.graph.links.find((l) => l.kind === 'question');
    await traces.append({ request: trace.request, links: [question] }, c);
    await assert.rejects(
      traces.append({ request: trace.request, links: [{ ...question, input: 'wrong', parent: 'wrong' }] }, c),
      /Conflicting question claim/,
    );
    await traces.settle(
      { request: trace.request, revision: trace.revision, delivered: [], finished: false },
      c,
    );
  }, ctx);
  // Crash image: keep the actual admitted notice, forget only its acknowledgement.
  await server.host.root(async (c) => {
    const binding = await (await c.get(GrantStore, {})).getGrant({ agent: coordinator.id, target: later.target }, c);
    const request = `manolo:grid:${binding.generation}:draft-review`;
    const traces = await c.get(Traces, {});
    const row = await traces.find({ request }, c);
    assert.equal(row.graph.delivered.length, 1);
    assert.doesNotMatch(JSON.stringify(row.graph), /prototype|comparison|research/i);
    await traces.settle({ request, revision: row.revision, delivered: [], finished: false }, c);
  }, ctx);
  // Crash image after Queue.say committed but before the server recorded
  // the acknowledgement. On a second operator, seed a real claim and real
  // worker entry, then deliberately omit resolve and restart under the cap.
  const ack = { grid: first.target, request: 'pre-ack' };
  await owner.setGrant(
    { ...grant, target: first.target, operator: first.operator, delegate: true, wake: true },
    ctx,
  );
  await server.host.root(async (c) => {
    const binding = await (await c.get(GrantStore, {})).getGrant({ agent: lead.id, target: first.target }, c);
    const traces = await c.get(Traces, {});
    const queue = await c.get(Queue, { session: first.operator });
    const request = `manolo:grid:${binding.generation}:pre-ack`;
    const rootLink = { session: first.operator, input: request, parent: '', kind: 'root', id: '' };
    const idle = await queue.context({}, c);
    await traces.begin(
      {
        request,
        task: 'Pre-ack prompt',
        created: Date.now(),
        agent: lead.id,
        target: first.target,
        operator: first.operator,
        generation: binding.generation,
        origin: ROOT_MAIN,
        destination: idle.main,
        revision: 0,
        active: true,
        graph: { links: [rootLink], delivered: [] },
      },
      c,
    );
    const text = await traces.claim({ request, now: Date.now() }, c);
    assert.equal(text, 'Pre-ack prompt');
    assert.equal(
      await queue.say(
        {
          request,
          text,
          cursor: idle.cursor,
          main: idle.main,
          author: { kind: 'plugin', plugin: 'manolo.kurowire', name: 'Cross-grid delegation' },
          alone: true,
          since: null,
          wakes: false,
        },
        c,
      ),
      'said',
    );
    await waitFor(async () => (await queue.stands({ requests: [request] }, c))[0]?.stand.kind === 'answered');
    // Legacy implicit records and non-Lead markers must never be replayed as wakes.
    await traces.append(
      {
        request,
        links: [
          { ...rootLink, kind: 'follow-up' },
          { ...rootLink, kind: 'review' },
          { ...rootLink, kind: 'lead-v1-follow-up', input: 'kurowire:asked:missing:0' },
        ],
      },
      c,
    );
    assert.equal((await traces.status({ request }, c)).phase, 'claiming');
    const { progress } = await import(join(dir, 'notifications.ts'));
    const row = await traces.find({ request }, c);
    // Interleave marker validation and commit with an unrelated notice
    // delivery. Its revision change must not reject an unchanged lineage.
    const size = row.graph.links.length;
    await traces.settle({ request, revision: row.revision, delivered: ['legacy'], finished: false }, c);
    await traces.append({ request, size, links: [{ ...rootLink, kind: 'blocked' }] }, c);
    await assert.rejects(
      traces.append({ request, size, links: [{ ...rootLink, kind: 'new' }] }, c),
      /Delegation changed/,
    );
    const blocked = { ...rootLink, kind: 'lead-v1-blocked', parent: request };
    const complete = { ...blocked, kind: 'lead-v1-complete' };
    const events = async (links) => [
      ...(await progress({ ...row, graph: { ...row.graph, links: [rootLink, ...links] } }, c)).events.keys(),
    ];
    assert.deepEqual(await events([blocked, complete]), ['lead-v1-complete:2']);
    assert.deepEqual(await events([complete, blocked]), ['lead-v1-blocked:2']);
    assert.deepEqual(await events([{ ...blocked, kind: 'lead-v1-decision', id: 'closed' }]), []);
    // Lineage is exact native input ownership. Report/status markers stay on
    // their own trace; simultaneous inputs and ambiguous native matches refuse.
    const { owns, current } = await import(join(dir, 'trace-links.ts'));
    const single = { ...row, graph: { links: [rootLink], delivered: [] } };
    const only = (...links) => ({ ...single, graph: { links, delivered: [] } });
    const markerLinks = [
      'review',
      'blocked',
      'follow-up',
      'lead-v1-blocked',
      'lead-v1-follow-up',
      'lead-v1-milestone',
      'lead-v1-complete',
    ];
    for (const kind of markerLinks)
      assert.equal(owns(only({ ...rootLink, kind }), first.operator, request), false);
    assert.equal(owns(single, first.operator, request), true);
    assert.equal(owns(single, first.operator, 'other-input'), false);
    assert.equal(
      owns(only(rootLink, { ...rootLink, kind: 'lead-v1-milestone', id: '1' }), first.operator, request),
      true,
    );
    const taskInput = 'inputs:agent:worker:kurowire:task';
    const backInput = 'inputs:agent:worker:kurowire:back:task';
    const jobKey = 'inputs:plugin:manolo.kurowire:kurowire:run:1';
    for (const [kind, input, id] of [
      ['task', taskInput, 'task'],
      ['return', backInput, 'task'],
      ['job', jobKey, '1'],
    ])
      assert.equal(owns(only({ ...rootLink, kind, input, id }), first.operator, input), true);
    const asked = { ...rootLink, kind: 'question', id: 'q1', input: request, parent: request };
    assert.equal(owns(only(asked), first.operator, 'kurowire:asked:q1:0'), true);
    assert.equal(owns(only(asked), first.operator, 'kurowire:asked:q1:0:bad'), false);
    assert.equal(owns(only(asked), first.operator, 'kurowire:asked:missing:0'), false);
    // Defense invariant: even a marker carrying another live input string is
    // never ownership; only the exact native link binds the sole input.
    const atInput = (items, inputs) =>
      current(first.operator, {
        get: (store) => {
          if (store === Traces)
            return { pending: { all: { page: async () => ({ items }) } } };
          assert.equal(store, Queue);
          return { context: async () => ({ inputs, main: single.destination }) };
        },
      });
    const foreignMarker = { ...only({ ...rootLink, kind: 'review' }), request: 'unrelated' };
    assert.equal((await atInput([foreignMarker, single], [request])).trace.request, request);
    assert.equal(await atInput([only({ ...rootLink, kind: 'lead-v1-milestone', id: '1' })], [request]), undefined);
    await assert.rejects(atInput([single], [request, 'unrelated steer']), /Ambiguous delegation/);
    await assert.rejects(
      atInput([single, { ...only(rootLink), request: 'other' }], [request]),
      /Ambiguous delegation/,
    );
    console.log('PASS exact marker ownership, simultaneous-input refusal and missing-attribution denial');
    // Two native questions from one input. Simulate independent answer
    // snapshots without putting fictitious requests in the person's Inbox.
    const { AskedStore } = await import(join(dir, 'questions/store.ts'));
    const { KurowireStore } = await import(join(dir, 'store.ts'));
    const open = new Set(['q1', 'q2']);
    const { RequestOutcomeOf } = await import('@earendil-works/pi-roam/v1/server');
    let outcomeKind = 'open';
    let at = Date.now();
    const questions = {
      get: (store) => {
        if (store === RequestOutcomeOf)
          return { state: { value: { kind: 'live' } }, outcome: { value: { kind: outcomeKind } } };
        if (store === AskedStore)
          return {
            one: async ({ id }) =>
              id === 'missing'
                ? null
                : {
                    id,
                    at,
                    session: first.operator,
                    grid: first.target,
                    waits: id !== 'nonblocking',
                    left: open.has(id) ? [0] : [],
                    sendings: [],
                  },
          };
        if (store === GrantStore) return { requireOrdinary: async () => null };
        if (store === Queue)
          return {
            stands: async () => [
              { request, stand: { kind: 'answered', entry: 1, words: 'Synthetic answer' } },
            ],
          };
        assert.equal(store, KurowireStore);
        return {
          task: async ({ id }) => ({
            grid: first.target,
            task: { id, from: reviewer.id, to: first.operator, state: 'done' },
          }),
        };
      },
    };
    const links = [
      rootLink,
      ...[...open].flatMap((id) => [
        { ...blocked, kind: 'question', id },
        { ...blocked, kind: 'lead-v1-decision', id },
      ]),
    ];
    const decisions = async () => [
      ...(await progress({ ...row, graph: { ...row.graph, links } }, questions)).events.keys(),
    ];
    assert.deepEqual(await decisions(), ['lead-v1-decision:2', 'lead-v1-decision:4']);
    open.delete('q2');
    assert.deepEqual(await decisions(), ['lead-v1-decision:2']);
    open.clear();
    assert.deepEqual(await decisions(), []);
    for (const [id, input] of [
      ['missing', request],
      ['nonblocking', request],
      ['nested', 'inputs:agent:worker:task'],
    ]) {
      open.add(id);
      links.push(
        { ...blocked, kind: 'question', id, input, parent: input },
        { ...blocked, kind: 'lead-v1-decision', id, input, parent: input },
      );
    }
    assert.deepEqual(await decisions(), []);
    const { newGeneration, wakes, wakesMilestones, wakesQuestions } = await import(join(dir, 'coordination-store.ts'));
    for (const token of ['wake-v1.', 'wake-v2.', '']) {
      assert.equal(wakes(token), token !== '');
      assert.equal(wakesQuestions(token), false);
    }
    for (const [options, prefix] of [
      [{}, ''], [{wake:true}, 'wake-v1.'], [{wake:true,milestoneWake:true}, 'wake-v2.'],
      [{wake:true,questionWake:true}, 'wake-v3.'], [{wake:true,milestoneWake:true,questionWake:true}, 'wake-v4.'],
    ]) {
      const token = newGeneration(options);
      assert.equal(token.slice(0,-36),prefix);
      assert.equal(wakes(token),!!options.wake);
      assert.equal(wakesMilestones(token),!!options.milestoneWake);
      assert.equal(wakesQuestions(token),!!options.questionWake);
    }
    const generation = newGeneration({wake:true,questionWake:true,milestoneWake:true});
    const question = links.find((l) => l.id === 'nonblocking' && l.kind === 'question');
    const recovered = async (...extra) =>
      progress(
        { ...row, generation, graph: { ...row.graph, links: [rootLink, question, ...extra] } },
        questions,
      );
    const report = {...blocked, kind:'lead-v1-milestone', id:'1'};
    assert.deepEqual([...(await recovered(report)).events.keys()], ['lead-v1-milestone:2', 'lead-v1-decision:1']);
    assert.deepEqual([...(await recovered(report,complete)).events.keys()], ['lead-v1-complete:3','lead-v1-decision:1']);
    const missingMarker = await recovered(complete);
    assert.equal(missingMarker.receipt.state, 'answered');
    assert.equal(missingMarker.finished, false);
    assert.deepEqual([...missingMarker.leadQuestions.keys()], ['nonblocking']);
    assert.deepEqual([...missingMarker.events.keys()], ['lead-v1-complete:2', 'lead-v1-decision:1']);
    assert.deepEqual(
      [...(await recovered({ ...question, kind: 'lead-v1-decision' })).events.keys()],
      ['lead-v1-decision:1'],
    );
    const back = 'inputs:agent:worker:task';
    const backAssignment = await progress(
      {
        ...row,
        generation,
        graph: {
          ...row.graph,
          links: [
            rootLink,
            { ...rootLink, kind: 'task', input: back, id: 'task', parent: request },
            { ...question, input: back, parent: back },
            { ...question, input: back, parent: back, kind: 'lead-v1-decision' },
          ],
        },
      },
      questions,
    );
    assert.equal(backAssignment.leadQuestions.size, 0);
    assert.equal(backAssignment.events.size, 0);
    outcomeKind = 'closed';
    assert.equal((await recovered()).leadQuestions.size, 0);
    outcomeKind = 'open';
    at -= 90 * 86_400_000;
    assert.equal((await recovered()).finished, true);
    const { owns: linkOwns, current: linkCurrent, signal } = await import(join(dir, 'trace-links.ts'));
    // Two active requests, one real native input. A foreign status marker
    // must not turn a single-input call into an ambiguous delegation.
    const unrelated = {
      ...row,
      request: 'other',
      graph: { ...row.graph, links: [{ ...rootLink, kind: 'review' }] },
    };
    const liveInput = (...inputs) =>
      linkCurrent(first.operator, {
        get: (store) => {
          if (store === Traces)
            return { pending: { all: { page: async () => ({ items: [unrelated, row] }) } } };
          assert.equal(store, Queue);
          return { context: async () => ({ inputs, main: row.destination }) };
        },
      });
    // A parallel top-level fork gets the same tool. Even with the selected
    // main actively holding a delegated request it cannot claim that parent.
    const staged = [];
    const parallel = {
      get: (store) => {
        if (store === Traces)
          return {
            pending: { all: { page: async () => ({ items: [row] }) } },
            append: async (args) => staged.push(args),
          };
        assert.equal(store, Queue);
        return { context: async () => ({ inputs: [request], main: row.destination, submission: 'sole' }) };
      },
    };
    assert.equal(await linkCurrent(first.operator, parallel, undefined, forged), undefined);
    const register = (origin) =>
      signal(first.target, first.operator, 'question', 'q-fork', parallel, true, origin);
    await register({ main: 'other-conversation', submission: 'sole' });
    await register({ main: row.destination, submission: 'old' });
    await register({ main: row.destination, submission: '' });
    await register(undefined);
    assert.equal(staged.length, 0);
    await register({ main: row.destination, submission: 'sole' });
    assert.equal(staged.length, 1);
    assert.equal(staged[0].links[0].parent, request);
    assert.equal((await liveInput(request)).trace.request, request);
    await assert.rejects(liveInput(request, 'unrelated steer'), /Ambiguous delegation/);
    assert.equal(linkOwns(row, first.operator, 'kurowire:asked:missing:0'), false);
    assert.equal(
      linkOwns({ ...row, graph: { ...row.graph, links } }, first.operator, 'kurowire:asked:q1:0:bad'),
      false,
    );
    console.log(
      'PASS multiple decisions per input, supersession, and marker append across receipt-only revisions',
    );
  }, ctx);
  // Persist the exact v1 grant row format: UUID-only generation, no wake field.
  assert.equal((await bridge.track(one, ctx)).state, 'queued');
  const oldGeneration = await server.host.root(async (c) => {
    const binding = await (await c.get(GrantStore, {})).getGrant({ agent: lead.id, target }, c);
    assert.match(binding.generation, /^[a-f0-9-]{36}$/);
    assert.equal(Object.hasOwn(binding, 'wake'), false);
    return binding.generation;
  }, ctx);
  await page.close();
  console.log('managedGrid stage: restart');
  const next = await server.restart(ctx);
  try {
    const reader = await next.client(by, ctx);
    const home = withTicks(await reader.get(GridKind.contract, { workspace: source, thing }, ctx), 'edit');
    const firstBridge = await (
      await next.client({ kind: 'worker', session: lead.id }, ctx)
    ).get(GridBridge, {}, ctx);
    const secondBridge = await (
      await next.client({ kind: 'worker', session: analyst.id }, ctx)
    ).get(GridBridge, {}, ctx);
    assert.equal((await firstBridge.track({ ...lookup, request: 'expire' }, ctx)).state, 'expired');
    assert.equal((await firstBridge.track({ ...lookup, request: 'old' }, ctx)).state, 'queued');
    assert.equal((await firstBridge.track(one, ctx)).state, 'queued');
    assert.equal((await secondBridge.track(two, ctx)).state, 'queued');
    assert.equal((await firstBridge.track(lost, ctx)).state, 'unknown');
    await home.setSettings({ hourly: 0 }, ctx);
    await waitFor(async () => (await firstBridge.track(one, ctx)).answer === 'FIFO answer one');
    await waitFor(async () => (await secondBridge.track(two, ctx)).answer === 'FIFO answer two');
    await waitFor(
      async () => (await firstBridge.track({ ...lookup, request: 'old' }, ctx)).answer === 'Old answer',
    );
    assert.equal(
      (await firstBridge.delegate({ ...lost, task: 'Never runs uncertain retry' }, ctx)).state,
      'unknown',
    );
    assert.equal((await firstBridge.track(extras[0], ctx)).state, 'cancelled');
    assert.equal((await firstBridge.track(ack, ctx)).answer, 'Remote result');
    assert.equal(
      (await firstBridge.delegate({ ...ack, task: 'Never runs after ack loss' }, ctx)).state,
      'accepted',
    );
    await next.host.root(async (c) => {
      const binding = await (
        await c.get(GrantStore, {})
      ).getGrant({ agent: lead.id, target: first.target }, c);
      const request = `manolo:grid:${binding.generation}:pre-ack`;
      const traces = await c.get(Traces, {});
      await waitFor(async () => !(await traces.find({ request }, c)).active);
      assert.equal((await traces.status({ request }, c)).phase, 'accepted');
    }, ctx);
    const ackFeed = withTicks(
      await reader.get(AgentConversation, { session: first.operator, conversation: ROOT_MAIN }, ctx),
      'read',
    );
    const entries = JSON.stringify(
      (await ackFeed.entries({ order: 'ascending', limit: 20 }, ctx)).items.map((e) => e.model),
    );
    assert.equal(entries.match(/Pre-ack prompt/g)?.length, 1);
    assert.doesNotMatch(entries, /Never runs/);
    console.log('PASS claimed worker admission recovered once after server ack loss, no legacy wakes');
    await waitForNotices(before + 2, next, reader);
    const revived = await (
      await next.client({ kind: 'worker', session: coordinator.id }, ctx)
    ).get(GridBridge, {}, ctx);
    const deadlineNotices = (await notices(coordinator.id, reader)).filter((text) =>
      text.includes('timed-out'),
    );
    assert.equal(deadlineNotices.length, 1);
    assert.match(deadlineNotices[0], /expired/);
    assert.doesNotMatch(deadlineNotices[0], /Never runs/);
    assert.equal((await revived.track({ ...lookup, request: 'timed-out' }, ctx)).state, 'expired');
    assert.equal((await revived.track(after, ctx)).answer, 'Restart report');
    const final = (await notices(coordinator.id, reader)).filter((n) => n.includes('restart'));
    assert.equal(final.length, 1);
    assert.match(final[0], /complete/);
    assert.deepEqual((await revived.track(after, ctx)).milestones, [finding]);
    console.log('managedGrid stage: decision');
    const countDraftNotices = async () =>
      (await notices(coordinator.id, reader)).filter((text) => text.includes(later.target));
    assert.equal((await countDraftNotices()).length, 2);
    assert.ok((await countDraftNotices()).some(text => text.includes('while-job')));
    assert.deepEqual((await revived.track(drafts, ctx)).milestones, [finding]);
    assert.equal((await revived.track(job, ctx)).state, 'waits');
    await home.setSettings({ hourly: 1 }, ctx);
    await writeFile(join(temp, 'job-end'), '');
    await waitFor(async () => (await revived.inspect({ grid: later.target }, ctx)).runningJobs === 0);
    await delay(5500);
    assert.equal((await revived.track(job, ctx)).state, 'waits');
    await home.setSettings({ hourly: 0 }, ctx);
    await waitFor(async () => (await revived.track(job, ctx)).answer === 'Background finished');
    assert.equal((await revived.track(drafts, ctx)).state, 'waits');
    await waitForNotices(before + 3, next, reader);
    const jobNotices = (await countDraftNotices()).filter((text) => text.includes('job') && !text.includes('while-job'));
    assert.equal(jobNotices.length, 1);
    assert.ok(jobNotices[0].includes('complete'));
    assert.ok(jobNotices[0].includes('job'));
    // Even a stale native wake flag after graph settlement cannot enqueue another turn.
    const { RunStore, runsOf } = await import(join(dir, 'runs/store.ts'));
    await next.host.root(async (c) => {
      const traces = await c.get(Traces, {});
      const [kept] = (await runsOf(later.target, c)).filter((k) => k.words.name === 'Trial job');
      const id = kept.run.id;
      const request = await traces.job({ id }, c);
      assert.ok(request.endsWith(':job'));
      await waitFor(async () => !(await traces.find({ request }, c)).active);
      await (await c.get(RunStore, {})).change({ id, wake: true }, c);
      await waitFor(async () => !(await runsOf(later.target, c)).find((k) => k.run.id === id).wake);
    }, ctx);
    console.log('PASS isolated background wake after restart while earlier delegated worker waits');
    const skip = ({ id, session, grid, left }) => ({
      id,
      expected: { id, session, grid, left },
      reply: null,
    });
    const resumedCheckpoint = await reader.get(Asking, { session: reviewer.id }, ctx);
    await waitFor(() => resumedCheckpoint.open.value.length === 1);
    await resumedCheckpoint.answer(skip(resumedCheckpoint.open.value[0]), ctx);
    const decisions = await reader.get(Asking, { session: later.operator }, ctx);
    await waitFor(() => decisions.open.value.some((q) => q.about === 'Queue and broker draft PRs'));
    await waitFor(async () => (await revived.track(drafts, ctx)).state === 'waits');
    const pending = await revived.track(drafts, ctx);
    assert.ok(pending.signals.some((s) => s.event === 'task-done' && s.reporter === reviewer.id));
    assert.ok(pending.signals.some((s) => s.event === 'question' && s.reporter === later.operator));
    await waitForNotices(before + 6, next, reader);
    for (const result of await Promise.all([
      revived.delegate(submitDrafts, ctx),
      revived.delegate(submitDrafts, ctx),
    ]))
      assert.equal(result.state, 'accepted');
    await waitForNotices(before + 6, next, reader);
    await delay(5500);
    const draftEvents = (await countDraftNotices()).filter((text) => text.includes('draft-review'));
    const native = draftEvents.filter((text) => text.includes('decision'));
    assert.equal(draftEvents.filter((text) => text.includes('milestone')).length, 2);
    assert.deepEqual(pending.milestones, [finding, { ...finding, milestone: 'review', outcome: 'Review found one outstanding choice.' }]);
    assert.equal(native.length, 2, 'one late notice per distinct native Lead question');
    assert.ok(
      native.every(
        (text) =>
          text.includes('decision') &&
          !/Optional after worker|Queue and broker|Review\?|Continue after review|Yes/.test(text),
      ),
    );
    assert.ok(
      native[0].includes('draft-review') &&
        native[0].includes('decision') &&
        native[0].includes(later.operator),
    );
    assert.doesNotMatch(
      native[0],
      /Queue and broker|Both drafts reviewed|Review\?|Yes|Waiting on draft review/,
    );
    await waitForNotices(before + 6, next, reader);
    assert.equal(decisions.open.value.length, 3);
    const blocking = decisions.open.value.find((q) => q.waits);
    const optional = decisions.open.value.find((q) => !q.waits && q.id !== earlier);
    await decisions.answer(skip(blocking), ctx);
    await waitFor(async () => (await revived.track(drafts, ctx)).answer === 'Owner response received');
    const independent = { grid: later.target, request: 'between-questions' };
    assert.equal(
      (await revived.delegate({ ...independent, task: 'Continue with optional forms open' }, ctx)).state,
      'accepted',
    );
    await waitFor(async () => (await revived.track(independent, ctx)).answer === 'Independent FIFO receipt');
    for (const id of [optional.id, earlier]) {
      await next.host.root(async (c) => {
        const traces = await c.get(Traces, {});
        const trace = await traces.forQuestion({ id }, c);
        assert.ok(trace.active);
        assert.equal(trace.graph.delivered.length, id === earlier ? 1 : 4);
        assert.equal(new Set(trace.graph.delivered.filter(key=>key.startsWith('lead-v1-decision:'))).size,id===earlier?1:2);
        assert.ok(trace.request.endsWith(id === earlier ? ':while-job' : ':draft-review'));
        await decisions.answer(skip(decisions.open.value.find((q) => q.id === id)), ctx);
        await waitFor(async () => !(await traces.forQuestion({ id }, c)).active);
        const queue = await c.get(Queue, { session: later.operator });
        await waitFor(
          async () =>
            (await queue.stands({ requests: [`kurowire:asked:${id}:0`] }, c))[0]?.stand.kind === 'answered',
        );
      }, ctx);
    }
    console.log(
      'PASS distinct blocking and meanwhile decisions, lost acknowledgement restart, FIFO and retirement',
    );
    const nextDraft = { grid: later.target, request: 'paused-question' };
    await revived.delegate({ ...nextDraft, task: 'No stale wake after thaw' }, ctx);
    const laterFeed = withTicks(
      await reader.get(AgentConversation, { session: later.operator, conversation: ROOT_MAIN }, ctx),
      'read',
    );
    const laterTranscript = async () =>
      JSON.stringify(
        (await laterFeed.entries({ order: 'ascending', limit: 100 }, ctx)).items.map((e) => e.model),
      );
    await waitFor(async () => (await laterTranscript()).includes('release-paused'));
    await home.setSettings({ hourly: 1 }, ctx);
    await writeFile(join(temp, 'release-paused'), '');
    await waitFor(() => decisions.open.value.some((q) => q.about === 'Answered while paused'));
    await waitFor(async () => (await revived.track(nextDraft, ctx)).state === 'waits');
    await decisions.answer(skip(decisions.open.value[0]), ctx);
    await waitFor(async () => (await revived.track(nextDraft, ctx)).answer === 'Resolved before thaw');
    await home.setSettings({ hourly: 0 }, ctx);
    await revived.delegate(
      { grid: later.target, request: 'revoked-question', task: 'Question on revoked route' },
      ctx,
    );
    await waitFor(async () => (await laterTranscript()).includes('release-question'));
    assert.equal((await laterTranscript()).match(/Coordinate both drafts/g)?.length, 1);
    assert.equal((await laterTranscript()).match(/Over: Trial job/g)?.length, 1);
    await (await reader.get(Coordination, {}, ctx)).setGrant({ ...laterGrant, remove: true }, ctx);
    await writeFile(join(temp, 'release-question'), '');
    await waitFor(() => decisions.open.value.some((q) => q.about === 'Revoked question'));
    await delay(5500);
    assert.equal((await countDraftNotices()).length, 6);
    await assert.rejects(revived.track(drafts, ctx));
    await (await reader.get(Coordination, {}, ctx)).setGrant(laterGrant, ctx);
    assert.equal((await revived.track(drafts, ctx)).milestones, undefined);
    await (await reader.get(Coordination, {}, ctx)).setGrant({ ...laterGrant, remove: true }, ctx);
    assert.equal((await notices(analyst.id, reader)).length, 1);
    assert.equal((await notices(lead.id, reader)).length, 0);
    console.log(
      'PASS native Lead decision after restart and worker return, duplicate retries and revoked route',
    );
    console.log('managedGrid stage: revocation');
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
    const stale = { ...lookup, request: 'retired' };
    assert.equal((await revived.delegate({ ...stale, task: 'Never runs revoked' }, ctx)).state, 'queued');
    assert.equal(
      (await secondBridge.delegate({ ...stale, task: 'Never runs replaced' }, ctx)).state,
      'queued',
    );
    await (
      await reader.get(Coordination, {}, ctx)
    ).setGrant({ ...grant, agent: analyst.id, delegate: true }, ctx);
    assert.equal((await secondBridge.track(stale, ctx)).state, 'unknown');
    await home.setSettings({ hourly: 1 }, ctx);
    await writeFile(join(temp, 'release2'), '');
    await waitFor(async () => (await revived.track(revoked, ctx)).state === 'answered');
    await (
      await reader.get(Coordination, {}, ctx)
    ).setGrant({ ...grant, agent: coordinator.id, remove: true }, ctx);
    await home.setSettings({ hourly: 0 }, ctx);
    await assert.rejects(revived.track(revoked, ctx));
    await delay(5500);
    assert.equal((await notices(coordinator.id, reader)).length, before + 6);
    const transcript = (await resumedFeed.entries({ order: 'ascending', limit: 100 }, ctx)).items
      .map((e) => JSON.stringify(e.model ?? []))
      .join(' ');
    assert.deepEqual(transcript.match(/FIFO prompt (one|two)/g), ['FIFO prompt one', 'FIFO prompt two']);
    assert.doesNotMatch(transcript, /Never runs/);
    console.log('PASS exact FIFO across sources and restart, no uncertain replay or retired prompts');
    console.log('PASS paused delivery across restart, pending revocation and no duplicates');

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
      assert.equal((await revived.track(mixed, ctx)).milestones, undefined);
      assert.ok(
        (await resumedFeed.entries({ order: 'descending', limit: 20 }, ctx)).items.some((entry) =>
          JSON.stringify(entry.model ?? []).includes('Ambiguous delegation'),
        ),
      );
      console.log('PASS legacy input cannot be adopted, mixed operator answers redacted');
      const manual = await (
        await next.client({ kind: 'worker', session: lead.id }, ctx)
      ).get(GridBridge, {}, ctx);
      assert.equal((await manual.list({}, ctx)).find((row) => row.grid === target).wake, false);
      const poll = { ...lookup, request: 'manual' };
      assert.equal((await manual.delegate({ ...poll, task: 'No wake' }, ctx)).state, 'accepted');
      await waitFor(async () => (await manual.track(poll, ctx)).answer === 'Manual result');
      assert.deepEqual((await manual.track(poll, ctx)).milestones, [finding]);
      assert.ok(
        (await resumedFeed.entries({ order: 'descending', limit: 12 }, ctx)).items.some((e) =>
          JSON.stringify(e.model ?? []).includes('Cross-grid access unavailable'),
        ),
      );
      await delay(5500);
      assert.equal((await notices(lead.id, reader)).length, 0);
      assert.equal((await notices(coordinator.id, reader)).length, before + 6);
      console.log(
        'PASS unmarked v1 grant after restart and replacement without consent: track only, no follow-up or notices',
      );
      // Stop an unrelated turn with the native operator marker. A text
      // heuristic in upstream Kurowire would otherwise allow a new run.
      const { STOPPED } = await import(join(dir, 'board/matters.ts'));
      assert.equal(
        await queue.say(
          {
            request: 'independent',
            author,
            text: 'Start unrelated turn',
            alone: true,
            since: null,
            wakes: false,
          },
          c,
        ),
        'said',
      );
      await waitFor(async () =>
        (await resumedFeed.entries({ order: 'descending', limit: 5 }, ctx)).items.some((e) =>
          JSON.stringify(e.model ?? []).includes('release4'),
        ),
      );
      const stopped = { ...lookup, request: 'stop' };
      assert.equal(
        (await manual.delegate({ ...stopped, task: 'Never runs after stop' }, ctx)).state,
        'queued',
      );
      const stoppedToo = { ...lookup, request: 'also-stop' };
      assert.equal(
        (await secondBridge.delegate({ ...stoppedToo, task: 'Never runs second stop' }, ctx)).state,
        'queued',
      );
      await home.setSettings({ hourly: 1 }, ctx);
      const first = await queue.run({}, c);
      assert.equal(await queue.stop({ first, note: STOPPED }, c), true);
      await waitFor(async () => (await manual.track(stopped, ctx)).state === 'stopped');
      assert.equal((await secondBridge.track(stoppedToo, ctx)).state, 'stopped');
      await home.setSettings({ hourly: 0 }, ctx);
      assert.equal((await manual.delegate({ ...stopped, task: 'Never runs retry' }, ctx)).state, 'stopped');
      assert.equal(await queue.run({}, c), null);
      assert.doesNotMatch(
        JSON.stringify((await resumedFeed.entries({ order: 'descending', limit: 10 }, ctx)).items),
        /Never runs/,
      );
      console.log('PASS operator stop marker cannot restart work');
    }, ctx);

    // Age just the claim, not the native form. Keep delivery capped until
    // the operator's selected main has switched away from the admission.
    const switched = { ...laterGrant, target: first.target, operator: first.operator };
    await control.setGrant(switched, ctx);
    await home.setSettings({ hourly: 1 }, ctx);
    await next.host.root(async (c) => {
      const session = first.operator;
      const access = await c.get(SessionAccess, {
        session,
        callerKey: callerKeyOf({ kind: 'person', person: by.person }),
      });
      const settings = withTicks(
        await reader.get(
          AgentKind.contract,
          { thing: access.answer.value.agentThing, workspace: session },
          ctx,
        ),
        'setMain',
      );
      const agent = coordinator.id;
      const target = first.target;
      const { generation } = await (await c.get(GrantStore, {})).getGrant({ agent, target }, c);
      const request = `manolo:grid:${generation}:switched`;
      const traces = await c.get(Traces, {});
      const queue = await c.get(Queue, { session });
      const { main, cursor } = await queue.context({}, c);
      const probe = { requests: [request], main, strict: true };
      assert.deepEqual(await queue.stands(probe, c), []);
      const created = Date.now() - 120_000;
      const task = 'One prompt on the pinned main';
      await traces.begin(
        {
          request,
          task,
          created,
          agent,
          target,
          operator: session,
          generation,
          origin: ROOT_MAIN,
          destination: main,
          revision: 0,
          active: true,
          graph: { links: [{ session, input: request, parent: '', kind: 'root', id: '' }], delivered: [] },
        },
        c,
      );
      assert.equal(await traces.claim({ request, now: created }, c), task);
      assert.equal(
        await queue.say(
          {
            request,
            text: task,
            main,
            cursor,
            alone: true,
            since: null,
            wakes: false,
            author: { kind: 'plugin', plugin: 'manolo.kurowire', name: 'Cross-grid delegation' },
          },
          c,
        ),
        'said',
      );
      await traces.resolve({ request, phase: 'accepted' }, c);
      const lookup = { grid: target, request: 'switched' };
      await waitFor(async () => (await revived.track(lookup, ctx)).answer === 'Pinned main result');
      const find = () => traces.find({ request }, c);
      assert.ok((await find()).graph.links.some((l) => l.kind === 'question'));
      const select = async (conversation) => {
        await settings.setMain({ conversation }, ctx);
        // Conversation 2 is intentionally absent. context() cannot open it;
        // the pinned worker read itself tells us when the switch took effect.
        await waitFor(async () =>
          (await queue.stands({ requests: [request], main }, c)).length === (conversation === main ? 1 : 0),
        );
      };
      await select('2');
      assert.deepEqual(await queue.stands({ requests: [request], main }, c), []);
      await assert.rejects(queue.stands(probe, c), /Pinned queue unavailable/);
      await home.setSettings({ hourly: 0 }, ctx);
      await delay(5500);
      await assert.rejects(revived.track(lookup, ctx), /Conversation 2 does not exist/);
      assert.equal((await find()).active, true);
      assert.deepEqual((await find()).graph.delivered, []);
      await waitForNotices(before + 6, next, reader);
      await select(main);
      assert.equal((await queue.stands(probe, c))[0]?.stand.kind, 'answered');
      await waitForNotices(before + 7, next, reader);
      await waitFor(async () => (await find()).graph.delivered.length === 1);
      assert.equal((await revived.track(lookup, ctx)).answer, 'Pinned main result');
      await select('2');
      await control.setGrant({ ...switched, remove: true }, ctx);
      await waitFor(async () => !(await find()).active);
      await select(main);
      await delay(5500);
      const noticesForMain = (await notices(agent, reader)).filter((text) => text.includes('switched'));
      assert.equal(noticesForMain.length, 1);
      assert.match(noticesForMain[0], /decision/);
      assert.doesNotMatch(noticesForMain[0], /sentinel|colour|Pinned main result/);
      assert.equal((await find()).active, false);
      console.log(
        'PASS aged accepted Lead question paused on main switch, restored once and retired under revocation',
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
