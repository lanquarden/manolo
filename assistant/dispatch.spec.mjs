import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT, until, withAbortSignal, Workspace, withTicks } from '@earendil-works/pi-roam/v1';
import { AgentConversation, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import {
  owner,
  TEST_MODEL_PROVIDER,
  testModelProvider,
  testServer,
  thingsStore,
} from '@earendil-works/pi-roam/v1/testing';
import { Coordinator } from './plugin/coordinator.ts';
import { Supervision } from './plugin/supervision.ts';
import { TaskReports } from './plugin/reports.ts';
import { Feedback } from './plugin/requests.ts';
import { Dashboard, Orchestration } from './plugin/contract.ts';

// A real owner link and native Coding workspaces/workers. The test model's responses are scripted, no network/credentials.
test(
  'orchestration lists local models, creates private configured sessions, and submits an owner-confirmed task once',
  { timeout: 50000 },
  async (t) => {
    const context = withAbortSignal(AbortSignal.timeout(45_000), BACKGROUND_CONTEXT);
    const before = process.env.TMPDIR;
    const dir = mkdtempSync(join(import.meta.dirname, '.dispatch-'));
    process.env.TMPDIR = dir;
    let server;
    t.after(async () => {
      try {
        await server?.close(BACKGROUND_CONTEXT);
      } finally {
        if (before === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = before;
        rmSync(dir, { recursive: true, force: true });
      }
    });
    server = await testServer({ plugins: ['assistant/plugin', TEST_MODEL_PROVIDER] }, context);
    const person = await owner(server, context);
    const store = await thingsStore(server.host, context);
    const provider = await testModelProvider(
      server,
      { by: person, workspace: store.pi, script: ['Synthetic result'] },
      context,
    );
    const client = await server.client(person, context);
    const board = await client.get(Orchestration, {}, context);
    const dashboard = await client.get(Dashboard, {}, context);
    const { workspace } = await dashboard.createProject({ name: 'Dispatch test' }, context);
    const choices = await board.models({ workspace }, context);
    assert.ok(choices.some((row) => row.provider === provider && row.model === 'faux-1'));
    assert.equal((await board.read(context)).main.state, 'new');
    const { main } = await board.act({ op: 'setup' }, context);
    assert.equal(main.state, 'ready');
    const expectPrivate = async (id, kind, parent) => {
      const { info } = withTicks(await client.get(Workspace, { workspace: id }, context), 'present');
      assert.equal(info.value.private, true);
      assert.equal(info.value.kind, kind);
      if (parent) assert.equal(info.value.parent, parent);
    };
    await expectPrivate(main.workspace, 'pi.coding.project');
    await expectPrivate(main.session, 'pi.sessions.session', main.workspace);
    const expectThing = async (session, kind, name) => {
      const things = await Promise.all(
        (await store.placesIn(session, context)).map((row) => store.thing(row.thing, context)),
      );
      assert.ok(
        things.some((row) => row?.kind === kind && row.name === name),
        `Expected ${kind} named ${name}`,
      );
    };
    await expectThing(main.session, 'manolo.assistant.coordinator', 'Manolo orchestration');
    await expectThing(main.session, 'pi.prompt.instructions', 'Manolo instructions');
    assert.deepEqual((await board.act({ op: 'setup' }, context)).main, main);
    assert.deepEqual(Object.keys(await server.workers(context)), []);
    const coordinator = (await store.placesIn(main.session, context)).find((row) => row.kind === Coordinator.name);
    assert.ok(coordinator);
    const inMain = (fn) =>
      server.host.root(
        async (ctx) => {
          const ref = await ctx.get(Coordinator.contract, { workspace: main.session, thing: coordinator.thing });
          return fn(withTicks(ref, 'coordinate'), ctx);
        },
        context,
        { principal: { kind: 'worker', session: main.session } },
      );
    const reminder = {
      title: 'Call back',
      detail: 'Tomorrow',
      choices: [],
      due: Date.now() + 3600000,
      repeat: 'once',
    };
    const proposed = await inMain((access, ctx) => access.remind(reminder, ctx));
    const plan = await dashboard.read(context);
    assert.equal(plan.items.length, 0);
    assert.equal(plan.drafts[0].id, proposed.id);
    const approved = await dashboard.mutate(
      { ...reminder, op: 'create', draft: proposed.id, sourceSession: '' },
      context,
    );
    assert.equal(approved.drafts.length, 0);
    assert.equal(approved.items[0].title, reminder.title);
    const draft = {
      title: 'Draft a plan',
      brief: 'Prepare options',
      project: '',
      provider: '',
      model: '',
      when: 0,
      repeat: 'once',
    };
    const { id } = await inMain((access, ctx) => access.propose(draft, ctx));
    assert.deepEqual((await board.read(context)).proposals, [{ ...draft, id }]);
    assert.deepEqual((await inMain((access, ctx) => access.status(ctx))).pending, [{ id, title: draft.title }]);
    const schedule = {
      op: 'schedule',
      title: draft.title,
      brief: draft.brief,
      workspace,
      due: 123,
      repeat: 'once',
      proposal: id,
      requestId: 'reviewed',
    };
    const queued = await board.act(schedule, context);
    assert.equal(queued.proposals.length, 0);
    assert.equal(queued.items.length, 1);
    await assert.rejects(board.act({ ...schedule, requestId: 'different' }, context));
    assert.equal((await board.read(context)).items.length, 1);
    const action = {
      op: 'now',
      title: 'Test only',
      brief: 'Describe the synthetic result',
      workspace,
      provider,
      model: 'faux-1',
      requestId: 'approved-example',
      proposal: '',
    };
    await assert.rejects(
      board.act({ ...action, requestId: 'refused-example', model: 'not-offered' }, context),
      /Model unavailable/,
    );
    assert.deepEqual(await store.children(workspace, context), []);
    const result = await board.act(action, context);
    const run = result.runs[0];
    assert.equal(run.status, 'sent');
    const status = await inMain((access, ctx) => access.status(ctx));
    assert.equal(status.runs[0].session, run.session);
    assert.equal(status.runs[0].status, 'sent');
    await expectPrivate(run.session, 'pi.sessions.session', workspace);
    await expectThing(run.session, 'manolo.assistant.feedback', 'Manolo feedback');
    await expectThing(run.session, 'pi.prompt.instructions', 'Task instructions');
    const repeated = await board.act(action, context);
    assert.deepEqual(repeated.runs, [run]);
    const feed = withTicks(
      await client.get(AgentConversation, { session: run.session, conversation: ROOT_MAIN }, context),
      'read',
    );
    const { activity } = withTicks(await client.get(Workspace, { workspace: run.session }, context), 'present');
    await until(activity, ({ summary }) => Number(summary?.answeredAt) > 0, context);
    const page = await feed.entries({ limit: 30 }, context);
    const inputs = page.items.filter((entry) => entry.kind === 'pi.harness.input');
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].data.author.kind, 'person');
    assert.equal(inputs[0].data.author.person, person.person);
    assert.match(JSON.stringify(page.items), /Synthetic result/);

    const supervision = await client.get(Supervision, {}, context);
    const detail = () => supervision.detail({ id: run.id, before: 0 }, context);
    const taskThing = async (kind, tick, fn) => {
      const target = (await store.placesIn(run.session, context)).find((row) => row.kind === kind.name);
      assert.ok(target);
      return server.host.root(
        async (ctx) => {
          const ref = await ctx.get(kind.contract, { workspace: run.session, thing: target.thing });
          return fn(withTicks(ref, tick), ctx);
        },
        context,
        { principal: { kind: 'worker', session: run.session } },
      );
    };
    await dashboard.projects(context);
    const first = await detail();
    assert.equal(first.initial.brief, action.brief);
    assert.equal(first.initial.model, action.model);
    assert.deepEqual(
      first.events.filter((e) => e.kind === 'dispatch').map((e) => e.dispatch),
      ['sent', 'bound', 'claimed'],
    );
    const report = {
      requestId: 'report1',
      kind: 'completed',
      summary: 'Two options found',
      detail: 'Private evidence here',
    };
    const sendReport = () => taskThing(TaskReports, 'reportTask', (access, ctx) => access.report(report, ctx));
    await sendReport();
    await sendReport();
    const reported = await detail();
    assert.equal(reported.task.posture, 'review');
    assert.equal(reported.events.filter((e) => e.kind === 'report').length, 1);
    assert.equal((await inMain((access, ctx) => access.pulse(ctx))).review, 1);
    assert.equal((await supervision.inbox(context)).cards[0].id, run.id);
    const latest = await inMain((access, ctx) => access.status(ctx));
    assert.equal(latest.runs[0].reportSummary, report.summary);
    assert.ok(!JSON.stringify(latest).includes(report.detail));
    const ticket = await taskThing(Feedback, 'askFeedback', (access, ctx) =>
      access.ask({ question: 'Pick one', choices: ['A', 'B'] }, ctx),
    );
    const waiting = await detail();
    assert.equal(waiting.task.posture, 'waiting');
    assert.equal((await supervision.inbox(context)).cards.length, 0);
    assert.equal((await inMain((access, ctx) => access.pulse(ctx))).waiting, 1);
    const close = (revision) =>
      supervision.review({ id: run.id, op: 'close', revision, note: 'Checked' }, context);
    await assert.rejects(close(waiting.task.revision));
    const target = (await store.placesIn(run.session, context)).find((row) => row.kind === Feedback.name);
    const feedback = withTicks(
      await client.get(Feedback.contract, { workspace: run.session, thing: target.thing }, context),
      'respondFeedback',
    );
    await feedback.respond({ id: ticket.id, index: 0 }, context);
    const ready = await detail();
    assert.equal(ready.task.feedback, 'clear');
    await assert.rejects(close(reported.task.revision));
    const closed = await close(ready.task.revision);
    assert.equal(closed.task.posture, 'closed');
    assert.equal((await inMain((access, ctx) => access.status(ctx))).runs.length, 0);
    assert.equal((await supervision.inbox(context)).counts.review, 0);
    const reopened = await supervision.review(
      { id: run.id, op: 'reopen', revision: closed.task.revision, note: 'Follow up' },
      context,
    );
    assert.equal(reopened.task.review, 'open');
    assert.equal(
      (await feed.entries({ limit: 30 }, context)).items.filter((e) => e.kind === 'pi.harness.input').length,
      1,
    );
    const guidance = {
      op: 'steer',
      id: run.id,
      revision: reopened.task.revision,
      text: 'Compare only the direct routes',
      requestId: 'guidance-1',
    };
    await assert.rejects(board.act({ ...guidance, revision: closed.task.revision }, context));
    await board.act(guidance, context);
    await board.act(guidance, context);
    assert.equal(
      (await feed.entries({ limit: 50 }, context)).items.filter(
        (e) => e.kind === 'pi.harness.input' && JSON.stringify(e).includes(guidance.text),
      ).length,
      1,
    );
  },
);
