import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openReports } from './reports.mjs';

// Bare discovery never loads Roam or starts a server.
if (import.meta.main && process.argv[2] === 'compare') await run();

async function run() {
  assert.ok(process.env.HOME === process.env.TMPDIR && process.env.HOME?.startsWith('/tmp/ft.'), 'use run.mjs');
  const { BACKGROUND_CONTEXT: ctx } = await import('@earendil-works/pi-roam/v1');
  const { TEST_MODEL_PROVIDER, builtInPlugin, testHarness, testServer } = await import('@earendil-works/pi-roam/v1/testing');
  const { fauxAssistantMessage: answer, fauxToolCall } = await import('@earendil-works/pi-ai');
  if (process.env.TOKENIZER) {
    const manifest = join(process.env.TOKENIZER, 'node_modules/js-tiktoken/package.json');
    assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).version, '1.0.21');
  }
  const encoder = process.env.TOKENIZER ? createRequire(join(process.env.TOKENIZER, 'index.js'))('js-tiktoken').getEncoding('o200k_base') : null;
  const server = await testServer({ plugins: [TEST_MODEL_PROVIDER] }, ctx);
  const owner = Symbol('fixture owner');
  const roles = ['Investigator', 'Researcher'];
  const topics = roles.flatMap(role => [1, 2, 3].map(i => ({
    role, tag: 'TOPIC_' + role + '_' + i + '_END',
    report: { reportId: randomUUID(), status: i === 3 ? 'incomplete' : 'observed', scanned: 64, failures: i === 1 ? 0 : 1, gaps: i === 3,
      evidence: i === 1 ? [] : [randomUUID()], nextAction: ['no-action','review-evidence','review-coverage'][i - 1] },
  })));
  const brief = 'Use synthetic rows only. Return the closed report, never delegate or contact anyone.';
  const totals = {};
  const native = () => testHarness(server, { plugins: [builtInPlugin('subagents')], settings: 'agent thing' }, ctx);
  const call = code => answer([fauxToolCall('codemode', { code })], { stopReason: 'toolUse' });
  const api = 'tools.pi__subagents__tools__';
  function script(action, args) {
    return 'const r=await ' + api + action + '(' + JSON.stringify(args) + ');' +
      'return {r,agents:(await ' + api + 'list({})).agents.filter(a=>a.name===' + JSON.stringify(args.name ?? args.to) + ')}';
  }
  function result(h) {
    const r = h.results().at(-1);
    assert.ok(r && !r.isError, 'native operation failed');
    return JSON.parse(r.text.split('Output:\n').at(-1));
  }
  function restricted(c) {
    assert.ok(!c.tools?.length);
    for (const m of c.messages) {
      assert.ok(!m.toolsAdded?.length && !m.sections?.codemode);
      assert.notEqual(m.role, 'toolResult');
    }
  }
  function count(bucket, c) {
    const body = JSON.stringify(c);
    bucket.bytes += Buffer.byteLength(body);
    if (encoder) bucket.tokens += encoder.encode(body).length;
    bucket.calls++;
    return body;
  }
  function meter() { return { calls: 0, bytes: 0, ...(encoder ? { tokens: 0 } : {}) }; }

  async function compare(arm) {
    const h = await native();
    let enabled = true;
    const authorize = (actor, session) => enabled && actor === owner && session === h.session;
    const open = () => openReports(join(process.env.HOME, arm + '.sqlite'), authorize);
    let index = open();
    const counts = totals[arm] = { supervisor: meter(), worker: meter() };
    const records = [];
    try {
      for (const topic of topics) {
        const { role, tag, report } = topic;
        const prior = records.filter(r => r.role === role);
        const spawn = arm === 'fresh' || !prior.length;
        const name = role + (arm === 'fresh' ? prior.length + 1 : 1);

        const task = [role, brief, tag, ...Array.from({ length: 64 }, (_, n) =>
          'invented row ' + n + ' sample ' + (n * 17 % 31))].join('\n');
        const ref = index.reserve(owner, h.session, tag, task);
        const code = spawn ? script('spawn', { name, context: 'fresh', tools: [], task, wait: true }) :
          script('send', { to: name, message: task, wait: true });
        let isolated = false, verified = false;
        h.respond([
          c => {
            count(counts.supervisor, c);
            verified = c.messages.some(m => m.toolsAdded?.some(t => t.name === 'codemode'));
            return call(code);
          },
          c => {
            const body = count(counts.worker, c);
            restricted(c);
            isolated = c.messages.at(-1).content.some(part => part.text === task) && !body.includes('PRIVATE_ROOT') &&
              topics.every(other => other === topic || (
                body.includes(other.tag) === (!spawn && prior.some(p => p.tag === other.tag)) &&
                body.includes(other.report.reportId) === (!spawn && prior.some(p => p.tag === other.tag))));
            return answer(JSON.stringify(report));
          },
          c => { count(counts.supervisor, c); return answer('Recorded'); },
        ]);
        assert.equal((await h.ask('PRIVATE_ROOT dispatch ' + tag, ctx)).status, 'done');
        assert.ok(verified && isolated, 'provider boundary mismatch');
        const { r, agents } = result(h);
        assert.deepEqual(JSON.parse(r.text), report);
        const worker = agents.find(a => a.name === name);
        assert.deepEqual(worker.tools, []);
        assert.equal(worker.location, null);
        const conversation = worker.conversation;
        assert.equal(records.some(p => p.conversation === conversation), !spawn);
        if (!spawn) assert.equal(conversation, prior[0].conversation);
        await index.bind(owner, ref, conversation, h);
        assert.equal(index.read(owner, ref), null);
        records.push({ role, tag, ref, conversation, report });
        // Deliberately leave results unindexed while the next topic completes.
      }
      assert.equal(counts.worker.calls, topics.length);
      assert.equal(counts.supervisor.calls, topics.length * 2);
      index.close();
      await h.restart(ctx);
      index = open();
      assert.deepEqual(index.pending(owner, h.session).sort(), records.map(r => r.ref).sort());
      assert.throws(() => index.pending(Symbol('other'), h.session), /unavailable/);
      for (const { ref, report } of records.reverse()) {
        const matches = await index.search(owner, ref, h);
        assert.equal(matches.length, 1);
        await assert.rejects(index.search(Symbol('other'), ref, h), /unavailable/);
        assert.equal(index.read(owner, ref), null);
        await index.reconcile(owner, ref, h);
        await index.reconcile(owner, ref, h);
        assert.deepEqual(index.read(owner, ref), report);
        const verified = index.verify(owner, structuredClone(report));
        assert.deepEqual(verified, report);
        assert.ok(Object.isFrozen(verified) && Object.isFrozen(verified.evidence));
        assert.equal(index.verify(Symbol('other'), report), null);
        for (const patch of [{ reportId: randomUUID() }, { scanned: 200 }, { failures: 8 },
          { evidence: [randomUUID()] }, { nextAction: 'other' }, { gaps: !report.gaps },
          { status: 'invalid' }, { identity: 'other' }]) {
          assert.equal(index.verify(owner, { ...report, ...patch }), null);
        }
        assert.throws(() => index.read(Symbol('other'), ref), /unavailable/);
      }
      index.close(); index = open();
      assert.deepEqual(index.pending(owner, h.session), []);
      enabled = false;
      assert.equal(index.verify(owner, records[0].report), null);
      assert.throws(() => index.read(owner, records[0].ref), /unavailable/);
      enabled = true;
      for (const row of records) assert.deepEqual(index.read(owner, row.ref), row.report);
      assert.equal(h.errors.length, 0);
    } finally { index.close(); await h.close(ctx); }
  }
  try {
    await denied();
    await late();
    await compare('baseline');
    await compare('fresh');
    assert.ok(totals.fresh.worker.bytes < totals.baseline.worker.bytes);
    if (encoder) assert.ok(totals.fresh.worker.tokens < totals.baseline.worker.tokens);
    console.log(JSON.stringify(totals));
  } finally { await server.close(ctx); }

  async function late() {
    const h = await native();
    const release = Promise.withResolvers();
    const delivered = Promise.withResolvers();
    const path = join(process.env.HOME, 'pending.sqlite');
    const open = () => openReports(path, (actor, session) => actor === owner && session === h.session);
    let db = open();
    try {
      const [a, b] = topics;
      const taskFor = topic => [topic.role, brief, topic.tag].join('\n');
      const start = topic => call(script('spawn', { name: topic.tag, context: 'fresh', tools: [],
        task: taskFor(topic), wait: topic === b }));
      const refs = [a, b].map(t => db.reserve(owner, h.session, t.tag, taskFor(t)));
      const seen = [];
      const respond = async c => {
        const body = JSON.stringify(c);
        if (!body.includes('PRIVATE_ROOT')) {
          restricted(c);
          assert.notEqual(body.includes(a.tag), body.includes(b.tag));
          const topic = body.includes(a.tag) ? a : b;
          seen.push(topic.tag);
          if (topic === a) await release.promise;
          return answer(JSON.stringify(topic.report));
        }
        if (body.includes(a.report.reportId)) {
          delivered.resolve();
          return answer('Recorded late result');
        }
        const last = c.messages.at(-1);
        if (last.role === 'user') return start(JSON.stringify(last).includes('SECOND') ? b : a);
        return answer('Dispatched');
      };
      h.respond(Array(10).fill(respond));
      for (const [i, topic] of [a, b].entries()) {
        assert.equal((await h.ask('PRIVATE_ROOT ' + (i ? 'SECOND' : 'FIRST'), ctx)).status, 'done');
        const worker = result(h).agents.find(x => x.name === topic.tag);
        assert.deepEqual(worker.tools, []);
        await db.bind(owner, refs[i], worker.conversation, h);
      }
      await db.reconcile(owner, refs[1], h);
      assert.deepEqual(db.read(owner, refs[1]), b.report);
      assert.equal(db.read(owner, refs[0]), null);
      db.close(); db = open();
      assert.deepEqual(db.pending(owner, h.session), [refs[0]]);
      release.resolve();
      await delivered.promise;
      await (await h.harness(ctx)).durable.waitForIdle(ctx);
      await h.restart(ctx);
      await db.reconcile(owner, refs[0], h);
      assert.deepEqual(db.read(owner, refs[0]), a.report);
      assert.deepEqual(db.read(owner, refs[1]), b.report);
      assert.deepEqual(seen.sort(), [a.tag, b.tag].sort());
      assert.equal(h.errors.length, 0);
    } finally { release.resolve(); db.close(); await h.close(ctx); }
  }

  async function denied() {
    const h = await native();
    try {
      let rejected = false;
      h.respond([
        () => call(script('spawn', { name: 'Restricted', context: 'fresh', tools: [], task: brief, wait: true })),
        c => { restricted(c); return call('return 123456789'); },
        c => {
          const last = c.messages.at(-1);
          rejected = last.role === 'toolResult' && last.isError === true && !JSON.stringify(last).includes('123456789');
          return answer(JSON.stringify(topics[0].report));
        },
        () => answer('Recorded'),
      ]);
      await h.ask('PRIVATE_ROOT', ctx);
      assert.ok(rejected, 'forbidden Code Mode call must fail');
      assert.deepEqual(result(h).agents[0].tools, []);
    } finally { await h.close(ctx); }
  }
}
