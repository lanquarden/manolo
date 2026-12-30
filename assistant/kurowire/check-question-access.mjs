import { callerKeyOf } from '@earendil-works/pi-roam/v1';
import { SessionAccess } from '@earendil-works/pi-roam/v1/server';
import { AgentConversation, ROOT_MAIN, AgentKind } from '@earendil-works/pi-roam/v1/sessions';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Request, Workspace, withTicks } from '@earendil-works/pi-roam/v1';
import { callAnswer, person, testModelProvider } from '@earendil-works/pi-roam/v1/testing';

// Only --question-barrier instruments a disposable server copy. Never touch
// worker code, authentication, validation or the unmodified questionAccess case.
export async function installQuestionBarrier(dir, temp) {
  const path = join(dir, 'question-access-server.ts');
  const source = await readFile(path, 'utf8');
  const proof = 'check(await queue.proveQuestion(proof, root));';
  const pieces = source.split(proof);
  assert.equal(pieces.length, 3, 'review proof boundary before updating the test');
  const barrier = `
    writeFileSync(${JSON.stringify(join(temp, 'verified-'))}+grant,'');
    for(let i=0;!existsSync(${JSON.stringify(join(temp, 'release-'))}+grant);i++) {
      if(i>=1000)throw Error('Missing fixture release');
      await pause(25);
    }`;
  await writeFile(
    path,
    `import {writeFileSync,existsSync} from "node:fs"; import {setTimeout as pause} from "node:timers/promises";` +
      pieces[0] +
      proof +
      pieces[1] +
      proof +
      barrier +
      pieces[2],
  );
}

