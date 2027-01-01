// A synthetic owner and issuer stay in this process. No real investigation or grant.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { createFixture } from '../scoped-request/fixture.mjs';
import { openReports } from './reports.mjs';

if (import.meta.main && process.argv[2] === 'joint') {
  const dir = mkdtempSync('/tmp/ft.');
  try {
    const child = spawnSync(process.execPath, ['--unhandled-rejections=strict', '--import',
      '@earendil-works/pi-roam/v1/testing/register', import.meta.filename, 'isolated'], {
      env: { HOME: dir, TMPDIR: dir, XDG_RUNTIME_DIR: dir, PATH: '/usr/bin:/bin' },
      timeout: 60000, stdio: 'inherit',
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 0);
  } finally { rmSync(dir, { recursive: true }); }
} else if (import.meta.main && process.argv[2] === 'isolated') await run();

// The native index is private, untrusted staging. Only the issuer-checked projection
// is committed to disk. A process restart without the independent pins denies reuse.
function coordinator(f, h, path) {
  const expected = new Map();
  const authorize = (actor, session) => actor === f.owner && session === h.session;
  let db = new DatabaseSync(path);
  db.exec(`CREATE TABLE reports(ref TEXT PRIMARY KEY, reportId TEXT NOT NULL UNIQUE,
    conversation TEXT UNIQUE, body TEXT) STRICT`);
  const lookup = ref => db.prepare('SELECT * FROM reports WHERE ref=?').get(ref);
  function canonical(actor, ref, copy) {
    const pin = expected.get(ref);
    if (!pin) return null;
    const report = f.verify(actor, copy);
    return report?.reportId === pin.reportId ? report : null;
  }
  function read(actor, ref) {
    if (actor !== f.owner || !expected.has(ref)) return null;
    const row = lookup(ref);
    if (!row?.body || row.reportId !== expected.get(ref).reportId) return null;
    return canonical(actor, ref, JSON.parse(row.body));
  }
  return {
    prepare(actor, tag) {
      const ticket = f.request(actor, f.scope);
      if (!ticket) return null;
      const report = f.use(actor, ticket);
      if (!report) return null;
      const task = ['Return only this synthetic report.', tag, JSON.stringify(report)].join('\n');
      // A refused worker must not occupy a sibling’s unique staging slot.
      const native = openReports(':memory:', authorize);
      const ref = native.reserve(actor, h.session, tag, task);
      db.prepare('INSERT INTO reports(ref, reportId) VALUES(?,?)').run(ref, report.reportId);
      expected.set(ref, { reportId: report.reportId, native });
      return { ref, report, tag, task, request: ticket.id };
    },
    async bind(ref, conversation) {
      await expected.get(ref).native.bind(f.owner, ref, conversation, h);
      assert.equal(db.prepare('UPDATE reports SET conversation=? WHERE ref=? AND conversation IS NULL')
        .run(String(conversation), ref).changes, 1);
    },
    async settle(ref) {
      const { native } = expected.get(ref);
      await native.reconcile(f.owner, ref, h);
      const report = canonical(f.owner, ref, native.read(f.owner, ref));
      if (!report) throw Error('issuer refused result');
      assert.equal(db.prepare(`UPDATE reports SET body=? WHERE ref=? AND reportId=?
        AND conversation IS NOT NULL AND body IS NULL`).run(JSON.stringify(report), ref, report.reportId).changes, 1);
    },
    pending: () => db.prepare('SELECT ref FROM reports WHERE body IS NULL').all().map(row => row.ref),
    reopen() { db.close(); db = new DatabaseSync(path); },
    close() { for (const { native } of expected.values()) native.close(); db.close(); },
    read,
    evidence(actor, ref, key) {
      const report = read(actor, ref);
      return report?.evidence.includes(key) ? f.evidence(actor, key) : null;
    },
  };
}

async function run() {
  const home = process.env.HOME;
  assert.ok(home === process.env.TMPDIR && home?.startsWith('/tmp/ft.'), 'use joint.mjs joint');
  const { BACKGROUND_CONTEXT: ctx } = await import('@earendil-works/pi-roam/v1');
  const { TEST_MODEL_PROVIDER, builtInPlugin, testHarness, testServer } = await import('@earendil-works/pi-roam/v1/testing');
  const { fauxAssistantMessage: answer, fauxToolCall } = await import('@earendil-works/pi-ai');
  const server = await testServer({ plugins: [TEST_MODEL_PROVIDER] }, ctx);
  try {
    for (const mode of ['reuse', 'empty', 'revoked']) await scenario(mode);
  } finally { await server.close(ctx); }

  async function scenario(mode) {
    const f = createFixture({ failure: mode !== 'empty', gaps: mode === 'revoked' });
    const h = await testHarness(server, { plugins: [builtInPlugin('subagents')], settings: 'agent thing' }, ctx);
    const path = join(home, mode + '.sqlite');
    const host = coordinator(f, h, path);
    const gate = Promise.withResolvers(), returned = Promise.withResolvers();
    try {
      assert.equal(host.prepare({}, 'Denied'), null);
      const a = host.prepare(f.owner, 'Alpha'), b = host.prepare(f.owner, 'Beta');
      assert.notEqual(a.report.reportId, b.report.reportId);
      for (const { report } of [a, b]) {
        assert.equal(report.failures, report.evidence.length);
        assert.equal(report.status, report.gaps ? 'incomplete' : 'observed');
        assert.equal(report.nextAction, report.gaps ? 'review-coverage' : report.failures ? 'review-evidence' : 'no-action');
      }
      assert.deepEqual(f.history(f.owner).map(row => row.request), [a.request, b.request]);
      if (mode === 'empty') {
        assert.deepEqual(a.report.evidence, []);
        assert.deepEqual({ ...a.report, reportId: b.report.reportId }, b.report);
      }
      // Wrong but authentic result: B's report arrives for A before B is indexed.
      // A UNIQUE constraint must not be what prevents this substitution.
      const tasks = [a, b].map(item => ({ name: item.tag, context: 'fresh', tools: [],
        task: item.task,
        wait: item === b || mode === 'empty' }));
      const seen = [];
      let released = false;
      async function respond(c) {
        const body = JSON.stringify(c);
        const last = c.messages.at(-1);
        if (body.includes('PRIVATE_ROOT')) {
          if (last.role === 'user' && JSON.stringify(last).includes('PRIVATE_ROOT')) {
            const task = tasks[Number(JSON.stringify(last).includes('SECOND'))];
            const code = `const r=await tools.pi__subagents__tools__spawn(${JSON.stringify(task)});` +
              `return (await tools.pi__subagents__tools__list({})).agents.find(a=>a.name===${JSON.stringify(task.name)})`;
            return answer([fauxToolCall('codemode', { code })], { stopReason: 'toolUse' });
          }
          if (released && JSON.stringify(last).includes(a.report.reportId)) returned.resolve();
          return answer('Recorded');
        }
        assert.ok(!c.tools?.length && c.messages.every(m => !m.toolsAdded?.length && !m.sections?.codemode));
        const i = tasks.findIndex(task => last.content.some(part => part.text === task.task));
        assert.ok(i >= 0);
        const other = i ? a : b;
        for (const privateValue of [a.request, b.request, a.ref, b.ref, other.report.reportId, other.tag,
          f.scope.agent, f.scope.operator, 'fixture-sign-in', 'fixture-owner']) assert.ok(!body.includes(privateValue));
        seen.push(i);
        if (!i && mode !== 'empty') await gate.promise;
        return answer(JSON.stringify(i || mode === 'empty' ? b.report : a.report));
      }
      h.respond(Array(12).fill(respond));
      const conversations = new Set();
      for (const [i, item] of [a, b].entries()) {
        assert.equal((await h.ask('PRIVATE_ROOT ' + (i ? 'SECOND' : 'FIRST'), ctx)).status, 'done');
        const result = h.results().at(-1);
        assert.ok(result && !result.isError);
        const worker = JSON.parse(result.text.split('Output:\n').at(-1));
        assert.equal(worker.name, item.tag);
        assert.deepEqual(worker.tools, []);
        assert.equal(worker.location, null);
        conversations.add(worker.conversation);
        await host.bind(item.ref, worker.conversation);
      }
      assert.equal(conversations.size, 2);
      if (mode === 'empty') await assert.rejects(host.settle(a.ref), /issuer refused result/);
      await host.settle(b.ref);
      host.reopen();
      assert.deepEqual(host.pending(), [a.ref]);
      assert.equal(host.read(f.owner, a.ref), null);
      assert.equal(host.read({}, b.ref), null);
      assert.equal(host.read(f.owner, b.ref), b.report);
      if (mode === 'empty') {
        assert.equal(host.evidence(f.owner, b.ref, b.report.reportId), null);
      } else {
        const [key] = b.report.evidence;
        assert.equal(host.evidence({}, b.ref, key), null);
        assert.equal(host.evidence(f.owner, b.ref, a.report.evidence[0]), null);
        assert.equal(host.evidence(f.owner, b.ref, key).kind, 'failure');
        if (mode === 'revoked') f.revoke(f.owner);
        released = true;
        gate.resolve();
        await returned.promise;
        await (await h.harness(ctx)).durable.waitForIdle(ctx);
        await h.restart(ctx);
        host.reopen();
        if (mode === 'revoked') {
          await assert.rejects(host.settle(a.ref), /issuer refused result/);
          assert.deepEqual(host.pending(), [a.ref]);
        } else {
          await host.settle(a.ref);
          assert.deepEqual(host.pending(), []);
          host.reopen();
          assert.equal(host.read(f.owner, a.ref), a.report);
          assert.equal(host.read(f.owner, b.ref), b.report);
          assert.equal(host.evidence(f.owner, a.ref, key), null);
          assert.equal(host.evidence(f.owner, a.ref, a.report.evidence[0]).kind, 'failure');
          // Rule out capacity exhaustion as the cause of denial after restoration.
          assert.ok(f.history(f.owner).length < 15);
          f.harness.live.role = 'other';
          f.harness.live.role = 'owner';
        }
        assert.equal(host.read(f.owner, a.ref), null);
        assert.equal(host.read(f.owner, b.ref), null);
        assert.equal(host.evidence(f.owner, b.ref, key), null);
        assert.equal(host.prepare(f.owner, 'Later'), null);
      }
      assert.deepEqual(seen.sort(), [0, 1]);
      assert.equal(h.errors.length, 0);
      console.log('PASS joint', mode);
    } finally { gate.resolve(); host.close(); await h.close(ctx); }
  }
}
