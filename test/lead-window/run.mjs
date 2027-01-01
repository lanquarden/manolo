// Opt-in integration test: real Roam admission, no real provider or home.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { BACKGROUND_CONTEXT as ctx, Workspace, withTicks, callerKeyOf } from '@earendil-works/pi-roam/v1';
import { SessionAccess } from '@earendil-works/pi-roam/v1/server';
import { AgentConversation, ROOT_MAIN, AgentKind } from '@earendil-works/pi-roam/v1/sessions';
import { SessionSearch } from '@earendil-works/pi-roam/v1/search';
import {
  owner,
  testServer,
  thingsStore,
  TEST_MODEL_PROVIDER,
  testModelProvider,
} from '@earendil-works/pi-roam/v1/testing';
const negative = process.argv[2] === '--negative';
process.umask(0o077);
for (const name of ['pi-roam', 'pi-durable', 'pi-ai'])
  assert.equal(JSON.parse(readFileSync(`node_modules/@earendil-works/${name}/package.json`)).version, '1.12.0');
// Short, private data directory for Unix socket limits. No real home.
const temp = mkdtempSync(join(process.cwd(), '.l'));
mkdirSync(join(temp, 'd'));
process.env.TMPDIR = temp;
process.env.XDG_RUNTIME_DIR = temp;
const file = (name) => join(temp, name);
const save = (name, data) => writeFileSync(file(name), data);
const events = () =>
  readFileSync(file('events'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((s) => JSON.parse(s));
save('events', '');
save('switch', '{}');
let server, client;
const review = Promise.withResolvers();
const second = Promise.withResolvers();
let scenario = {},
  calls = [];
const tag = (n) => 'RUN' + String(n).padStart(3, '0');
const range = (start, end) => Array.from({ length: end - start + 1 }, (_, i) => tag(start + i));
const marks = (text) => [...text.matchAll(/RUN[0-9]{3}/g)].map((m) => m[0]);
// Only this listener sees the serialized body. Keep counts and known synthetic
// markers, never authority headers, raw messages, tool arguments or answers.
const loop = createServer(async (req, res) => {
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/v1/chat/completions');
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks));
  const { messages, tools, model } = body;
  assert.ok(['faux-1', 'faux-thinking'].includes(model) && body.stream);
  const prompt_tokens = Math.ceil(Buffer.byteLength(JSON.stringify({ messages, tools })) / 4);
  const summary = messages[0]?.content.includes('context summarization assistant');
  const payload = JSON.stringify(messages);
  const later = payload.includes('CHECK_LATER');
  const peerTask = (payload.includes('CHECK_DELIVERY') || later) && !payload.includes('DECISION_42');
  const kind = peerTask ? 'review' : summary ? 'summary' : (scenario.responses?.shift() ?? 'answer');
  const text = peerTask ? (later ? 'SECOND_RETURN' : 'WORKER_RETURN') : 'ANSWER' + (scenario.padding ? ' PAST' + scenario.mark.slice(3) + ' story'.repeat(scenario.padding) : '');
  if (peerTask) await (later ? second : review).promise;
  const tool = ['tool', 'assign', 'second', 'ask'].includes(kind);
  const action =
    kind === 'assign' || kind === 'second'
      ? {
          name: 'assign_task',
          arguments: JSON.stringify({ tasks: [kind === 'assign'
            ? { to: 'Reviewer', title: 'Review', details: 'CHECK_DELIVERY' }
            : { to: 'Other', title: 'Other review', details: 'CHECK_LATER' }] }),
        }
      : kind === 'ask'
        ? { name: 'ask_person', arguments: JSON.stringify({ about: 'Review', questions: [{ question: 'Decision?' }] }) }
        : { name: 'fixture_text', arguments: '{}' };
  if (tool && scenario.steer) await scenario.steer();
  const delta = tool
    ? {
        role: 'assistant',
        tool_calls: [{ index: 0, id: 'call_' + kind, type: 'function', function: action }],
      }
    : { role: 'assistant', content: text };
  const completion_tokens = Math.ceil((tool ? JSON.stringify(delta.tool_calls) : text).length / 4);
  const usage = { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens };
  calls.push({
    summary,
    kind,
    prompt_tokens,
    bytes: Buffer.concat(chunks).length,
    model,
    path: req.url,
    cap: body.max_tokens ?? body.max_completion_tokens,
    tools: tools?.map((t) => t.function.name),
    marks: marks(payload),
    past: [...payload.matchAll(/PAST[0-9]{3}/g)].map((m) => Number(m[0].slice(4))),
    restriction: payload.includes('DO NOT PUBLISH'),
    decision: payload.includes('DECISION_42'),
    secondTask: later,
    secondReturn: payload.includes('SECOND_RETURN'),
    returned: payload.includes('WORKER_RETURN'),
    task: payload.includes('CHECK_DELIVERY'),
    instruction: messages.some(
      (m) => ['system', 'developer'].includes(m.role) && m.content.includes('FIXED_INSTRUCTION'),
    ),
    steered: payload.includes('STEER_SENTINEL'),
    patch: payload.includes('UPDATED_INSTRUCTION'),
    ids: messages.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? []),
    results: messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id),
    result: payload.includes('RESULT_END'),
    total: usage.total_tokens,
  });
  if (['retry', 'overflow'].includes(kind)) {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          message: kind === 'overflow' ? 'Your input exceeds the context window of this model' : 'Rate limit exceeded',
        },
      }),
    );
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const packet = (choices, usage) =>
    res.write(
      'data: ' +
        JSON.stringify({ id: 'trial', object: 'chat.completion.chunk', model, created: 1, choices, usage }) +
        '\n\n',
    );
  packet([{ index: 0, delta, finish_reason: null }]);
  packet([{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }], usage);
  res.end('data: [DONE]\n\n');
});
loop.listen(0, '127.0.0.1');
await once(loop, 'listening');
async function run() {
  const url = `http://127.0.0.1:${loop.address().port}/v1`;
  const dir = file('faux-model-provider');
  cpSync(TEST_MODEL_PROVIDER, dir, { recursive: true });
  const contract = join(dir, 'contract.ts');
  writeFileSync(
    contract,
    readFileSync(contract, 'utf8')
      .replace('api: "faux"', 'api: "openai-completions"')
      .replace('http://localhost:0', url)
      .replace('contextWindow: 128_000', 'contextWindow: id === "faux-1" ? 128000 : 65536'),
  );
  // A distinct kind and provider thing, not merely a different model ID.
  // Only the negative fixture registers its request code independently.
  const alt = file('alternate');
  mkdirSync(alt);
  for (const path of ['plugin.json', 'contract.ts', 'server.ts']) {
    writeFileSync(join(alt, path), readFileSync(join(dir, path), 'utf8')
      .replaceAll('pi.test-model-provider', 'pi.test-alternate-provider')
      .replace('"faux" as ProviderTypeId', '"alternate" as ProviderTypeId'));
  }
  cpSync(join(alt, 'contract.ts'), join(dir, 'alternate.ts'));
  writeFileSync(
    join(dir, 'worker.ts'),
    readFileSync(new URL('./worker.ts', import.meta.url), 'utf8')
      .replace('INDEPENDENT_ROUTE', String(negative))
      .replace('TRIAL_DIRECTORY', () => JSON.stringify(temp))
      .replace('TRIAL_URL', () => JSON.stringify(url)),
  );
  for (const path of ['lead-guard.ts', 'lead-window.ts'])
    cpSync(join('assistant/kurowire/managed', path), join(dir, path));
  // Observe the actual decline hook; a later observer will not run after a decision.
  const guardPath = join(dir, 'lead-guard.ts');
  const original = readFileSync(guardPath, 'utf8');
  for (const marker of [
    'beforeCompact: (_request, api) => {',
    'const open = harness.value;',
    'const view = await root.context(ctx);',
    'open.durable.abortTask(api.taskId, ctx)',
    'if (selected === false) return options;',
  ])
    assert.equal(original.split(marker).length, 2, marker);
  const instrumented =
    `import {appendFileSync,readFileSync} from 'node:fs';
    const mode=()=>JSON.parse(readFileSync(${JSON.stringify(file('switch'))},'utf8'));
    const observe=(e)=>appendFileSync(${JSON.stringify(file('events'))},JSON.stringify(e)+'\\n');
  ` +
    original
      .replace(
        'beforeCompact: (_request, api) => {',
        `beforeCompact: (_request, api) => {
      observe({kind:'decline',reason:_request.reason});`,
      )
      .replace(
        'const open = harness.value;',
        `const open = harness.value;
      if(mode().throwHook){observe({kind:'hookFault'});throw Error('Injected Lead hook crash');}`,
      )
      .replace(
        'const view = await root.context(ctx);',
        `if(mode().cancel)throw Error('synthetic read failure');
      const view = await root.context(ctx);`,
      )
      .replace(
        'open.durable.abortTask(api.taskId, ctx)',
        `(mode().cancel==='fail'?Promise.reject(Error('synthetic cancellation failure')):
        mode().cancel==='delay'?new Promise(resolve=>setTimeout(resolve,1500)).then(()=>open.durable.abortTask(api.taskId,ctx)):
        open.durable.abortTask(api.taskId,ctx))`,
      )
      .replace(
        'if (selected === false) return options;',
        `if (selected === false) return options;
      if(mode().unguarded)return options;`,
      );
  writeFileSync(guardPath, instrumented);
  const gridDir = file('manolo.kurowire');
  const { kurowireArtifact } = await import('../../updates/scripts/kurowire.mjs');
  const component = await kurowireArtifact(process.cwd());
  assert.ok(!component.files.some((f) => /lead-(guard|window)/.test(f.path)));
  assert.equal(component.version, '0.16.1');
  for (const f of component.files) {
    const path = join(gridDir, f.path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.from(f.content, 'base64'));
  }
  const { GridKind } = await import(join(gridDir, 'contract.ts'));
  server = await testServer({ plugins: [gridDir], shipped: [dir, alt], dataDir: file('d') }, ctx);
  const by = await owner(server, ctx);
  const store = await thingsStore(server.host, ctx);
  client = await server.client(by, ctx);
  const root = withTicks(await client.get(Workspace, { workspace: store.pi }, ctx), 'make');
  const { workspace } = await root.makeWorkspace(
    { kind: 'pi.coding.project', name: 'Offline', input: { folder: temp, private: true } },
    ctx,
  );
  const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make');
  const provider = await testModelProvider(server, { workspace, by }, ctx);
  const { thing: alternate } = await project.makeThing({
    kind: 'pi.test-alternate-provider.faux', name: 'Alternate', input: {},
  }, ctx);
  const { thing } = await project.makeThing({ kind: GridKind.name, name: 'Grid', input: {} }, ctx);
  const grid = withTicks(await client.get(GridKind.contract, { workspace, thing }, ctx), 'edit');
  const add = async (name) =>
    (await grid.addAgent({ name, model: { provider, model: 'faux-1', thinking: 'off' } }, ctx)).id;
  const session = await add('Lead'),
    sibling = await add('Reviewer');
  const other = await add('Other');
  const oldGuard = await add('OldA');
  const oldStock = await add('OldB');
  const altStock = await add('AltTwin');
  const faultGuard = await add('ErrA');
  const faultStock = await add('ErrB');
  const stock = await add('Twin');
  const bigGuard = await add('BigA');
  const bigStock = await add('BigB');
  for (const id of [oldGuard, oldStock, stock, bigGuard, bigStock, faultGuard, faultStock]) await grid.updateAgent({ id, operator: true }, ctx);
  await grid.updateAgent({ id: session, operator: true }, ctx);
  const binding = {
    session, grid: thing, workspace, provider,
    scope: 'MD', mode: 'rolling', endpoint: url, model: 'faux-1',
  };
  const { mode, ...identity } = binding;
  writeFileSync(file('enrollment'), JSON.stringify({
    [session]: identity,
    [oldGuard]: { ...identity, session: oldGuard }, [oldStock]: 'stock',
    [faultGuard]: { ...identity, session: faultGuard, scope: 'Personal Brand' },
    [bigGuard]: { ...identity, session: bigGuard, scope: 'Home Ops' },
    [altStock]: 'stock', [other]: 'stock', [sibling]: 'stock', [stock]: 'stock', [faultStock]: 'stock', [bigStock]: 'stock',
  }), { flag: 'wx', mode: 0o400 });
  save('switch', JSON.stringify({ binding }));
  async function restart() {
    await client.close(ctx);
    server = await server.restart(ctx);
    client = await server.client(by, ctx);
  }
  async function search(id) {
    const search = await client.get(SessionSearch, {}, ctx);
    for (let i = 0; i < 100; i++) {
      const hits = await search.search({ query: 'PAST002', limit: 100 }, ctx);
      if (hits.some((h) => h.session === session && h.entry === id)) {
        const row = (await (await feed()).entries({ minEntry: id, maxEntry: id, limit: 1 }, ctx)).items[0];
        assert.ok(JSON.stringify(row.model).includes('PAST002'));
        return;
      }
      await delay(50);
    }
    throw Error('missing history hit');
  }
  const feed = async (target = session) =>
    withTicks(await client.get(AgentConversation, { session: target, conversation: ROOT_MAIN }, ctx), 'send');
  await restart();
  let seq = 0;
  async function step(n, options = {}) {
    const mark = options.mark ?? tag(++seq),
      target = options.target ?? session,
      from = calls.length,
      index = events().length;
    scenario = { ...options, mark, responses: options.responses?.slice() };
    save('switch', JSON.stringify({ binding, ...options }));
    const f = await feed(target);
    if (options.steer)
      scenario.steer = () => f.submit({ parts: ['STEER_SENTINEL'], requestId: 'steer', whenBusy: 'steer' }, ctx);
    await f.submit({
      parts: [(mark === tag(1) ? 'OWNER_ORIGINAL ' : mark === tag(2) ? 'DO NOT PUBLISH ' : '') + mark + ' story'.repeat(n)],
      requestId: mark, whenBusy: 'followUp',
    }, ctx);
    for (let i = 0; i < 300; i++) {
      const log = events().slice(index),
        end = log.find((e) => e.kind === 'end' && e.session === target);
      if (end) {
        const wire = calls.slice(from).filter((w) => w.kind !== 'review' && !(options.largeStock && w.summary));
        if (seq > 7 && target === session && !(negative && options.expectLeak)) assert.ok(wire.every((w) => w.marks.includes('RUN001') && w.restriction && !w.past.includes(2)));
        assert.equal(end.reason, options.reason ?? 'answer');
        if (end.reason === 'model_error' && options.responses?.[0] !== 'overflow') assert.ok(end.actionable);
        assert.deepEqual(
          wire.map((w) => w.kind),
          options.expected ?? ['answer'],
        );
        for (const w of wire)
          assert.ok(w.marks.includes(mark) && w.instruction && (options.largeStock || w.prompt_tokens <= 111616) && !w.summary);
        return { wire, end, log };
      }
      await delay(50);
    }
    throw Error('Lead did not settle');
  }
  async function waitFor(ok) {
    for (let i = 0; i < 300; i++) {
      if (ok()) return;
      await delay(50);
    }
    throw Error('Timed out');
  }
  async function selectFor(session, id) {
    const agentThing = await server.host.root(async (c) => (await c.get(SessionAccess, {
      session, callerKey: callerKeyOf({ kind: 'person', person: by.person }),
    })).answer.value.agentThing, ctx);
    const controller = withTicks(await client.get(AgentKind.contract, { thing: agentThing, workspace: session }, ctx), 'setModel');
    await controller.setModel({
      conversation: ROOT_MAIN, model: { provider: id, model: 'faux-1', thinking: 'off' },
    }, ctx);
  }
  if (negative) {
    // Establish a real cut, then change only the selected provider and inject
    // a preparation fault. Never use the original unguarded switch here.
    await step(1, { target: stock, mark: 'RUN090' });
    for (let i = 1; i <= 8; i++) {
      const { wire: [w] } = await step(1, { padding: 5000 });
      if (i === 3) assert.ok(w.past.includes(2));
      if (i === 8) assert.ok(w.restriction && !w.past.includes(2));
    }
    await selectFor(session, alternate);
    const leak = await step(1, { throwHook: true, expectLeak: true });
    assert.deepEqual(leak.log.filter((e) => ['hookFault', 'independent'].includes(e.kind)).map((e) => e.kind),
      ['hookFault', 'independent']);
    assert.ok(leak.wire[0].past.includes(2), 'negative control: retired assistant output on independent route');
    await selectFor(session, provider);
    rmSync(file('enrollment'));
    await restart();
    const count = calls.length;
    for (const target of [session, stock]) await step(1, { target, expected: [], reason: 'aborted' });
    assert.equal(calls.length, count);
    console.log('NEGATIVE independent-route-leak stock-denied-after-inventory-loss');
    return;
  }
  // Same operator rights, model, tools, inputs and scripted answers. Stop the
  // matched series before native stock compaction. Refusals are NOT savings.
  const control = [];
  for (let i = 1; i <= 8; i++) {
    const { wire: [w] } = await step(1, { padding: 5000, target: stock, mark: tag(i) });
    assert.deepEqual(w.marks, range(1, i));
    control.push(w);
  }
  const guarded = [];
  let first;
  for (let i = 1; i <= 21; i++) {
    const stepResult = await step(1, { padding: 5000, lookup: i === 21 ? first : undefined });
    if (i <= control.length) {
      const w = stepResult.wire[0];
      assert.deepEqual(w.tools, control[i - 1].tools);
      if (i < 8) assert.ok(Math.abs(w.bytes - control[i - 1].bytes) < 100);
      guarded.push(w);
    }
    if (i === 2) {
      const entries = (await (await feed()).entries({ limit: 30 }, ctx)).items;
      first = entries.find((e) => JSON.stringify(e.model ?? []).includes('PAST002')).id;
    }
    assert.deepEqual(stepResult.wire[0].marks, range(1, i));
    const start = 1 + 7 * Math.floor((i - 1) / 7);
    assert.deepEqual(stepResult.wire[0].past, Array.from({ length: i - start }, (_, j) => start + j));
    if (i === 10) await restart();
    if (i === 21) assert.ok(stepResult.log.some((e) => e.kind === 'history' && e.found));
  }
  const sum = (series, key) => series.reduce((n, w) => n + w[key], 0);
  for (const key of ['bytes', 'prompt_tokens']) {
    assert.ok(sum(guarded, key) < sum(control, key));
    console.log('PASS matched', guarded.length, key, 'stock', sum(control, key), 'guarded', sum(guarded, key));
  }
  await search(first);
  assert.ok(!events().some((e) => e.kind === 'decline' || e.kind === 'compact'));
  for (const cancel of ['fail', 'delay', 'normal']) {
    const start = Date.now();
    await step(1, { cancel, expected: [], reason: cancel === 'normal' ? 'aborted' : 'model_error' });
    if (cancel === 'delay') assert.ok(Date.now() - start >= 900);
    const recovery = await step(1);
    assert.ok(!recovery.wire[0].past.includes(2));
  }
  await step(1, { throwHook: true, expected: [], reason: 'model_error' });
  await step(1, { rewrite: true, expected: [], reason: 'model_error' });
  await step(1);
  const over = await step(1, { responses: ['overflow'], expected: ['overflow'], reason: 'model_error' });
  assert.deepEqual(
    over.log.filter((e) => e.kind === 'decline').map((e) => e.reason),
    ['overflow'],
  );
  const recovered = await step(1);
  assert.ok(!recovered.wire[0].past.includes(2));
  await step(1, { responses: ['tool'], tool: 55000, expected: ['tool', 'answer'] });
  assert.ok(events().some((e) => e.kind === 'decline' && e.reason === 'threshold'));
  await step(1);
  const follow = await step(1, { responses: ['tool'], expected: ['tool', 'answer'], patch: true, steer: true });
  assert.ok(follow.wire[1].patch && follow.wire[1].steered && follow.wire[1].result);
  assert.deepEqual(follow.wire[1].ids, follow.wire[1].results);
  await step(1, { responses: ['retry'], expected: ['retry', 'answer'] });

  const oversized = await step(1, { responses: ['tool'], tool: 90000, expected: ['tool'], reason: 'model_error' });
  assert.ok(oversized.log.some((e) => e.kind === 'decline' && e.reason === 'threshold'));
  await step(1);
  await step(19000, { target: sibling });
  const peer = await step(19000, { target: sibling });
  assert.deepEqual(peer.wire[0].marks, range(seq - 1, seq));
  await step(1, { responses: ['ask'], expected: ['ask', 'answer'] });
  const { Asking } = await import(join(gridDir, 'questions/asking-contract.ts'));
  const questions = await client.get(Asking, { session }, ctx);
  for (let i = 0; i < 100 && !questions.open.value.length; i++) await delay(50);
  const { id, grid: targetGrid, left } = questions.open.value[0];
  const expected = { id, session, grid: targetGrid, left };
  const asked = events().length;
  await questions.answer({ id, expected, reply: { each: [{ picks: [], words: 'DECISION_42' }], all: '' } }, ctx);
  for (
    let i = 0;
    i < 150 &&
    !events()
      .slice(asked)
      .some((e) => e.kind === 'end');
    i++
  )
    await delay(50);
  assert.ok(calls.at(-1).decision);
  await step(1, { responses: ['assign'], expected: ['assign', 'answer'] });
  const assignmentTag = tag(seq);
  await step(1, { responses: ['second'], expected: ['second', 'answer'] });
  const laterTag = tag(seq);
  const assertBoth = (w) => {
    assert.ok(w.task && w.secondTask && w.decision && w.marks.includes(assignmentTag) && w.marks.includes(laterTag));
    assert.deepEqual(w.ids, w.results);
  };
  async function cutWhilePending() {
    const sentinel = seq + 1;
    for (let i = 0; i < 9; i++) assertBoth((await step(1, { padding: 5000 })).wire[0]);
    assert.ok(!calls.at(-1).past.includes(sentinel));
  }
  async function release(barrier) {
    const since = events().length;
    if (barrier === second) save('switch', JSON.stringify({ binding, throwHook: true }));
    const count = calls.length;
    barrier.resolve();
    await waitFor(() => events().slice(since).some((e) => e.kind === 'end' && e.session === session));
    if (barrier === second) {
      assert.ok(events().slice(since).some((e) => e.session === session && e.reason === 'model_error'));
      assert.equal(calls.length, count + 1); // worker only; failed Lead preparation
      assert.equal(calls.at(-1).kind, 'review');
      await step(1);
    }
    assertBoth(calls.at(-1));
  }
  await cutWhilePending();
  await release(second);
  assert.ok(calls.at(-1).secondReturn && !calls.at(-1).returned);
  await cutWhilePending();
  await release(review);
  assert.equal(calls.filter((w) => w.kind === 'review').length, 2);
  assert.ok(calls.at(-1).returned && calls.at(-1).secondReturn);
  for (let i = 0; i < 10; i++) {
    if (i === 7) await restart();
    const {
      wire: [w],
    } = await step(1, { padding: 5000 });
    assertBoth(w);
    assert.ok(w.returned && w.secondReturn);
    assert.deepEqual(w.ids, w.results);
  }
  assert.ok(!calls.at(-1).past.includes(seq - 9));
  await search(first);
  assert.ok(calls.every((w) => w.bytes <= 4 * 111616 && !w.summary && w.instruction));
  assert.ok(!(await (await feed()).entries({ limit: 100 }, ctx)).items.some((e) => e.head));
  // An enrolled session stays denied even if startup loses or changes settings.
  for (const bad of [undefined, { ...binding, session: stock }, { ...binding, scope: 'Home Ops' }]) {
    save('switch', JSON.stringify({ binding: bad }));
    await restart();
    await step(1, { binding: bad, expected: [], reason: 'aborted' });
    await step(1, { binding: bad, throwHook: true, expected: [], reason: 'model_error' });
  }
  save('switch', JSON.stringify({ binding }));
  await restart();
  await selectFor(altStock, alternate);
  await step(1, { target: altStock }); // positive control: alternate route really sends
  await selectFor(altStock, provider);
  const select = (id) => selectFor(session, id);
  await select(alternate);
  await step(1, { expected: [], reason: 'aborted' });
  await step(1, { throwHook: true, expected: [], reason: 'model_error' });
  await select(provider);
  console.log('PASS missing/rebound settings and alternate provider with and without hook fault');
  const endpoint = binding.endpoint;
  binding.endpoint = 'http://127.0.0.1:1/v1';
  save('switch', JSON.stringify({ binding }));
  await restart();
  await step(1, { expected: [], reason: 'aborted' });
  binding.endpoint = endpoint;
  binding.mode = 'paused';
  save('switch', JSON.stringify({ binding }));
  await restart();
  await step(1, { expected: [], reason: 'aborted' });
  binding.mode = 'rolling';
  save('switch', JSON.stringify({ binding }));
  await restart();
  const resumed = (await step(1)).wire[0];
  assertBoth(resumed);
  assert.ok(resumed.returned && resumed.secondReturn && resumed.restriction);
  console.log('PASS gated', calls.length);
  // Disposable negative control only: remove provider gate AND throw past the hook catch.
  const f = await feed();
  const before = calls.length;
  save('switch', JSON.stringify({ binding, throwHook: true, unguarded: true }));
  const since = events().length;
  await f.submit({ parts: ['CONTROL'], whenBusy: 'followUp', requestId: 'control' }, ctx);
  await waitFor(() =>
    events()
      .slice(since)
      .some((e) => e.kind === 'end'),
  );
  assert.equal(calls.length, before + 1);
  assert.ok(calls.at(-1).past.includes(2));
  console.log('PASS negative control: uncaught exception without gate exposed prefix');
  // Re-run the previous user-heavy comparison too. No owner text is disposable.
  binding.session = oldGuard;
  save('switch', JSON.stringify({ binding }));
  await restart();
  const heavy = [];
  for (const target of [oldStock, oldGuard]) {
    const series = [];
    for (let i = 1; i <= 8; i++) {
      const { wire: [w] } = await step(5000, { target, mark: tag(i) });
      assert.deepEqual(w.marks, range(1, i));
      series.push(w);
    }
    heavy.push(series);
  }
  for (const key of ['bytes', 'prompt_tokens']) {
    const [a, b] = heavy.map((series) => sum(series, key));
    assert.ok(Math.abs(a - b) < 2000);
    console.log('PASS owner-heavy 8', key, 'stock', a, 'guarded', b);
  }
  // Identical fresh prompts with an uncaught beforeRequest fault on both sides.
  binding.session = faultGuard;
  binding.scope = 'Personal Brand';
  save('switch', JSON.stringify({ binding }));
  await restart();
  await step(1, { target: faultStock, mark: 'RUN951', observerFault: true });
  await step(1, { target: faultGuard, mark: 'RUN951', throwHook: true, reason: 'model_error', expected: [] });
  console.log('PASS hook failure: stock 1 vs guarded 0');
  // Two fresh twins: the same oversized initial pin.
  // Dedicated guard installed for BigA only. BigB is genuinely unselected.
  binding.session = bigGuard;
  binding.scope = 'Home Ops';
  save('switch', JSON.stringify({ binding }));
  await restart();
  const large = { mark: 'RUN952' };
  const stockPin = await step(90000, { ...large, target: bigStock, largeStock: true });
  assert.ok(stockPin.wire[0].prompt_tokens > 128000);
  await restart();
  await step(90000, { ...large, target: bigGuard, expected: [], reason: 'model_error' });
  await step(1, { target: bigGuard, mark: 'RUN953', expected: [], reason: 'model_error' });
  console.log('PASS pin ordinary requests: stock 1 vs guarded 0; pinned follow-up withheld');
  console.log('PASS', calls.length, 'loopback requests');
}
try {
  await run();
} finally {
  review.resolve();
  second.resolve();
  await client?.close(ctx);
  await server?.close(ctx);
  loop.close();
  rmSync(temp, { recursive: true, force: true });
}
