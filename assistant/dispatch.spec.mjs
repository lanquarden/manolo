import { useLocalPlanner } from './local-planner-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT, until, withAbortSignal, Workspace, withTicks } from '@earendil-works/pi-roam/v1';
import { InstructionsKind } from '@earendil-works/pi-roam/v1/prompt';
import { AgentKind, AgentConversation, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import {
  callAnswer,
  owner,
  person as makePerson,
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
    await useLocalPlanner(board, context);
    const dashboard = await client.get(Dashboard, {}, context);
    const { workspace } = await dashboard.createProject({ name: 'Dispatch test' }, context);
    const choices = await board.models({ workspace }, context);
    assert.ok(choices.some((row) => row.provider === provider && row.model === 'faux-1'));
    assert.equal((await board.read(context)).main.state, 'new');
    const { main, general } = await board.act({ op: 'setup' }, context);
    assert.equal(main.state, 'ready');
    const expectPrivate = async (id, kind, parent) => {
      const { info } = withTicks(await client.get(Workspace, { workspace: id }, context), 'present');
      assert.equal(info.value.private, true);
      assert.equal(info.value.kind, kind);
      if (parent) assert.equal(info.value.parent, parent);
    };
    assert.notEqual(general, main.workspace);
    await expectPrivate(general, 'pi.coding.project');
    assert.equal((await board.read(context)).general, general);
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
    // A visible, non-private project can inherit the same provider as General.
    const root = withTicks(await client.get(Workspace, { workspace: store.pi }, context), 'make');
    const shared = await root.makeWorkspace({ kind: 'pi.coding.project', name: 'manolo', input: { folder: dir, private: false } }, context);
    const directory = await dashboard.projects(context);
    assert.equal(directory.find(p => p.name === 'manolo').workspace, shared.workspace);
    assert.equal(directory.find(p => p.name === 'manolo').task, 'shared');
    assert.equal(directory.find(p => p.name === 'Manolo').task, 'ready');
    assert.equal(directory.find(p => p.name === 'general').task, 'ready');
    const hinted = await inMain((access, ctx) => access.propose({ ...draft, proposalId: 'hinted', project: 'manolo' }, ctx));
    const attempt = { op: 'prepare', title: draft.title, brief: draft.brief, original: draft.brief,
      provider, model: 'faux-1', requestId: 'hint-test', proposal: hinted.id, workspace: shared.workspace };
    assert.ok((await board.models(shared, context)).some(m => m.provider === provider));
    const [sharedPlan] = (await board.act(attempt, context)).plans;
    assert.equal(sharedPlan.shared, true);
    const keyShared = { id: sharedPlan.id, revision: sharedPlan.revision, digest: sharedPlan.digest };
    const approveShared = { op: 'approve', ...keyShared, requestId: 'shared-once' };
    await assert.rejects(board.act(approveShared, context), /Confirm the shared project/);
    await store.setPrivate({ ...shared, private: true }, context);
    await assert.rejects(board.act({ ...approveShared, acceptShared: true }, context), /sharing changed/);
    await store.setPrivate({ ...shared, private: false }, context);
    assert.deepEqual(await store.children(shared.workspace, context), []);
    await board.act({ op: 'abandon', ...keyShared }, context);
    assert.equal((await board.read(context)).proposals[0].id, hinted.id);
    await assert.rejects(board.models({ workspace: main.workspace }, context), /reserved for conversations/);
    await assert.rejects(board.act({ ...attempt, workspace: main.workspace }, context), /reserved for conversations/);
    const recovery = await board.act({ ...attempt, requestId: 'private-recovery', workspace: general }, context);
    assert.deepEqual(recovery.runs, []);
    const [review] = recovery.plans;
    assert.equal(review.proposal, hinted.id);
    await board.act({ op: 'abandon', id: review.id, revision: review.revision, digest: review.digest }, context);
    await board.act({ op: 'decline', id: hinted.id }, context);
    const mainBox = (await store.placesIn(main.session, context)).find((r) => r.kind === Feedback.name);
    const binding = { workspace: main.session, thing: mainBox.thing };
    const askMain = (input) => server.host.root(async (ctx) => {
      const ref = await ctx.get(Feedback.contract, binding);
      return withTicks(ref, 'askFeedback').ask(input, ctx);
    }, context, { principal: { kind: 'worker', session: main.session } });
    const answers = withTicks(await client.get(Feedback.contract, binding, context), 'respondFeedback');
    const question = { question: 'Which model?', choices: ['Astra', 'Undecided'] };
    // Reproduce the old unlinked path with the same label, without starting a model.
    const legacy = await askMain(question);
    await answers.respond({ ...legacy, index: 0 }, context);
    assert.equal((await answers.receipt(context)).choice, 'Astra');
    assert.deepEqual((await board.read(context)).proposals, []);
    const selected = { ...draft, model: 'synthetic-astra', provider };
    const single = await askMain({ ...question, handoff: { requestId: 'one', batches: [[selected], []] } });
    await answers.respond({ ...single, index: 0 }, context);
    // No receipt read, chat turn or coordinator call needed for the proposal to exist.
    const one = await board.read(context);
    assert.equal(one.proposals.length, 1);
    assert.deepEqual(one.proposals[0], { ...selected, id: one.proposals[0].id });
    assert.deepEqual(one.runs, []);
    await board.act({ op: 'decline', id: one.proposals[0].id }, context);
    const linked = { ...question, handoff: { requestId: 'trip', batches: [[selected, { ...selected, title: 'Compare' }], []] } };
    const undecided = await askMain(linked);
    await answers.respond({ ...undecided, index: -1, custom: 'Another model' }, context);
    assert.match((await answers.receipt(context)).result, /Clarify/);
    assert.deepEqual((await board.read(context)).proposals, []);
    const concurrent = await Promise.allSettled([askMain(linked), askMain(linked)]);
    assert.equal(concurrent.filter((r) => r.status === 'fulfilled').length, 1);
    const card = concurrent.find((r) => r.status === 'fulfilled').value;
    await assert.rejects(answers.respond({ ...legacy, index: 0 }, context));
    const reply = () => answers.respond({ ...card, index: 0 }, context);
    const attempts = await Promise.allSettled([reply(), reply()]);
    assert.equal(attempts.filter((a) => a.status === 'fulfilled').length, 1);
    assert.match((await answers.receipt(context)).result, /Prepared 2/);
    const reviewed = await board.read(context);
    assert.deepEqual(reviewed.proposals.map(({ id, ...task }) => task), linked.handoff.batches[0]);
    assert.deepEqual(reviewed.runs, []);
    assert.deepEqual(reviewed.items, []);
    for (const { id } of reviewed.proposals) await board.act({ op: 'decline', id }, context);
    await answers.receipt(context);
    assert.deepEqual((await board.read(context)).proposals, []);
    const again = await askMain(linked);
    await answers.respond({ ...again, index: 0 }, context);
    assert.match((await answers.receipt(context)).result, /already resolved/);
    assert.deepEqual((await board.read(context)).proposals, []);
    // Insufficient capacity cannot leave a partial batch. Receipt recovery uses the stored answer.
    const propose = (proposalId) => inMain((access, ctx) => access.propose({ ...draft, proposalId }, ctx));
    const filler = await propose('filler');
    const many = Array.from({ length: 12 }, (_, i) => ({ ...selected, title: `Task ${i}` }));
    const full = await askMain({ ...question, handoff: { requestId: 'batch', batches: [many, []] } });
    await answers.respond({ ...full, index: -1, custom: 'Astra' }, context);
    assert.match((await answers.receipt(context)).result, /capacity/);
    assert.equal((await board.read(context)).proposals.length, 1);
    await assert.rejects(askMain(question));
    await board.act({ op: 'decline', id: filler.id }, context);
    assert.deepEqual(await propose('filler'), filler);
    assert.match((await answers.receipt(context)).result, /Prepared 12/);
    for (const { id } of (await board.read(context)).proposals) await board.act({ op: 'decline', id }, context);
    const { id } = await propose('direct');
    assert.deepEqual(await propose('direct'), { id });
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
    assert.deepEqual(await propose('direct'), { id });
    assert.deepEqual((await board.read(context)).proposals, []);
    assert.equal(queued.items.length, 1);
    await assert.rejects(board.act({ ...schedule, requestId: 'different' }, context));
    assert.equal((await board.read(context)).items.length, 1);
    const handoff = await propose('handoff');
    const report = {
      requestId: 'report1', kind: 'completed', summary: 'Two options found', detail: 'Private evidence here',
    };
    const taskProvider = await testModelProvider(server, {
      by: person, workspace, name: 'Report fixture',
      script: [callAnswer('codemode', {
        code: `return await tools.manolo__assistant__task_reports__report(${JSON.stringify(report)})`,
      }), 'Synthetic result', 'Unrelated later reply'],
    }, context);
    const action = {
      op: 'prepare', original: draft.brief, context:'Owner supplied context',
      title: 'UI investigation',
      brief: 'Describe the synthetic result',
      workspace,
      provider: taskProvider,
      model: 'faux-1',
      requestId: 'approved-example',
      proposal: handoff.id,
    };
    await assert.rejects(
      board.act({ ...action, requestId: 'refused-example', model: 'not-offered' }, context),
      /Model unavailable/,
    );
    assert.deepEqual(await store.children(workspace, context), []);
    assert.equal((await board.read(context)).proposals[0].id, handoff.id);
    const prepared = await board.act(action, context);
    assert.deepEqual(prepared.runs, []);
    assert.deepEqual(await store.children(workspace, context), []);
    const [{id:planId, revision, digest}] = prepared.plans;
    await store.setPrivate({ workspace, private: false }, context);
    await assert.rejects(board.act({ op: 'approve', id: planId, revision, digest, requestId: 'drift', acceptShared: true }, context), /sharing changed/);
    assert.deepEqual(await store.children(workspace, context), []);
    await store.setPrivate({ workspace, private: true }, context);
    const approval = {op:'approve', id:planId, revision, digest, requestId:'build-once'};
    await assert.rejects(board.act({...approval,digest:'wrong'},context));
    const result = await board.act(approval, context);
    assert.equal(result.runs[0].id,planId);
    assert.deepEqual(result.proposals, []);
    const run = result.runs[0];
    assert.equal(run.status, 'sent');
    const status = await inMain((access, ctx) => access.status(ctx));
    assert.equal(status.runs[0].session, run.session);
    assert.equal(status.runs[0].status, 'sent');
    await expectPrivate(run.session, 'pi.sessions.session', workspace);
    await expectThing(run.session, 'manolo.assistant.feedback', 'Manolo feedback');
    await expectThing(run.session, 'pi.prompt.instructions', 'Task instructions');
    const repeated = await board.act(approval, context);
    assert.deepEqual(repeated.runs, [run]);
    await assert.rejects(board.act({ ...approval, requestId: 'another-tab' }, context));
    assert.deepEqual((await board.read(context)).runs, [run]);
    assert.deepEqual(await propose('handoff'), handoff);
    const parallel = await board.act({ ...action, requestId: 'overlap', proposal: '' }, context);
    assert.deepEqual(parallel.proposals, []);
    assert.equal(parallel.overlaps[0].run, run.id);
    assert.equal(parallel.overlaps[0].match, 'folder');
    assert.equal(parallel.overlaps[0].status, 'sent');
    assert.deepEqual(parallel.runs, [run]);
    const [next] = parallel.plans;
    await board.act({ op: 'abandon', id: next.id, revision: next.revision, digest: next.digest }, context);
    const feed = withTicks(
      await client.get(AgentConversation, { session: run.session, conversation: ROOT_MAIN }, context),
      'read',
    );
    const { activity } = withTicks(await client.get(Workspace, { workspace: run.session }, context), 'present');
    await until(activity, ({ summary }) => Number(summary?.answeredAt) > 0, context);
    const page = await feed.entries({ limit: 30 }, context);
    const inputs = page.items.filter((entry) => entry.kind === 'pi.harness.input');
    assert.equal(inputs.length, 1);
    assert.match(JSON.stringify(inputs[0]),/Owner supplied context/);
    assert.match(JSON.stringify(inputs[0]),/Approved plan v1/);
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
    const instructions = await taskThing(InstructionsKind, 'read', access => access.text.value);
    assert.match(instructions, /self-contained Today card/);
    assert.match(instructions, /progress: .*what changed and what remains/);
    assert.match(instructions, /blocked: .*what it prevents/);
    assert.match(instructions, /completed: .*decisive reason or trade-off/);
    assert.match(instructions, /Preferences do not grant permission/);
    assert.match(instructions, /review, not closure or permission/);
    await dashboard.projects(context);
    const first = await detail();
    assert.equal(first.initial.brief, action.brief);
    assert.equal(first.initial.approval.original,draft.brief);
    assert.equal(first.initial.approval.context,action.context);
    assert.equal(first.initial.model, action.model);
    assert.deepEqual(
      first.events.filter((e) => e.kind === 'dispatch').map((e) => e.dispatch),
      ['sent', 'bound', 'claimed'],
    );
    assert.ok(!JSON.stringify(first).includes("Synthetic result"));
    const key = { id: run.id, report: report.requestId, revision: first.task.revision };
    assert.equal(await supervision.response(key, context), 'Synthetic result');
    assert.equal(await supervision.response({ ...key, report: 'other' }, context), null);
    assert.equal(await supervision.response({ ...key, revision: key.revision - 1 }, context), null);
    await store.setPrivate({ workspace: run.session, private: false }, context);
    assert.equal(await supervision.response(key, context), null);
    await store.setPrivate({ workspace: run.session, private: true }, context);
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
    await assert.rejects(taskThing(Feedback, 'askFeedback', (access, ctx) => access.ask(linked, ctx)));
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
    await assert.rejects(board.act({
      op: 'steer', id: run.id, revision: closed.task.revision, text: 'Not while closed', requestId: 'closed',
    }, context), /Task changed/);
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
    const sender = withTicks(
      await client.get(AgentConversation, { session: run.session, conversation: ROOT_MAIN }, context), 'send',
    );
    const priorAnswer = page.items.find(e => e.model?.[0]?.stopReason === "stop").model[0].timestamp;
    await sender.submit({ parts: ['Different question'], whenBusy: 'followUp', requestId: 'later' }, context);
    await until(activity, ({ summary }) => summary?.answeredAt > priorAnswer, context);
    assert.match(JSON.stringify((await feed.entries({ limit: 30 }, context)).items), /Unrelated later reply/);
    assert.equal(await supervision.response({ ...key, revision: (await detail()).task.revision }, context), 'Synthetic result');
    // Initialize the scripted main conversation. No further chat turn needed after setup.
    const agent = (await store.placesIn(main.session, context)).find((r) => r.kind === AgentKind.name);
    const config = withTicks(
      await client.get(AgentKind.contract, { workspace: main.session, thing: agent.thing }, context),
      'configure',
    );
    await config.setModel(
      { conversation: ROOT_MAIN, model: { provider, model: 'faux-1', thinking: 'off' } },
      context,
    );
    const mainFeed = withTicks(
      await client.get(AgentConversation, { session: main.session, conversation: ROOT_MAIN }, context),
      'send',
    );
    await mainFeed.submit({ parts: ['Initial setup'], whenBusy: 'followUp', requestId: 'setup' }, context);
    const mainActivity = withTicks(
      await client.get(Workspace, { workspace: main.session }, context),
      'present',
    ).activity;
    await until(mainActivity, ({ summary }) => summary?.run === 'idle' && summary.answeredAt > 0, context);
    await supervision.wake(
      { id: run.id, op: 'enableSuggestions', revision: reopened.task.revision },
      context,
    );
    const ops = await dashboard.createProject({ name: 'home-ops' }, context);
    const suggestion = {
      goal: 'Check home routes',
      project: 'home-ops',
      relationship: 'blocking',
      rationale: 'UI needs a private route check',
    };
    const suggest = (project) =>
      taskThing(TaskReports, 'reportTask', (access, ctx) =>
        access.report(
          {
            requestId: 'ops',
            kind: 'blocked',
            summary: 'Do not execute the suggested task',
            detail: '',
            suggestion: { ...suggestion, project },
          },
          ctx,
        ),
      );
    await assert.rejects(suggest('unknown-project'));
    await assert.rejects(suggest(run.session));
    await store.setPrivate({ workspace: ops.workspace, private: false }, context);
    // Shared suggestion is still only a pending handoff.
    await suggest('home-ops');
    await suggest('home-ops');
    const replaced = await detail();
    assert.equal(await supervision.response({ ...key, revision: replaced.task.revision }, context), null);
    assert.equal(await supervision.response({ ...key, report: 'ops', revision: replaced.task.revision }, context), null);
    for (let n = 0; n < 30 && (await detail()).wake.state !== 'submitted'; n++)
      await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal((await detail()).wake.state, 'submitted');
    const coordinatorFeed = withTicks(
      await client.get(AgentConversation, { session: main.session, conversation: ROOT_MAIN }, context),
      'read',
    );
    const notices = (await coordinatorFeed.entries({ limit: 40 }, context)).items.filter(
      (e) => e.kind === 'pi.harness.input' && e.data.author.kind === 'plugin',
    );
    assert.equal(notices.length, 1);
    assert.equal(notices[0].data.author.kind, 'plugin');
    assert.match(JSON.stringify(notices), /follow-up suggestion awaits review/);
    assert.ok(!JSON.stringify(notices).includes(suggestion.rationale));
    const pending = await board.read(context);
    assert.equal(pending.runs.length, 1);
    assert.equal(pending.proposals.length, 1);
    assert.equal(pending.proposals[0].project, ops.workspace);
    const inbox = await inMain((access, ctx) => access.status(ctx));
    assert.deepEqual(inbox.links, pending.links);
    assert.equal(inbox.links[0].source, run.id);
    assert.equal(inbox.links[0].suggestion.rationale, suggestion.rationale);
    await board.act({ op: 'decline', id: pending.proposals[0].id }, context);
    await suggest('home-ops');
    assert.equal((await board.read(context)).proposals.length, 0);
    // A linked follow-up can inherit the coordinator workspace ID; retarget the same card instead of recreating it.
    await taskThing(TaskReports, 'reportTask', (access, ctx) =>
      access.report(
        {
          requestId: 'linked-main',
          kind: 'blocked',
          summary: 'Linked follow-up for the reserved workspace',
          detail: '',
          suggestion: {
            goal: 'Linked follow-up on reserved workspace',
            project: main.workspace,
            relationship: 'optional',
            rationale: 'Repoint the same linked card to a private task project',
          },
        },
        ctx,
      ),
    );
    const linkedPending = await board.read(context);
    const linkedCard = linkedPending.proposals.find((p) => p.title === 'Linked follow-up on reserved workspace');
    assert.ok(linkedCard);
    assert.equal(linkedCard.project, main.workspace);
    assert.ok(linkedPending.links.some((l) => l.proposal === linkedCard.id));
    await assert.rejects(board.models({ workspace: main.workspace }, context), /reserved for conversations/);
    const linkedRuns = (await board.read(context)).runs.length;
    const linkedPlan = await board.act(
      {
        op: 'prepare',
        title: linkedCard.title,
        brief: linkedCard.brief,
        original: linkedCard.brief,
        workspace: shared.workspace,
        provider,
        model: 'faux-1',
        requestId: 'linked-retarget',
        proposal: linkedCard.id,
      },
      context,
    );
    const linkedReview = linkedPlan.plans.find((p) => p.proposal === linkedCard.id);
    assert.ok(linkedReview.shared);
    assert.equal(linkedReview.workspace, shared.workspace);
    assert.equal(linkedPlan.runs.length, linkedRuns);
    assert.ok(!linkedPlan.runs.some((r) => r.id === linkedReview.id));
    assert.ok(linkedPlan.links.some((l) => l.proposal === linkedCard.id));
    await board.act({ op: 'abandon', id: linkedReview.id, revision: linkedReview.revision, digest: linkedReview.digest }, context);
    await board.act({ op: 'decline', id: linkedCard.id }, context);
    const draftGuide = await inMain((access, ctx) =>
      access.guide({ run: run.id, text: 'Consider direct routes' }, ctx),
    );
    assert.equal((await board.read(context)).guidance[0].id, draftGuide.id);
    assert.equal(
      (await feed.entries({ limit: 50 }, context)).items.filter((e) => e.kind === 'pi.harness.input').length,
      2, // Initial brief and unrelated follow-up; drafting guidance sent nothing.
    );
    const guidance = {
      draft: draftGuide.id,
      op: 'steer',
      id: run.id,
      revision: (await detail()).task.revision,
      text: 'Compare only the direct routes',
      requestId: 'guidance-1',
    };
    await assert.rejects(board.act({ ...guidance, revision: closed.task.revision }, context));
    await board.act(guidance, context);
    await assert.rejects(board.act(guidance, context));
    assert.equal(
      (await feed.entries({ limit: 50 }, context)).items.filter(
        (e) => e.kind === 'pi.harness.input' && JSON.stringify(e).includes(guidance.text),
      ).length,
      1,
    );
    // Real owner approval, private child of a shared project; no role or sharing changes.
    const sharedAction = { ...attempt, proposal: '', requestId: 'shared-plan' };
    const [targetPlan] = (await board.act(sharedAction, context)).plans;
    const allow = { op: 'approve', id: targetPlan.id, revision: targetPlan.revision, digest: targetPlan.digest,
      requestId: 'shared-build', acceptShared: true };
    const sent = (await board.act(allow, context)).runs.find(r => r.id === targetPlan.id);
    assert.equal(sent.status, 'sent');
    await expectPrivate(sent.session, 'pi.sessions.session', shared.workspace);
    await board.act(allow, context);
    assert.equal((await store.children(shared.workspace, context)).length, 1);
    assert.equal(withTicks(await client.get(Workspace, shared, context), 'present').info.value.private, false);
    for (const role of ['viewer', 'editor', 'admin']) {
      const other = await makePerson(server, { name: role, role, in: [shared.workspace] }, context);
      const peer = await server.client(other, context);
      try {
        const read = async () => {
          const ref = await peer.get(AgentConversation, { session: sent.session, conversation: ROOT_MAIN }, context);
          return withTicks(ref, 'read')?.entries({ limit: 1 }, context);
        };
        if (role === 'admin') assert.ok(await read());
        else assert.equal(await read().catch(e => { if (e.code !== 'forbidden') throw e; }), undefined);
      } finally { await peer.close(context); }
    }

    // Lose the sent receipt after native submit succeeded. A failed dispatch is not proof of non-delivery.
    const [uncertain] = (await board.act({ ...sharedAction, workspace: general, requestId: 'receipt-plan' }, context)).plans;
    const retry = {
      op: 'approve', id: uncertain.id, revision: uncertain.revision, digest: uncertain.digest, requestId: 'receipt-build',
    };
    const db = new DatabaseSync(join(server.dataDir, 'manolo-tasks.sqlite'));
    const approve = async () => (await board.act(retry, context)).runs.find(r => r.id === uncertain.id);
    try {
      db.exec(`CREATE TRIGGER fail_sent BEFORE UPDATE OF body ON queue_receipts
        WHEN NEW.requestId = 'receipt-build' AND json_extract(NEW.body, '$.status') = 'sent'
        BEGIN SELECT RAISE(ABORT, 'Injected receipt write failure'); END`);
      const raced = await Promise.all([approve(), approve()]);
      assert.ok(raced.some(r => r.status === 'failed'));
      assert.ok(raced.every(r => ['claimed', 'bound', 'failed'].includes(r.status)));
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_sent');
      db.close();
    }
    const failed = (await board.read(context)).runs.find(r => r.id === uncertain.id);
    assert.equal(failed.status, 'failed');
    assert.ok(failed.session);
    assert.deepEqual(await approve(), failed);
    await assert.rejects(board.act({ ...retry, requestId: 'receipt-other-tab' }, context));
    assert.equal((await store.children(general, context)).length, 1);
    const delivered = withTicks(
      await client.get(AgentConversation, { session: failed.session, conversation: ROOT_MAIN }, context), 'read',
    );
    const prompts = (await delivered.entries({ limit: 30 }, context)).items.filter(e => e.kind === 'pi.harness.input');
    assert.equal(prompts.length, 1);
    assert.ok(JSON.stringify(prompts[0]).includes(uncertain.brief));
    const history = await supervision.detail({ id: failed.id, before: 0 }, context);
    assert.deepEqual(history.events.filter(e => e.kind === 'dispatch').map(e => e.dispatch), ['failed', 'bound', 'claimed']);
  },
);

test('model discovery times out on an incomplete catalog and releases its watch', async t => {
  const { models } = await import('./plugin/dispatch.ts');
  const clock = new AbortController();
  let stopped = 0;
  let started = false;
  const deadline = t.mock.method(AbortSignal, 'timeout', () => clock.signal);
  const complete = {
    watch: async ({ abortSignal }) => ({
      value: false,
      closed: new Promise(resolve => abortSignal.addEventListener('abort', () => resolve({ kind: 'closed' }))),
      start() {
        started = true;
        clock.abort(new DOMException('Catalog stalled', 'TimeoutError'));
      },
      async stop() { stopped++; },
    }),
  };
  const caller = Object.assign(Object.create(BACKGROUND_CONTEXT), {
    principal: { kind: 'person', signIn: 'fixture' }, get: async () => ({ complete }),
  });
  await assert.rejects(models(caller, 'fixture', assert.fail), { name: 'TimeoutError' });
  assert.deepEqual(deadline.mock.calls.map(c => c.arguments), [[8000]]);
  assert.equal(started, true);
  assert.equal(stopped, 1);
});
