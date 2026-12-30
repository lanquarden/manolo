// Opt-in integration test: real Roam admission, no real provider or home.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { BACKGROUND_CONTEXT as ctx, Workspace, withTicks } from '@earendil-works/pi-roam/v1';
import { AgentConversation, AgentKind, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import { SessionSearch } from '@earendil-works/pi-roam/v1/search';
// Analysis only: replay the immutable entry prefix through the pinned reader.
import { deriveContext } from '../../node_modules/@earendil-works/pi-durable/dist/harness/context.js';
import {
  estimateContext,
  selectCut,
} from '../../node_modules/@earendil-works/pi-durable/dist/harness/compaction.js';
import {
  owner,
  testServer,
  thingsStore,
  TEST_MODEL_PROVIDER,
  testModelProvider,
} from '@earendil-works/pi-roam/v1/testing';
process.umask(0o077);
for (const name of ['pi-roam', 'pi-durable', 'pi-ai'])
  assert.equal(JSON.parse(readFileSync(`node_modules/@earendil-works/${name}/package.json`)).version, '1.11.0');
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
  const summary = messages[0].content.includes('context summarization assistant');
  const payload = JSON.stringify(messages);
  const kind = summary
    ? scenario.failSummary
      ? 'failed-summary'
      : 'summary'
    : (scenario.responses?.shift() ?? 'answer');
  const text = summary ? 'SYNTHETIC_SUMMARY' : 'ANSWER';
  const tool = kind === 'tool';
  if (tool && scenario.steer) await scenario.steer();
  const delta = tool
    ? {
        role: 'assistant',
        tool_calls: [
          { index: 0, id: 'call_pair', type: 'function', function: { name: 'fixture_text', arguments: '{}' } },
        ],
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
    instruction: messages.some(
      (m) => ['system', 'developer'].includes(m.role) && m.content.includes('FIXED_INSTRUCTION'),
    ),
    steered: payload.includes('STEER_SENTINEL'),
    patch: payload.includes('UPDATED_INSTRUCTION'),
    hasSummary: payload.includes('SYNTHETIC_SUMMARY'),
    ids: messages.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? []),
    results: messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id),
    result: payload.includes('RESULT_END'),
    total: ['zero', 'missing', 'overflow', 'retry', 'failed-summary'].includes(kind) ? 0 : usage.total_tokens,
  });
  if (['retry', 'overflow', 'failed-summary'].includes(kind)) {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          message:
            kind === 'overflow'
              ? 'Your input exceeds the context window of this model'
              : kind === 'retry'
                ? 'Rate limit exceeded'
                : 'Synthetic invalid input',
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
  packet(
    [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }],
    kind === 'missing'
      ? undefined
      : kind === 'zero'
        ? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
        : usage,
  );
  res.end('data: [DONE]\n\n');
});
loop.listen(0, '127.0.0.1');
await once(loop, 'listening');
try {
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
  writeFileSync(
    join(dir, 'worker.ts'),
    readFileSync(new URL('./worker.ts', import.meta.url), 'utf8')
      .replace('TRIAL_DIRECTORY', () => JSON.stringify(temp))
      .replace('TRIAL_URL', () => JSON.stringify(url)),
  );
  const gridDir = dirname(fileURLToPath(import.meta.resolve('kurowire/contract')));
  const { GridKind } = await import('kurowire/contract');
  server = await testServer({ plugins: [gridDir], shipped: [dir], dataDir: file('d') }, ctx);
  const by = await owner(server, ctx);
  let store = await thingsStore(server.host, ctx);
  client = await server.client(by, ctx);
  const root = withTicks(await client.get(Workspace, { workspace: store.pi }, ctx), 'make');
  const { workspace } = await root.makeWorkspace(
    { kind: 'pi.coding.project', name: 'Offline', input: { folder: temp, private: true } },
    ctx,
  );
  const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make');
  const provider = await testModelProvider(server, { workspace, by }, ctx);
  const agents = [];
  for (const name of [
    'control',
    'hook',
    'worker',
    'overflow',
    'jump',
    'smaller',
    'oversize',
    'noUsage',
    'switch',
    'background',
    'protected',
    'steer',
    'summaryFailure',
  ]) {
    const { thing } = await project.makeThing({ kind: GridKind.name, name: 'Grid', input: {} }, ctx);
    const grid = withTicks(await client.get(GridKind.contract, { workspace, thing }, ctx), 'edit');
    const { id } = await grid.addAgent(
      { name: 'Lead', model: { provider, model: 'faux-1', thinking: 'off' } },
      ctx,
    );
    await grid.updateAgent({ id, operator: name !== 'worker' }, ctx);

    agents.push({ name, id });
  }
  let session,
    seq,
    lead,
    label,
    heads,
    start,
    consumed = 0;
  function choose(name) {
    session = agents.find((a) => a.name === name).id;
    if (name !== 'worker') lead = name === 'control' ? undefined : session;
    seq = 0;
    heads = 0;
    start = 0;
    label = name;
  }
  async function restart() {
    await client.close(ctx);
    server = await server.restart(ctx);
    client = await server.client(by, ctx);
    store = await thingsStore(server.host, ctx);
  }
  async function change(model) {
    const agent = (await store.placesIn(session, ctx)).find((r) => r.kind === AgentKind.name);
    const config = withTicks(
      await client.get(AgentKind.contract, { workspace: session, thing: agent.thing }, ctx),
      'configure',
    );
    await config.setModel({ conversation: ROOT_MAIN, model: { provider, model, thinking: 'off' } }, ctx);
  }
  async function search(id) {
    const search = await client.get(SessionSearch, {}, ctx);
    for (let i = 0; i < 100; i++) {
      const hits = await search.search({ query: 'RUN001', limit: 100 }, ctx);
      if (hits.some((h) => h.session === session && h.entry === id)) {
        const row = (await (await feed()).entries({ minEntry: id, maxEntry: id, limit: 1 }, ctx)).items[0];
        assert.ok(JSON.stringify(row.model).includes('RUN001'));
        return;
      }
      await delay(50);
    }
    throw Error('missing history hit');
  }
  const feed = async () =>
    withTicks(await client.get(AgentConversation, { session, conversation: ROOT_MAIN }, ctx), 'send');
  async function step(n, options = {}) {
    const mark = tag(++seq);
    assert.equal(consumed, calls.length);
    const expected = [...(options.responses ?? [])];
    if (!options.failSummary && !['missing', 'zero'].includes(expected.at(-1))) expected.push('answer');
    const index = events().length,
      from = calls.length;
    // A background response can race the answer. Wait for its actual head,
    // not merely the idle state. No synthetic hooks decide compaction.
    scenario = options;
    save('switch', JSON.stringify({ enabled: lead, ...options }));
    const f = await feed();
    if (options.steer)
      scenario.steer = () => f.submit({ parts: ['STEER_SENTINEL'], requestId: 'steer', whenBusy: 'steer' }, ctx);
    await f.submit({ parts: [mark + ' story'.repeat(n)], requestId: mark, whenBusy: 'followUp' }, ctx);
    let rows, log;
    for (let i = 0; i < 500; i++) {
      log = events().slice(index);
      if (log.some((e) => e.kind === 'end')) {
        rows = [];
        let page;
        do {
          page = await f.entries({ limit: 100, order: 'ascending', minEntry: (rows.at(-1)?.id ?? 0) + 1 }, ctx);
          rows.push(...page.items);
        } while (page.more);
        if (
          rows.filter((e) => e.head).length ===
          heads + (options.failSummary ? 0 : log.filter((e) => e.kind === 'compact').length)
        )
          break;
      }
      await delay(50);
    }
    assert.ok(rows, 'run did not settle');
    const wire = calls.slice(from);
    consumed = calls.length;
    const attempts = log.filter((e) => e.kind === 'attempt'),
      compactions = log.filter((e) => e.kind === 'compact');
    const ordinary = wire.filter((w) => !w.summary),
      summaries = wire.filter((w) => w.summary);
    const placed = rows.filter((r) => r.head).slice(heads);
    assert.equal(placed.length, options.failSummary ? 0 : compactions.length);
    assert.equal(summaries.length, compactions.length);
    assert.equal(attempts.length, expected.length);
    assert.deepEqual(
      ordinary.map((w) => w.kind),
      expected,
    );
    assert.ok(!log.some((e) => e.kind === 'error'));
    assert.equal(log.filter((e) => e.kind === 'end').length, 1);
    const end = log.find((e) => e.kind === 'end');
    assert.equal(end.outcome, options.failSummary ? 'unanswered' : 'answered');
    if (options.failSummary) assert.equal(end.reason, 'model_error');
    assert.deepEqual(
      log.filter((e) => e.kind === 'usage').map((e) => e.total),
      ordinary.map((w) => w.total),
    );
    const stored = rows.filter((r) => r.id >= end.first && r.kind === 'pi.assistant').flatMap((r) => r.model);
    assert.deepEqual(
      stored.map((m) => m.usage.totalTokens),
      ordinary.map((w) => w.total),
    );
    for (const [i, w] of ordinary.entries()) {
      const usage = stored[i].usage;
      assert.equal(usage.input + usage.cacheRead + usage.cacheWrite, w.total ? w.prompt_tokens : 0);
      assert.equal(usage.output, w.total ? w.total - w.prompt_tokens : 0);
      const e = attempts[i];
      assert.equal(e.enabled, session === lead);
      assert.equal(e.window, w.model === 'faux-1' ? 128000 : 65536);
      assert.equal(e.reserve, 16384);
      assert.ok(w.instruction && w.tools.includes('fixture_text'));
      assert.deepEqual(w.ids, w.results);
      if (label !== 'oversize' || !i) assert.ok(w.marks.includes(mark));
      if (!e.enabled) {
        assert.equal(e.start, undefined);
        continue;
      }
      assert.equal(e.prior, start);
      if (e.fallback) {
        assert.ok(e.fallback === 'native' ? w.hasSummary : options.fault);
        continue;
      }
      assert.ok(e.start >= start && e.start <= e.first);
      assert.equal(e.high, (e.window - e.reserve) / 2);
      assert.equal(e.low, Math.floor((e.window - e.reserve) / 10));
      if (e.start > start) {
        assert.ok(e.before >= e.high);
        assert.ok(e.after <= e.low || e.start === e.first);
      }
      start = e.start;
      const wanted = rows
        .filter((r) => r.id >= start && r.id <= e.tail)
        .flatMap((r) => marks(JSON.stringify(r.model ?? [])));
      assert.deepEqual(w.marks, wanted);
    }
    for (const [i, c] of compactions.entries()) {
      if (!options.failSummary) {
        assert.equal(placed[i].head, c.firstKept);
        assert.equal(placed[i].data.reason, c.reason);
      }
      assert.deepEqual(summaries[i].marks, c.source);
      assert.ok(c.source.length > 0);
      if (c.reason === 'threshold' && c.blocking && !options.failSummary)
        assert.ok(wire.indexOf(summaries[i]) < wire.indexOf(ordinary.at(-1)));
    }
    if (options.lookup)
      assert.deepEqual(
        log.find((e) => e.kind === 'search'),
        { kind: 'search', found: true, read: true },
      );
    for (const e of log.filter((e) => e.tail)) {
      const history = rows.filter((r) => r.id <= e.tail);
      const head = history.findLast((r) => r.head);
      const view = await deriveContext(
        {
          scanEntries: async (q) => ({
            items: history.filter((r) => !q.minEntryId || r.id >= q.minEntryId).reverse(),
          }),
        },
        1,
        { head, tail: e.tail },
        ctx,
      );
      e.native = estimateContext(view, []);
      e.cut = selectCut(view, 20000) !== undefined;
    }
    heads = rows?.filter((r) => r.head).length;
    console.log(
      label,
      mark,
      JSON.stringify({
        log,
        wire: wire.map(({ tools, ...call }) => ({ ...call, tool: tools?.includes('fixture_text') })),
        heads: rows?.filter((r) => r.head).map((r) => r.head),
      }),
    );
    return { wire, attempts, compactions, ordinary, summaries, placed };
  }
  // Same 21 inputs, no errors or provider intervention. Separate workers,
  // same model, same observer, same idle restart after ten completed runs.
  const controls = [];
  for (const arm of ['control', 'hook']) {
    choose(arm);
    const lengths = [
      ...Array(6).fill(5000),
      1000,
      1000,
      ...Array(5).fill(5000),
      2900,
      1000,
      1000,
      ...Array(5).fill(5000),
    ];
    let first;
    const cuts = [];
    for (const [i, n] of lengths.entries()) {
      if (i === 10) await restart();
      const {
        ordinary: [w],
        attempts: [a],
        compactions,
      } = await step(n, { lookup: i === 20 ? first : undefined });
      first ??= a.first;
      if (arm === 'control') {
        controls.push(w.prompt_tokens);
        assert.deepEqual(w.marks, range(i < 11 ? 1 : i < 20 ? 9 : 18, i + 1));
        if (compactions.length) {
          const [c] = compactions;
          assert.deepEqual(c.source, i === 10 ? range(1, 8) : range(9, 17));
          assert.equal(c.reason, 'threshold');
          assert.equal(c.blocking, false);
          assert.ok(c.cut && c.native > 78848 && c.native <= 111616);
        }
      } else {
        assert.deepEqual(w.marks, range(i < 7 ? 1 : i < 15 ? 7 : 15, i + 1));
        if (i < 7) assert.ok(Math.abs(controls[i] - w.prompt_tokens) < 40);
        if (a.start > a.prior) {
          cuts.push(i + 1);
          assert.ok(a.after <= a.low);
          assert.deepEqual(w.marks, range(i, i + 1));
        }
        if (i >= 7) assert.ok(!w.marks.includes('RUN001'));
      }
    }
    assert.deepEqual(cuts, arm === 'hook' ? [8, 16] : []);
    assert.equal(heads, arm === 'hook' ? 0 : 2);
    await search(first);
  }
  // From here on, adversarial probes, NOT part of the paired comparison.
  const tool = await step(1, { responses: ['tool'], patch: true });
  assert.deepEqual(tool.ordinary[1].ids, ['call_pair']);
  assert.ok(tool.ordinary.every((w) => w.patch) && tool.ordinary[1].result);
  const retry = await step(1, { responses: ['retry'] });
  assert.deepEqual(
    retry.attempts.map((a) => a.attempt),
    [1, 2],
  );
  assert.deepEqual(retry.ordinary[0].marks, range(15, 23));
  assert.deepEqual(retry.ordinary[1].marks, range(15, 23));
  const failed = await step(1, { fault: true });
  assert.deepEqual(failed.ordinary[0].marks, range(1, 24));
  assert.ok(failed.ordinary[0].prompt_tokens > 128000);
  const following = await step(1);
  assert.ok(following.compactions[0].blocking && following.summaries[0].marks.includes('RUN001'));
  choose('worker');
  await step(19000);
  assert.deepEqual((await step(19000)).ordinary[0].marks, range(1, 2));
  choose('overflow');
  await step(10500);
  await step(10500);
  await step(10500);
  const over = await step(1000, { responses: ['overflow'] });
  assert.ok(over.attempts[0].native < 78848 && over.attempts[0].cut);
  assert.equal(over.compactions[0].reason, 'overflow');
  assert.ok(over.compactions[0].blocking);
  assert.deepEqual(
    over.wire.map((w) => w.kind),
    ['overflow', 'summary', 'answer'],
  );
  assert.deepEqual(
    over.wire.map((w) => w.marks),
    [['RUN004'], ['RUN001'], range(2, 4)],
  );
  assert.equal(over.attempts[1].fallback, 'native');
  assert.deepEqual((await step(1)).ordinary[0].marks, range(2, 5));
  choose('jump');
  await step(11000);
  await step(11000);
  const jump = await step(60000);
  assert.ok(jump.compactions[0].blocking && jump.compactions[0].native > 111616);
  assert.deepEqual(
    jump.wire.map((w) => w.kind),
    ['summary', 'answer'],
  );
  choose('smaller');
  await step(15500);
  const prior = await step(15500);
  await change('faux-thinking');
  const small = await step(1);
  assert.ok(
    prior.ordinary[0].total > 49152 && small.compactions[0].native > 49152 && small.compactions[0].blocking,
  );
  assert.equal(small.attempts[0].window, 65536);
  assert.ok(small.compactions[0].native - prior.ordinary[0].total < 1000);
  assert.deepEqual(small.summaries[0].marks, ['RUN001']);
  choose('oversize');
  await step(100);
  const huge = await step(1, { responses: ['tool'], tool: 90000 });
  assert.deepEqual(huge.summaries[0].marks, range(1, 2));
  assert.ok(huge.compactions[0].blocking);
  assert.deepEqual(huge.ordinary[1].marks, []);
  assert.deepEqual(huge.ordinary[1].ids, ['call_pair']);
  assert.ok(huge.ordinary[1].result && huge.ordinary[1].prompt_tokens > 128000);
  choose('switch');
  await step(10500);
  await step(10500);
  await step(10500);
  await step(1000);
  await change('faux-thinking');
  const narrow = await step(100);
  assert.equal(narrow.attempts[0].window, 65536);
  assert.deepEqual(narrow.ordinary[0].marks, range(4, 5));
  await change('faux-1');
  const wide = await step(100);
  assert.equal(wide.attempts[0].window, 128000);
  assert.deepEqual(wide.ordinary[0].marks, range(4, 6));
  choose('background');
  await step(11000);
  await step(11000);
  const bg = await step(26000);
  assert.equal(bg.compactions[0].blocking, false);
  assert.ok(bg.compactions[0].native > 78848);
  assert.deepEqual(bg.summaries[0].marks, range(1, 2));
  assert.deepEqual(bg.ordinary[0].marks, ['RUN003']);
  assert.equal((await step(1)).attempts[0].fallback, 'native');
  choose('protected');
  const current = await step(90000);
  assert.equal(current.attempts[0].cut, false);
  assert.ok(current.ordinary[0].prompt_tokens > 128000);
  assert.equal(current.ordinary[0].cap, 1);
  choose('noUsage');
  await step(10000, { responses: ['missing'] });
  await step(10000, { responses: ['zero'] });
  await step(10000);
  await step(10000, { responses: ['missing'] });
  const missing = await step(100);
  assert.ok(missing.attempts[0].native > 65000 && missing.ordinary[0].prompt_tokens < 25000);
  choose('steer');
  await step(10500);
  await step(10500);
  await step(10500);
  const steered = await step(1, { responses: ['tool'], tool: 1500, steer: true });
  assert.equal(steered.attempts[0].first, steered.attempts[1].first);
  assert.equal(steered.attempts[0].start, 0);
  assert.ok(steered.attempts[1].start > 0);
  assert.deepEqual(steered.ordinary[1].marks, ['RUN004']);
  assert.ok(steered.ordinary[1].steered && steered.ordinary[1].result);
  assert.deepEqual(steered.ordinary[1].ids, ['call_pair']);
  choose('summaryFailure');
  await step(11000);
  await step(11000);
  const refused = await step(60000, { failSummary: true });
  assert.deepEqual(
    refused.wire.map((w) => w.kind),
    ['failed-summary'],
  );
  assert.equal(refused.placed.length, 0);
  await client.close(ctx);
  client = undefined;
  await server.close(ctx);
  server = undefined;
  assert.equal(consumed, calls.length);
  assert.equal(calls.length, 97);
  console.log('PASS', calls.length, 'loopback requests');
} finally {
  await client?.close(ctx);
  await server?.close(ctx);
  loop.close();
  rmSync(temp, { recursive: true, force: true });
}