export async function checkQuestionAccess({
  dir,
  barrier,
  server,
  client,
  by,
  app,
  page,
  ctx,
  workspace,
  analyst,
  thing,
  grid,
  root,
  temp,
}) {
  await checkInvocation(dir);
  const { QuestionOwner } = await import(join(dir, 'question-access.ts'));
  const { Coordination, GridBridge } = await import(join(dir, 'coordination.ts'));
  const { GridKind } = await import(join(dir, 'contract.ts'));
  const { Asking } = await import(join(dir, 'questions/asking-contract.ts'));
  const { workspace: project } = await root.makeWorkspace(
    { kind: 'pi.coding.project', name: 'Private target', input: { folder: temp, private: true } },
    ctx,
  );
  const place = withTicks(await client.get(Workspace, { workspace: project }, ctx), 'make');
  const { thing: target } = await place.makeThing({ kind: GridKind.name, name: 'Remote Q', input: {} }, ctx);
  const remote = withTicks(
    await client.get(GridKind.contract, { thing: target, workspace: project }, ctx),
    'edit',
  );
  const matter = {
    about: 'Internal sentinel',
    questions: [{ question: 'Pick a synthetic label?', choices: ['Amber', 'Blue'], suggested: [] }],
  };
  const provider = await testModelProvider(
    server,
    {
      workspace: project,
      by,
      name: 'Questioner',
      script: [callAnswer('ask_person', matter), 'Waiting', 'Acknowledged'],
    },
    ctx,
  );
  const { id: operator } = await remote.addAgent(
    { name: 'Questioner', operator: true, model: { provider, model: 'faux-1', thinking: 'off' } },
    ctx,
  );
  const coord = await client.get(Coordination, {}, ctx);
  const starting = await testModelProvider(
    server,
    { workspace, by, name: 'Source', script: ['Standing by'] },
    ctx,
  );
  const lead = await grid.addAgent(
    { name: 'Source', model: { provider: starting, model: 'faux-1', thinking: 'off' } },
    ctx,
  );
  const binding = { source: thing, agent: lead.id, target, operator, delegate: true, remove: false };
  await assert.rejects(coord.setGrant({ ...binding, questionWake: true }, ctx));
  await coord.setGrant(binding, ctx);
  const worker = await server.client({ kind: 'worker', session: lead.id }, ctx);
  const bridge = await worker.get(GridBridge, {}, ctx);
  const ticket = { grid: target, request: 'scope' };
  const owner = await client.get(QuestionOwner, {}, ctx);
  await assert.rejects(worker.get(QuestionOwner, {}, ctx));
  const guest = await server.client(await person(server, { name: 'Visitor' }, ctx), ctx);
  await assert.rejects(guest.get(QuestionOwner, {}, ctx));
  const asking = await client.get(Asking, { session: operator }, ctx);
  await bridge.delegate({ ...ticket, task: 'Ask the owner' }, ctx);
  await app.getByText('Internal sentinel', { exact: true }).first().waitFor();
  for (let i = 0; i < 100 && !asking.open.value.length; i++) await delay(100);
  const { id, left } = asking.open.value[0];
  const expected = { session: operator, grid: target, id, left };
  const selection = { project, expected };
  const card = app.locator(`[data-decision="${id}"]`);
  await card.getByText('One-time question access').click();
  const prepare = (action = 'read') => owner.review({ ...selection, action }, ctx);
  const issue = async (action = 'read') => ({
    ...ticket,
    grant: (await owner.authorize(await prepare(action), ctx)).grant,
  });
  const read = (args) => bridge.getQuestion({ ...args, nonce: args.grant }, ctx);
  const advise = (args, choice) => bridge.recommendQuestion({ ...args, choice, nonce: args.grant }, ctx);
  const native = withTicks(await client.get(Request, { request: id }, ctx), 'view');
  const sibling = await (
    await server.client({ kind: 'worker', session: analyst.id }, ctx)
  ).get(GridBridge, {}, ctx);
  const review = await prepare();
  const ref = { ...ticket, grant: review.grant };
  assert.deepEqual(JSON.parse(review.text).matter, matter);
  for (const field of [{ left: [1] }, { grid: thing }, { session: lead.id }])
    await assert.rejects(owner.review({ project, expected: { ...expected, ...field }, action: 'read' }, ctx));
  for (const [a, b] of [
    ['Amber', 'OTHER'],
    ['"read"', '"recommend"'],
    ['"sourceMain": "1"', '"sourceMain": "2"'],
  ]) {
    const text = review.text.replace(a, b);
    assert.notEqual(text, review.text);
    await assert.rejects(owner.authorize({ ...review, text }, ctx));
  }
  await assert.rejects(read(ref));
  const status = await bridge.inspect({ grid: target }, ctx);
  assert.deepEqual(status.pendingQuestions, ['pending']);
  for (const data of [status, await bridge.list({}, ctx), await bridge.track(ticket, ctx)])
    assert.doesNotMatch(JSON.stringify(data), /Internal sentinel|Amber|synthetic label/);
  await card.getByRole('button', { name: 'Review one read' }).click();
  const shown = JSON.parse(await card.locator('pre').innerText());
  assert.deepEqual(shown.matter, matter);
  assert.equal(shown.agent, lead.id);
  await card.getByRole('button', { name: 'Grant this exact access once' }).click();
  await card.getByText(/Granted read once/).waitFor();
  const arg = { ...ticket, grant: shown.grant };
  await assert.rejects(sibling.getQuestion({ ...arg, nonce: arg.grant }, ctx));
  await assert.rejects(read({ ...arg, grid: thing }));
  await assert.rejects(read({ ...arg, request: 'forged' }));
  await assert.rejects(advise(arg, 1));
  assert.equal((await bridge.answerQuestion(arg, ctx)).status, 'owner-required');
  assert.equal((await native.read({}, ctx)).outcome, null);
  await remote.setSettings({ frozen: true }, ctx);
  await assert.rejects(prepare());
  await assert.rejects(read(arg));
  await remote.setSettings({ frozen: false }, ctx);
  await assert.rejects(bridge.getQuestion({ ...arg, nonce: arg.grant }, ctx));
  const revokeRef = barrier ? await issue() : null;
  const proposal = await issue('recommend');
  const invalid = await issue('recommend');
  const code = barrier
    ? `const read=tools.manolo__kurowire__grid__get_question;
    const attempts=[];
    for (const ref of ${JSON.stringify([revokeRef, arg])}) attempts.push(...await Promise.allSettled([read(ref)]));
    return {hits:attempts.filter(r=>r.status==='fulfilled').length,attempts};`
    : `const read=tools.manolo__kurowire__grid__get_question;
    const suggest=tools.manolo__kurowire__grid__recommend_question;
    const attempts=await Promise.allSettled([read(${JSON.stringify(arg)}),read(${JSON.stringify(arg)})]);
    const ok=attempts.filter(r=>r.status==='fulfilled');
    const a=await suggest(${JSON.stringify({ ...proposal, choice: 2 })});
    const b=await suggest(${JSON.stringify({ ...invalid, choice: 6 })});
    return {hits:ok.length,matter:ok[0]?.value.matter,a,b};`;
  const freshProvider = await testModelProvider(
    server,
    {
      workspace,
      by,
      name: 'Question reader',
      script: [callAnswer('codemode', { code }), 'Question roundtrip finished'],
    },
    ctx,
  );
  const thingOf = await server.host.root(
    async (c) =>
      (
        await c.get(SessionAccess, {
          session: lead.id,
          callerKey: callerKeyOf({ kind: 'person', person: by.person }),
        })
      ).answer.value.agentThing,
    ctx,
  );
  const controller = withTicks(
    await client.get(AgentKind.contract, { thing: thingOf, workspace: lead.id }, ctx),
    'setModel',
  );
  await controller.setModel(
    { conversation: ROOT_MAIN, model: { provider: freshProvider, model: 'faux-1', thinking: 'off' } },
    ctx,
  );
  const feed = withTicks(
    await client.get(AgentConversation, { session: lead.id, conversation: ROOT_MAIN }, ctx),
    'send',
  );
  await feed.submit(
    { parts: ['Read once and advise'], whenBusy: 'followUp', requestId: 'owner-access' },
    ctx,
  );
  if (barrier) {
    // Sequential: do not replace the route until the first revoked read has
    // already returned. Both calls must have passed both proofs.
    async function verified(grant) {
      const marker = join(temp, 'verified-' + grant);
      for (let i = 0; i < 400 && !existsSync(marker); i++) await delay(50);
      assert.ok(existsSync(marker), 'valid invocation reached second proof');
      assert.equal(await state(grant), 'spent');
    }
    const state = async (grant) => (await owner.history({}, ctx)).find((row) => row.grant === grant)?.state;
    await verified(revokeRef.grant);
    await owner.revoke({ grant: revokeRef.grant }, ctx);
    assert.equal(await state(revokeRef.grant), 'spent then revoked');
    await writeFile(join(temp, 'release-' + revokeRef.grant), '');
    await verified(arg.grant);
    await coord.setGrant({ ...binding, remove: true }, ctx);
    await coord.setGrant(binding, ctx);
    assert.equal(await state(arg.grant), 'spent');
    await writeFile(join(temp, 'release-' + arg.grant), '');
  }
  const transcript = async () =>
    JSON.stringify(
      (await feed.entries({ order: 'ascending', limit: 100 }, ctx)).items
        .flatMap((e) => e.model ?? [])
        .map((e) => [e.role, e.content]),
    );
  for (let i = 0; i < 180 && !(await transcript()).includes('Question roundtrip finished'); i++)
    await delay(100);
  const result = await transcript();
  if (barrier) {
    assert.ok(result.includes('Question roundtrip finished'));
    assert.ok(/hits[^0-9]{1,9}0/.test(result));
    assert.equal(result.match(/rejected/g)?.length, 2);
    assert.ok(!/Internal sentinel|synthetic label|Amber|Blue|nonce/.test(result));
    assert.equal((await native.read({}, ctx)).outcome, null);
    console.log(
      'PASS valid code-mode calls blocked at release after second proof, no disclosure after revoke or route replacement',
    );
    return;
  }
  assert.ok(result.includes('synthetic label'), 'one authorized body must reach the scripted model');
  assert.ok(/hits[^0-9]{1,9}1/.test(result), 'exactly one successful call');
  assert.ok(!result.includes('nonce'), 'no worker proof exposed');
  for (const item of [proposal, invalid, arg])
    assert.equal((await owner.history({}, ctx)).find((v) => v.grant === item.grant).state, 'spent');
  assert.equal((await owner.advice(selection, ctx)).length, 1);
  await assert.rejects(read(arg));
  console.log(
    'PASS signed review in Today, redaction, worker binding, frozen route and one concurrent disclosure',
  );
  const blocked = await issue();
  await owner.revoke({ grant: blocked.grant }, ctx);
  await assert.rejects(read(blocked));
  await assert.rejects(read(proposal));
  await assert.rejects(advise(proposal, 3));

  await assert.rejects(advise(proposal, 1));
  if (!(await card.getByRole('button', { name: 'Check nonbinding advice' }).isVisible()))
    await card.getByText('One-time question access').click();
  await card.getByRole('button', { name: 'Check nonbinding advice' }).click();
  await card.getByText(/Nonbinding suggestion from .*Blue/).waitFor();
  assert.equal(await card.locator('[data-kurowire-choice="Blue"] input').isChecked(), false);
  assert.equal((await native.read({}, ctx)).outcome, null);
  assert.equal(asking.open.value.length, 1);
  await owner.revoke({ grant: proposal.grant }, ctx);
  assert.deepEqual(await owner.advice(selection, ctx), []);
  await card.getByText(/Nonbinding suggestion from/).waitFor({ state: 'detached' });
  const pending = await issue();
  const audit = await owner.history({}, ctx);
  assert.doesNotMatch(JSON.stringify(audit), /Amber|Blue|Internal sentinel|synthetic label/);
  console.log(
    'PASS independent recommendation, no form preselection or native write, revocation and redacted history',
  );
  // Same heading, text and request slug, different grid and v3 notification generation.
  const second = await place.makeThing({ kind: GridKind.name, name: 'Parallel target', input: {} }, ctx);
  const team = withTicks(
    await client.get(GridKind.contract, { thing: second.thing, workspace: project }, ctx),
    'edit',
  );
  const model = await testModelProvider(
    server,
    { workspace: project, by, name: 'Twin', script: [callAnswer('ask_person', matter), 'Waiting'] },
    ctx,
  );
  const twin = await team.addAgent(
    { name: 'Twin', operator: true, model: { provider: model, model: 'faux-1', thinking: 'off' } },
    ctx,
  );
  const v3 = { ...binding, target: second.thing, operator: twin.id, wake: true, questionWake: true };
  await coord.setGrant(v3, ctx);
  const other = await client.get(Asking, { session: twin.id }, ctx);
  const query = { ...ticket, grid: second.thing };
  await bridge.delegate({ ...query, task: 'Another question' }, ctx);
  for (let i = 0; i < 200 && !other.open.value.length; i++) await delay(100);
  const secondArgs = {
    project,
    expected: { ...expected, session: twin.id, grid: second.thing, id: other.open.value[0].id },
    action: 'read',
  };
  const draft = await owner.review(secondArgs, ctx);
  assert.match(JSON.parse(draft.text).generation, /^wake-v3\./);
  await assert.rejects(read({ ...query, grant: draft.grant }));
  const twinRef = { ...query, grant: (await owner.authorize(draft, ctx)).grant };
  await assert.rejects(read({ ...twinRef, grid: target }));
  await assert.rejects(read({ ...pending, grid: second.thing }));
  await coord.setGrant({ ...v3, remove: true }, ctx);
  await coord.setGrant(v3, ctx);
  await assert.rejects(read(twinRef));
  await assert.rejects(owner.review(secondArgs, ctx));
  console.log(
    'PASS v3 wake is not authority, identical questions stay separate, removal and regrant invalidate the original',
  );
  await page.close();
  const next = await server.restart(ctx);
  try {
    const reader = await next.client(by, ctx);
    const after = await reader.get(QuestionOwner, {}, ctx);
    const worker = await next.client({ kind: 'worker', session: lead.id }, ctx);
    const agent = await worker.get(GridBridge, {}, ctx);
    const state = async (ref) => (await after.history({}, ctx)).find((v) => v.grant === ref.grant).state;
    for (const grant of [pending, arg, blocked])
      await assert.rejects(agent.getQuestion({ ...grant, nonce: grant.grant }, ctx));
    assert.equal(await state(pending), 'retired');
    assert.equal(await state(arg), 'spent');
    assert.equal(await state(blocked), 'revoked');
    await assert.rejects(after.authorize(review, ctx));
    const fresh = async () => ({
      ...ticket,
      grant: (await after.authorize(await after.review({ ...selection, action: 'read' }, ctx), ctx)).grant,
    });
    const open = await fresh();
    console.log(
      'PASS restart retires unspent rights, retains spent and revoked audit; fresh review required',
    );
    const access = await next.host.root(
      async (c) =>
        (
          await c.get(SessionAccess, {
            session: lead.id,
            callerKey: callerKeyOf({ kind: 'person', person: by.person }),
          })
        ).answer.value.agentThing,
      ctx,
    );
    const source = withTicks(
      await reader.get(AgentKind.contract, { thing: access, workspace: lead.id }, ctx),
      'setMain',
    );
    await source.setMain({ conversation: '2' }, ctx);
    await delay(400);
    await assert.rejects(after.review({ ...selection, action: 'read' }, ctx));
    await assert.rejects(agent.getQuestion({ ...open, nonce: open.grant }, ctx));
    await source.setMain({ conversation: '1' }, ctx);
    await delay(400);
    await after.review({ ...selection, action: 'read' }, ctx);
    const form = await reader.get(Asking, { session: operator }, ctx);
    const request = withTicks(await reader.get(Request, { request: id }, ctx), 'view');
    const stale = await after.review({ ...selection, action: 'read' }, ctx);
    const race = await Promise.allSettled([
      form.answer({ id, ...selection, reply: { each: [{ picks: ['Amber'], words: '' }], all: '' } }, ctx),
      after.authorize(stale, ctx),
    ]);
    assert.equal(race[0].status, 'fulfilled');
    assert.equal(race[1].status, 'rejected');
    const result = (await request.read({}, ctx)).outcome;
    assert.equal(result.kind, 'resolved');
    assert.deepEqual(
      result.answers.map((answer) => answer.person),
      [by.person],
    );
    await assert.rejects(agent.getQuestion({ ...open, nonce: open.grant }, ctx));
    assert.equal((await agent.answerQuestion(open, ctx)).status, 'owner-required');
    console.log(
      'PASS source main drift, signed owner wins race, native identity and Inbox resolution preserved',
    );
  } finally {
    await next.close(ctx);
  }
}
// A concurrent top-level fork must not borrow a real owner's live selected main,
// even if submission and first entry match. Exercise the packaged invocation guard.
async function checkInvocation(dir) {
  const { invoke, proves, invokeReport, provesReport } = await import(join(dir, 'question-invocation.ts'));
  const { inputDraft } = await import('@earendil-works/pi-roam/v1/harness');
  const by = { kind: 'person', person: 'owner', name: 'Owner' };
  const args = { grant: 'grant', grid: 'grid', request: 'slug' };
  const proof = { main: '1', owner: 'owner', call: JSON.stringify(['read', 'grant', 'grid', 'slug', 0]) };
  function invocation(conversationId, inputs = [1], owner, author = by) {
    const controller = new AbortController();
    const api = {
      conversationId,
      snapshot: async () => ({ run: { inputs, first: 12 } }),
      commit: (fn) =>
        fn({
          conversation: async () => ({ owner }),
          entry: async () => inputDraft(author, 'prompt', []).entry,
        }),
    };
    return { api, raising: { abortSignal: controller.signal }, controller };
  }
  const main = invocation(1),
    fork = invocation(2);
  const action = 'milestone';
  let staleReport;
  await invokeReport(main, action, async (nonce) => {
    staleReport = { nonce, call: action };
    await invokeReport(fork, action, async (other) => {
      assert.equal(provesReport({ nonce: other, call: action }, '1', '1'), false);
      assert.equal(provesReport(staleReport, '1', '1'), true);
      assert.equal(provesReport(staleReport, '1', '2'), false);
      assert.equal(provesReport({ ...staleReport, call: 'complete' }, '1', '1'), false);
    });
  });
  assert.equal(provesReport(staleReport, '1', '1'), false);
  await assert.rejects(invokeReport(invocation(1, [1, 2]), action, async () => assert.fail()));
  let stale;
  await invoke(main, 'read', args, async (nonce) => {
    stale = { ...proof, nonce };
    assert.ok(proves(stale, '1', 12));
    await invoke(fork, 'read', args, async (nonce) => {
      assert.equal(proves({ ...proof, nonce }, '1', 12), false);
      assert.equal(proves(stale, '2', 12), false);
      assert.equal(proves({ ...stale, owner: 'foreign' }, '1', 12), false);
      assert.equal(proves({ ...stale, call: 'changed' }, '1', 12), false);
      main.controller.abort();
      assert.equal(proves(stale, '1', 12), false);
    });
  });
  assert.equal(proves(stale, '1', 12), false);
  for (const fake of [
    invocation(1, []),
    invocation(1, [1, 2]),
    invocation(1, [1], 'task'),
    invocation(1, [1], undefined, { kind: 'plugin', plugin: 'manolo.kurowire', name: 'Cross-grid status' }),
  ]) {
    await assert.rejects(
      invoke(fake, 'read', args, async () => assert.fail('unexpected invocation')),
      /Question access unavailable/,
    );
  }
  console.log(
    'PASS packaged invocation guard: fork alongside main, ownership, abort, idle, mixed, subagent and notice',
  );
}
