import assert from 'node:assert/strict';
import { AgentConversation, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import { until } from '@earendil-works/pi-roam/v1';
import { test } from 'node:test';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx, withTicks, Workspace } from '@earendil-works/pi-roam/v1';
import {
  owner,
  testServer,
  TEST_MODEL_PROVIDER,
  testModelProvider,
  thingsStore,
} from '@earendil-works/pi-roam/v1/testing';
import { Dashboard, Orchestration } from './plugin/contract.ts';
import { Queue } from './plugin/queue.ts';
import { Ledger } from './plugin/ledger.ts';
import { Feedback } from './plugin/requests.ts';
import { Board } from './plugin/board.ts';
import { submitWhatsAppMain } from './plugin/whatsapp-main.ts';

test(
  'closed legacy task moves once without changing identity; open and conversation sessions stay',
  { timeout: 30000 },
  async (t) => {
    const server = await testServer({ plugins: ['assistant/plugin', TEST_MODEL_PROVIDER] }, ctx);
    t.after(() => server.close(ctx));
    const identity = await owner(server, ctx),
      client = await server.client(identity, ctx),
      person = identity.person;

    const store = await thingsStore(server.host, ctx);
    const provider = await testModelProvider(
      server,
      { by: identity, workspace: store.pi, script: Array(8).fill('Synthetic main answer') },
      ctx,
    );
    const board = await client.get(Orchestration, {}, ctx),
      dash = await client.get(Dashboard, {}, ctx);
    const existing = await dash.createProject({ name: 'general' }, ctx);
    const { main, general } = await board.act({ op: 'setup' }, ctx);
    assert.notEqual(general, existing.workspace);
    const path = join(server.dataDir, 'manolo-tasks.sqlite');
    const q = new Queue(path),
      l = new Ledger(path),
      b = new Board(path);
    t.after(() => {
      q.close();
      l.close();
      b.close();
    });
    assert.equal(b.read(person).session, main.session);
    const parent = withTicks(await client.get(Workspace, { workspace: main.workspace }, ctx), 'make');
    const warm = async (workspace) => {
      const feed = withTicks(
        await client.get(AgentConversation, { session: workspace, conversation: ROOT_MAIN }, ctx),
        'send',
      );
      await feed.submit({ parts: ['Synthetic test'], whenBusy: 'followUp', requestId: 'synthetic' }, ctx);
      await until(
        withTicks(await client.get(Workspace, { workspace }, ctx), 'present').activity,
        ({ summary }) => summary?.answeredAt > 0 && summary.run === 'idle' && !summary.busy,
        ctx,
      );
    };
    await warm(main.session);
    const create = async (name) => {
      const { workspace } = await parent.makeWorkspace(
        {
          kind: 'pi.sessions.session',
          name,
          input: { shared: false, model: { provider, model: 'faux-1', thinking: 'off' } },
        },
        ctx,
      );
      const ref = withTicks(await client.get(Workspace, { workspace }, ctx), 'make', 'present');
      await ref.makeThing({ kind: Feedback.name, name: 'Feedback', input: {} }, ctx);
      await warm(workspace);
      const { run } = q.claim(person, {
        op: 'now',
        title: name,
        workspace: main.workspace,
        brief: 'test',
        requestId: name,
      });
      q.bind(person, run.id, workspace);
      q.mark(person, run.id, 'sent');
      l.report(person, workspace, { id: 'done', kind: 'completed', summary: 'Finished', detail: 'Synthetic' });
      return { ref, workspace };
    };
    const closed = await create('closed'),
      open = await create('open');
    const finish = ({ workspace }) => {
      const task = l.find(person, workspace);
      l.review(person, task.id, { op: 'close', revision: task.revision, note: '' });
    };
    const history = async (workspace) => {
      const feed = withTicks(
        await client.get(AgentConversation, { session: workspace, conversation: ROOT_MAIN }, ctx),
        'read',
      );
      return (await feed.entries({ limit: 40 }, ctx)).items.filter((e) => e.kind === 'pi.harness.input');
    };
    const before = await history(closed.workspace);
    assert.equal(before.length, 1);
    assert.equal(l.move(person, open.workspace, main.workspace, general, 'reserve'), false);
    finish(closed);
    assert.equal(l.move(person, closed.workspace, main.workspace, general, 'finish'), false);
    assert.equal(l.move('other', closed.workspace, main.workspace, general, 'reserve'), false);
    await dash.projects(ctx);
    await board.read(ctx);
    assert.equal(open.ref.info.value.parent, main.workspace);
    assert.equal(closed.ref.info.value.parent, general);
    assert.equal(l.find(person, closed.workspace).workspace, general);
    assert.equal(q.read(person).runs.find((x) => x.session === closed.workspace).workspace, general);
    assert.deepEqual(await history(closed.workspace), before);
    finish(open);
    // Crash after the native commit but before the task projection is updated.
    assert.equal(l.move(person, open.workspace, main.workspace, general, 'reserve'), true);
    await withTicks(await client.get(Workspace, { workspace: main.workspace }, ctx), 'move').moveWorkspace(
      { workspace: open.workspace, to: general },
      ctx,
    );
    assert.equal(l.find(person, open.workspace).workspace, main.workspace);
    await board.read(ctx);
    assert.equal(open.ref.info.value.parent, general);
    assert.equal(l.find(person, open.workspace).workspace, general);
    assert.deepEqual((await board.read(ctx)).main, main);
    const result = await server.host.root(
      (root) =>
        submitWhatsAppMain(root, b, {
          owner: person,
          requestId: 'a'.repeat(64),
          text: 'synthetic WhatsApp turn',
          current: () => true,
        }),
      ctx,
    );
    assert.equal(result, 'Synthetic main answer');
    const turns = await history(main.session);
    assert.deepEqual(
      turns.map((t) => t.data.author.kind),
      ['person', 'plugin'],
    );
    assert.match(turns.at(-1).data.author.name, /^WhatsApp /);
  },
);
