import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SignIns } from '@earendil-works/pi-roam/v1/server/sign-in';
import { Request, Workspace, withTicks, SIGN_IN_STORAGE } from '@earendil-works/pi-roam/v1';
import { AgentConversation, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import { callAnswer, person, testModelProvider, thingsStore } from '@earendil-works/pi-roam/v1/testing';

async function waitFor(test) {
  for (let i = 0; i < 200; i++) {
    if (await test()) return;
    await delay(100);
  }
  assert.fail('Timed out waiting for native decision state');
}

export async function checkDecisions({
  dir,
  server,
  client,
  by,
  page,
  ctx,
  grid,
  thing,
  workspace,
  root,
  temp,
  shared,
}) {
  const { Asking } = await import(join(dir, 'questions/asking-contract.ts'));
  const { DecisionAccess } = await import(join(dir, 'decision.ts'));
  const { GridKind } = await import(join(dir, 'contract.ts'));
  const feed = (reader, session) => reader.get(AgentConversation, { session, conversation: ROOT_MAIN }, ctx);
  async function ask(project, board, name, question) {
    const provider = await testModelProvider(
      server,
      {
        workspace: project,
        by,
        name,
        script: [
          callAnswer('ask_person', { about: 'Release timing', questions: [{ question }, { question: 'When?' }] }),
          'Waiting for input',
          'First reply received',
          'Second reply received',
        ],
      },
      ctx,
    );
    const { id: session } = await board.addAgent(
      { name, model: { provider, model: 'faux-1', thinking: 'off' } },
      ctx,
    );
    const hold = await client.get(Asking, { session }, ctx);
    await withTicks(await feed(client, session), 'send').submit(
      { parts: ['Ask for timing'], whenBusy: 'followUp', requestId: 'ask-once' },
      ctx,
    );
    await waitFor(() => hold.open.value.length === 1);
    const { id, grid, left } = hold.open.value[0];
    const args = { id, project, expected: { id, session, grid, left } };
    return { session, id, hold, args, card: (p) => p.locator(`[data-decision="${id}"]`) };
  }
  const { workspace: second } = await root.makeWorkspace(
    { kind: 'pi.coding.project', name: 'Private beta', input: { folder: temp, private: true } },
    ctx,
  );
  async function team(workspace) {
    const place = withTicks(await client.get(Workspace, { workspace }, ctx), 'make');
    const { thing } = await place.makeThing({ kind: GridKind.name, name: 'Beta grid', input: {} }, ctx);
    return withTicks(await client.get(GridKind.contract, { workspace, thing }, ctx), 'edit');
  }
  const a = await ask(workspace, grid, 'Alice', 'Alpha details?');
  const b = await ask(second, await team(second), 'Bob', 'Beta details?');
  const hidden = await ask(shared.workspace, await team(shared.workspace), 'Shared', 'Shared only?');
  const tab = await page.context().newPage();
  await tab.goto(page.url());
  for (const p of [page, tab]) {
    await a.card(p).getByText('Alpha details?').waitFor();
    await b.card(p).getByText('Beta details?').waitFor();
    assert.equal(await p.locator('[data-kurowire-questions]').count(), 2);
    assert.equal(await hidden.card(p).count(), 0);
    for (const name of ['Private beta', 'Beta grid', 'Bob']) await b.card(p).getByRole('link', { name }).waitFor();
  }
  const guest = await server.client(await person(server, { name: 'Guest' }, ctx), ctx);
  await assert.rejects(guest.get(DecisionAccess, { project: workspace, grid: thing, session: a.session }, ctx));
  const stale = { each: [], all: 'stale-all' };
  async function refused(hold, args) {
    await assert.rejects(hold.keep({ ...args, reply: stale }, ctx));
    for (const reply of [stale, null]) await assert.rejects(hold.answer({ ...args, reply }, ctx));
  }
  await refused(hidden.hold, hidden.args);
  const store = await thingsStore(server.host, ctx);
  await store.setPrivate({ workspace: second, private: false }, ctx);
  await b.card(tab).waitFor({ state: 'detached' });
  await refused(b.hold, b.args);
  await store.setPrivate({ workspace: second, private: true }, ctx);
  await b.card(tab).getByText('Beta details?').waitFor();
  await refused(a.hold, { ...a.args, id: b.id });
  await refused(a.hold, { ...a.args, expected: { ...a.args.expected, id: b.id } });
  await refused(a.hold, { ...a.args, expected: { ...a.args.expected, grid: b.args.expected.grid } });
  await refused(a.hold, { ...a.args, project: second });
  await grid.setSettings({ frozen: true }, ctx);
  await a
    .card(page)
    .getByText(/Frozen/)
    .waitFor();
  await refused(a.hold, a.args);
  await grid.setSettings({ frozen: false }, ctx);
  const first = '[data-question="0"] textarea';
  await a.card(page).locator(first).fill('alpha-custom');
  await waitFor(async () => (await a.card(tab).locator(first).inputValue()) === 'alpha-custom');
  assert.equal(await b.card(tab).locator(first).inputValue(), '');
  // Another view's local draft must not be sent invisibly after 2 → 1.
  await a.card(tab).getByLabel('To all of it').fill('stale-all');
  await waitFor(() => a.hold.drafts.value.some((d) => d.reply.all === 'stale-all'));
  await a.card(page).locator('[data-kurowire-send]').click();
  await a
    .card(tab)
    .getByText(/1 of 2 open/)
    .waitFor();
  await refused(a.hold, a.args);
  assert.deepEqual(a.hold.open.value[0].left, [1]);
  const request = async (reader, id) =>
    withTicks(await reader.get(Request, { request: id }, ctx), 'view').read({}, ctx);
  assert.equal((await request(client, a.id)).outcome, null);
  const current = {
    ...a.args,
    expected: { ...a.args.expected, left: [1] },
    reply: {
      each: [
        { words: '', picks: [] },
        { words: 'alpha-final', picks: [] },
      ],
      all: '',
    },
  };
  await waitFor(() => a.hold.drafts.value.length === 0);
  await assert.rejects(a.hold.answer({ ...current, reply: stale }, ctx));
  await a.card(tab).locator('[data-kurowire-send]').click();
  await a.card(tab).getByText('Pick something, or write').waitFor();
  const results = await Promise.allSettled([a.hold.answer(current, ctx), a.hold.answer(current, ctx)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  for (const p of [page, tab]) await a.card(p).waitFor({ state: 'detached' });
  assert.equal((await request(client, a.id)).outcome.kind, 'resolved');
  async function transcript(reader, session) {
    const source = withTicks(await feed(reader, session), 'read');
    return (await source.entries({ order: 'ascending', limit: 100 }, ctx)).items.map((e) =>
      JSON.stringify(e.model ?? []),
    );
  }
  await waitFor(async () => (await transcript(client, a.session)).some((row) => row.includes('alpha-final')));
  console.log(
    'PASS matching headings across private grids, two tabs, exact draft, partial, swapped and duplicate writes',
  );
  const closed = await ask(workspace, grid, 'Charlie', 'Withdraw this?');
  await closed.card(page).locator(first).waitFor();
  await closed.card(tab).locator(first).waitFor();
  const { takeBack } = await import(join(dir, 'questions/closing.ts'));
  await server.host.root(
    (c) => takeBack(closed.session, { about: 'Release timing', because: 'No longer needed' }, c),
    ctx,
  );
  await closed.card(tab).waitFor({ state: 'detached' });
  await refused(closed.hold, closed.args);
  // Seed the durable native gap after recording, before the worker can read it.
  // Archive first so delivery cannot race fixture construction.
  const pending = await ask(workspace, grid, 'Delta', 'Recorded before shutdown?');
  const { AskedStore } = await import(join(dir, 'questions/store.ts'));
  const archive = { parent: workspace, workspace: pending.session };
  await store.setArchived({ ...archive, archived: true }, ctx);
  await server.host.root(async (c) => {
    const asked = await c.get(AskedStore, {});
    const row = await asked.answer(
      {
        id: pending.id,
        expected: pending.args.expected,
        person: by.person,
        name: by.name,
        at: Date.now(),
        matter: {
          about: 'Release timing',
          questions: [{ question: 'Recorded before shutdown?' }, { question: 'When?' }],
        },
        reply: { each: [], all: 'delta-recorded' },
      },
      c,
    );
    assert.equal(row.sendings[0].delivered, false);
  }, ctx);
  await b.card(tab).locator(first).fill('beta-draft');
  await waitFor(() => b.hold.drafts.value.length === 1);
  await tab.close();
  await page.close();
  const next = await server.restart(ctx);
  try {
    const reader = await next.client(by, ctx);
    const inspect = () =>
      next.host.root(async (c) => (await c.get(AskedStore, {})).one({ id: pending.id }, c), ctx);
    assert.equal((await inspect()).sendings[0].delivered, false);
    await (await thingsStore(next.host, ctx)).setArchived({ ...archive, archived: false }, ctx);
    await waitFor(async () => (await inspect()).sendings[0].delivered);
    assert.equal(
      (await transcript(reader, pending.session)).filter((row) => row.includes('delta-recorded')).length,
      1,
    );
    const fresh = await page.context().newPage();
    const origin = `http://127.0.0.1:${next.port}`;
    await fresh.goto(`${origin}/_pi-roam/signed-in`);
    const { token } = await next.host.root(
      async (c) =>
        (await c.get(SignIns, {})).issue(
          {
            person: by.person,
            name: by.name,
            provider: 'test',
            subject: by.person,
            label: 'test',
            kind: 'browser',
          },
          c,
        ),
      ctx,
    );
    await fresh.evaluate(([key, token]) => localStorage.setItem(key, token), [SIGN_IN_STORAGE, token]);
    await fresh.goto(`${origin}/?app=manolo.kurowire.overview`);
    await fresh.locator('[data-manolo]').waitFor();
    const resumed = await reader.get(Asking, { session: b.session }, ctx);
    await waitFor(() => resumed.open.value.length === 1);
    await b.card(fresh).locator(first).waitFor();
    assert.equal(await b.card(fresh).locator(first).inputValue(), 'beta-draft');
    assert.equal(await fresh.locator('[data-decision]').count(), 1);
    await b.card(fresh).locator('[data-kurowire-skip]').click();
    await b.card(fresh).waitFor({ state: 'detached' });
    await waitFor(async () =>
      (await transcript(reader, b.session)).some((row) => row.includes('The person skipped')),
    );
    assert.equal((await request(reader, b.id)).outcome.kind, 'declined');
    const alpha = await transcript(reader, a.session),
      beta = await transcript(reader, b.session);
    for (const marker of ['alpha-custom', 'alpha-final'])
      assert.equal(alpha.filter((row) => row.includes(marker)).length, 1);
    assert.doesNotMatch(alpha.join(''), /stale-all|beta-draft|The person skipped/);
    assert.doesNotMatch(beta.join(''), /alpha-custom|alpha-final|beta-draft/);
    assert.equal(beta.filter((row) => row.includes('The person skipped')).length, 1);
    // Outside Today the shared project's native session rights are unchanged.
    const sharedAsking = await reader.get(Asking, { session: hidden.session }, ctx);
    const { id, expected } = hidden.args;
    await sharedAsking.answer({ id, expected, reply: null }, ctx);
    await fresh.close();
    console.log(
      'PASS withdrawal, privacy loss, recorded-undelivered and open draft restart, skip, native Pi settlement and exact session transcript delivery',
    );
  } finally {
    await next.close(ctx);
  }
}
