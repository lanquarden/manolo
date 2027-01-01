import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { usage as readUsage } from './usage-proof/usage-server.ts';
const usage = (dir, owner, rows, now, guard, scope) => readUsage(dir, owner, rows, now, guard, scope, new URL('./usage-proof/usage-scan.ts', import.meta.url));
import { rank, report, DAY } from './usage-proof/usage.ts';

const now = Date.parse('2026-03-01T00:00Z');
const session = (row, parent) => ({ kind: 'pi.sessions.session', parent, row, name: 'PRIVATE' });
const project = row => ({ kind: 'pi.coding.project', row, name: 'Same' });
const response = (timestamp, overrides={}) => ({kind:'pi.assistant', model:[{
  timestamp, provider:'local', model:'small', content:'PRIVATE', stopReason:'stop',
  usage:{input:7,output:2,cacheRead:1,cacheWrite:3,totalTokens:13,cost:{total:0.02}}, ...overrides,
}]});
function home(t) {
  const dir = mkdtempSync(join(tmpdir(), 'usage-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  return dir;
}
function store(dir, id, entries) {
  const folder = join(dir,'workers',id);
  mkdirSync(folder,{recursive:true});
  const db = new DatabaseSync(join(folder,'store.sqlite'));
  db.exec('CREATE TABLE "pi.harness.durable:entries" (id INTEGER PRIMARY KEY,record TEXT)');
  for(const entry of entries) db.prepare('INSERT INTO "pi.harness.durable:entries"(record) VALUES (?)').run(JSON.stringify(entry));
  db.close();
}

test('terminal responses once across conversations; current IDs, not names; UTC range and reconciliation',async t=>{
  const dir=home(t);
  const rows=[project('a'),project('b'),session('one','a'),session('two','b'),session('two','b'),session('three','absent')];
  store(dir,'one',[
    response(now-89*DAY-1),response(now-89*DAY),response(now-1),response(now+1),
    response(now,{stopReason:'error'}),response(now,{stopReason:'deferred'}),
    response(now,{responseId:'retry'}),response(now,{responseId:'retry'}),
    {...response(now,{model:'child',stopReason:'toolUse'}),conversationId:9},
    {...response(now),kind:'pi.tool-result'}, {...response(now),kind:'pi.compaction'},
  ]);
  store(dir,'two',[response(now,{usage:{input:3,output:2,cost:{total:0.01,totalFromProvider:true}}})]);
  store(dir,'three',[response(now)]);
  const snapshot=await usage(dir,'owner',rows,now);
  assert.equal(snapshot.sessions,3);
  assert.equal(snapshot.skipped,4);
  assert.ok(!JSON.stringify(snapshot).includes('PRIVATE'));
  const {projects,totals,days}=report(snapshot,'2026-03-01','2026-03-01');
  assert.deepEqual(projects.map(p=>p.first.workspace),['a','','b']);
  assert.equal(projects[1].first.project,'Unattributed');
  assert.equal(totals.tokens,44);
  assert.equal(totals.requests,4);
  assert.equal(totals.billed,0.01);
  assert.equal(totals.estimated,0.06);
  assert.equal(totals.partialCache,1);
  assert.equal(totals.tokens,totals.input+totals.output+totals.cacheRead+totals.cacheWrite);
  assert.equal([...days.values()].reduce((a,b)=>a+b),44);
  assert.equal(projects.reduce((sum,p)=>sum+p.counts.tokens,0),44);
  for(const p of projects) for(const key of ['session','model']) {
    assert.equal(rank(p.rows,r=>r[key]).reduce((sum,g)=>sum+g.counts.tokens,0),p.counts.tokens);
  }
  assert.equal(report(snapshot,'2025-01-01','2026-02-28').totals.tokens,26);
});

test('missing or incompatible data is not free usage; no traversal or unselected stores',async t=>{
  const dir=home(t), other=home(t);
  store(other,'one',[response(now)]);
  store(dir,'unlisted',[response(now)]);
  symlinkSync(join(other,'workers','one'),join(dir,'workers','link'));
  store(dir,'one',[response(now,{usage:undefined}),response(now,{usage:{totalTokens:7}})]);
  const snapshot=await usage(dir,'owner',['one','link','../outside','missing'].map(id=>session(id,'p')),now);
  assert.equal(snapshot.missing,3);
  assert.equal(snapshot.unmetered,1);
  const [row]=snapshot.rows;
  assert.equal(row.tokens,7);
  assert.equal(row.requests,2);
  assert.equal(row.bills+row.estimates,0);
  assert.equal(report(snapshot,'2026-02-01','2026-02-28').projects.length,0);
});

test('served models override routing aliases; model changes across and within sessions reconcile', async t => {
  const dir = home(t);
  store(dir, 'first', [
    response(now, {model:'auto', responseModel:'alpha'}),
    response(now, {model:'auto', responseModel:'beta'}),
    response(now, {model:'legacy'}),
    response(now-1, {model:'auto', responseModel:'yesterday'}),
  ]);
  store(dir, 'second', [response(now, {model:'different-alias', responseModel:'alpha'})]);
  const snapshot = await usage(dir,'owner',[project('a'),project('b'),session('first','a'),session('second','b')],now);
  const {rows,totals,projects} = report(snapshot,'2026-03-01','2026-03-01');
  const models = rank(rows, r => r.model);
  assert.deepEqual(models.map(m => [m.first.model,m.counts.tokens,m.counts.reported]).sort(), [
    ['local / alpha',26,2], ['local / beta',13,1], ['local / legacy',13,0],
  ]);
  assert.equal(totals.reported,3);
  assert.equal(totals.tokens,52);
  assert.equal(rank(projects[0].rows, r => r.model).length,3);
});

test('extended Durable scan keeps strict scalar types, identifiers and composite attribution', async t => {
  const dir = home(t);
  const at = now - 1000;
  const valid = (overrides = {}) => ({
    kind: 'pi.assistant',
    model: [{
      timestamp: at, provider: 'local', model: 'alias', responseModel: 'served', responseId: 'r1',
      stopReason: 'stop', thinkingLevel: 'medium', providerThinkingLevel: 'provider-medium',
      durationMs: 100,
      usage: {
        input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18, reasoning: 2,
        cost: { total: 0.05, totalFromProvider: true },
      },
      ...overrides,
    }],
  });
  store(dir, 's', [
    valid({ responseId: 'a' }),
    valid({
      responseId: 'b', providerThinkingLevel: 'high', durationMs: 50,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, reasoning: 0,
        cost: { total: 0.01, totalFromProvider: true } },
    }),
    valid({ responseId: 'c', durationMs: 25 }),
    valid({ responseId: 'a' }),
    valid({ responseId: 'err', stopReason: 'error' }),
    valid({ responseId: 'ab', stopReason: 'aborted' }),
    valid({ responseId: 'def', stopReason: 'deferred' }),
    { kind: 'pi.compaction', model: [{ timestamp: at }] },
    valid({ responseId: 'strts', timestamp: String(at) }),
    valid({ responseId: 'objstop', stopReason: {} }),
    valid({
      responseId: 'unsafe', provider: 'https://evil.test/x', model: 'PRIVATE PROSE',
      responseModel: 'sk-live-secret123', providerThinkingLevel: 'high\u202e', thinkingLevel: 'low',
      usage: { input: 3, output: 1, totalTokens: 4, cost: { total: 9, totalFromProvider: 1 } },
    }),
  ]);
  const calls = [];
  const snapshot = await usage(dir, 'owner', [project('a'), session('s', 'a')], now, (value) => calls.push(value));
  assert.deepEqual(calls, [undefined, 's', 's']);
  assert.equal(snapshot.errors, 1);
  assert.equal(snapshot.aborted, 1);
  assert.equal(snapshot.deferred, 1);
  assert.equal(snapshot.compactions, 1);
  assert.equal(snapshot.duplicates, 1);
  assert.equal(snapshot.skipped, 6);
  assert.equal(snapshot.unmetered, 0);
  const exposed = JSON.stringify(snapshot);
  assert.ok(!exposed.includes('PRIVATE'));
  assert.ok(!exposed.includes('sk-live'));
  assert.ok(!exposed.includes('https://'));
  const rows = snapshot.rows;
  assert.equal(rows.length, 3);
  const medium = rows.find((row) => row.effort === 'provider-medium');
  assert.equal(medium.provider, 'local');
  assert.equal(medium.requested, 'alias');
  assert.equal(medium.served, 'served');
  assert.equal(medium.requestedEffort, 'medium');
  assert.equal(medium.model, 'local / served');
  assert.equal(medium.requests, 2);
  assert.equal(medium.tokens, 36);
  assert.equal(medium.reasoning, 4);
  assert.equal(medium.reasoningReports, 2);
  assert.equal(medium.elapsedMs, 125);
  assert.equal(medium.elapsedReports, 2);
  assert.equal(medium.billed, 0.1);
  assert.equal(medium.bills, 2);
  const high = rows.find((row) => row.effort === 'high');
  assert.equal(high.requestedEffort, 'medium');
  assert.equal(high.reasoning, 0);
  assert.equal(high.reasoningReports, 1);
  assert.equal(high.estimated, 0);
  assert.equal(high.billed, 0.01);
  const invalid = rows.find((row) => row.requestedEffort === 'low');
  assert.equal(invalid.effort, undefined);
  assert.equal(invalid.provider, undefined);
  assert.equal(invalid.requested, undefined);
  assert.equal(invalid.served, undefined);
  assert.equal(invalid.model, 'Unknown / Unknown');
  assert.equal(invalid.tokens, 4);
  assert.equal(invalid.billed, 0);
  assert.equal(invalid.bills, 0);
  assert.equal(invalid.estimated, 9);
  assert.equal(invalid.estimates, 1);
  assert.equal(invalid.partialCache, 1);
});

test('mailbox symlink is rejected and does not reclassify project usage', async t => {
  const dir = home(t), other = home(t);
  store(dir, 's', [response(now, { responseId: 'one' })]);
  const db = new DatabaseSync(join(other, 'manolo-tasks.sqlite'));
  db.exec('CREATE TABLE mailbox(owner TEXT PRIMARY KEY, workspace TEXT)');
  db.prepare('INSERT INTO mailbox(owner,workspace) VALUES (?,?)').run('owner', 'a');
  db.close();
  symlinkSync(join(other, 'manolo-tasks.sqlite'), join(dir, 'manolo-tasks.sqlite'));
  const snapshot = await usage(dir, 'owner', [project('a'), session('s', 'a')], now);
  assert.equal(snapshot.rows.length, 1);
  assert.equal(snapshot.rows[0].project, 'Same');
});

test('exact Kurowire receipt attribution enriches only its answer and stays in its composite row', async t => {
  const dir = home(t);
  const entries = join(dir, 'workers', 'builder');
  mkdirSync(entries, { recursive: true });
  const db = new DatabaseSync(join(entries, 'store.sqlite'));
  db.exec(`CREATE TABLE "pi.harness.durable:entries"(id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT, "record$v" INTEGER);
    CREATE TABLE "pi.harness.durable:submissions"(id INTEGER PRIMARY KEY, conversation_id INTEGER, request_id TEXT, status TEXT, record TEXT, "record$v" INTEGER)`);
  const put = (id, kind, role, data, extra = {}) => db.prepare(
    'INSERT INTO "pi.harness.durable:entries" VALUES (?,?,?,1)',
  ).run(id, 1, JSON.stringify({
    id, conversationId: 1, kind, data, model: [{ role, stopReason: 'stop', ...extra }],
  }));
  const usageFields = {
    timestamp: now, provider: 'local', model: 'small', responseId: 'answer-1',
    usage: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 6, cost: { total: 0.01 } },
  };
  const assignment = 'inputs:agent:lead:kurowire:abc12345';
  put(7, 'pi.harness.input', 'user', { author: { kind: 'agent', session: 'lead' } });
  put(11, 'pi.assistant', 'assistant', undefined, usageFields);
  put(12, 'pi.assistant', 'assistant', undefined, { ...usageFields, responseId: 'other-1' });
  db.prepare('INSERT INTO "pi.harness.durable:submissions" VALUES (?,?,?,?,?,1)').run(
    8, 1, assignment, 'done',
    JSON.stringify({ id: 8, conversationId: 1, requestId: assignment, type: 'input', status: 'done', entry: 7, answer: 11 }),
  );
  db.close();
  mkdirSync(join(dir, 'server'));
  const server = new DatabaseSync(join(dir, 'server', 'store.sqlite'));
  server.exec(`CREATE TABLE "manolo.kurowire.store:manolo.kurowire.tasks"(id TEXT PRIMARY KEY, grid TEXT, live INTEGER, delivered INTEGER, task TEXT, "task$v" INTEGER);
    CREATE TABLE "pi.things.store:pi.things.workspaces"(workspace TEXT PRIMARY KEY, kind TEXT, parent TEXT, private INTEGER, archived INTEGER);
    INSERT INTO "pi.things.store:pi.things.workspaces" VALUES ('lead','pi.sessions.session','p',1,0), ('builder','pi.sessions.session','p',1,0)`);
  server.prepare(`INSERT INTO "manolo.kurowire.store:manolo.kurowire.tasks" VALUES ('abc12345','g',0,1,?,1)`).run(
    JSON.stringify({ id: 'abc12345', from: 'lead', to: 'builder', state: 'done', batch: null, title: 'PRIVATE', result: 'SECRET' }),
  );
  server.close();
  const scope = { grids: new Map([['g', 'p']]), sessions: new Set(['lead', 'builder']) };
  const snapshot = await usage(dir, 'owner', [project('p'), session('builder', 'p')], now, undefined, scope);
  const linked = snapshot.rows.find((row) => row.task === 'Kurowire:task:abc12345');
  assert.ok(linked);
  assert.equal(linked.grid, 'Kurowire:grid:g');
  assert.equal(linked.agent, 'Kurowire:agent:builder');
  assert.equal(linked.trigger, 'Kurowire assignment');
  assert.equal(linked.activity, 'Task answer');
  assert.equal(linked.deliverable, 'Task receipt');
  assert.equal(linked.outcome, undefined);
  assert.equal(linked.requests, 1);
  assert.equal(snapshot.rows.length, 2);
  const unlinked = snapshot.rows.find((row) => row.task === undefined);
  assert.equal(unlinked.requests, 1);
  const exposed = JSON.stringify(snapshot);
  assert.ok(!exposed.includes('PRIVATE'));
  assert.ok(!exposed.includes('SECRET'));
});

test('observed effort and recorded requestedEffort are separate dimensions; absent is not Off', async t => {
  const dir = home(t);
  const at = now - 1000;
  const entry = (responseId, overrides = {}, usage = {}) => ({
    kind: 'pi.assistant',
    model: [{
      timestamp: at, provider: 'local', model: 'model', responseId, stopReason: 'stop',
      usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3,
        cost: { total: 0 }, ...usage },
      ...overrides,
    }],
  });
  store(dir, 's', [
    entry('r1', { providerThinkingLevel: 'high', thinkingLevel: 'medium' }, { reasoning: 2 }),
    entry('r2', { providerThinkingLevel: 'low', thinkingLevel: 'medium' }),
    entry('r3', { providerThinkingLevel: 'low', thinkingLevel: 'high' }),
    entry('r4', { thinkingLevel: 'medium' }),
    entry('r5', { providerThinkingLevel: 'high' }),
    entry('r6', { providerThinkingLevel: 7, thinkingLevel: {} }),
  ]);
  const snapshot = await usage(dir, 'owner', [project('a'), session('s', 'a')], now);
  assert.equal(snapshot.rows.length, 6);
  const find = (effort, requestedEffort) =>
    snapshot.rows.find((row) => row.effort === effort && row.requestedEffort === requestedEffort);
  const highMedium = find('high', 'medium');
  assert.ok(highMedium);
  assert.equal(highMedium.reasoning, 2);
  assert.ok(highMedium.reasoning <= highMedium.output);
  assert.ok(find('low', 'medium'));
  assert.ok(find('low', 'high'));
  const unknownObserved = find(undefined, 'medium');
  assert.ok(unknownObserved);
  assert.equal(unknownObserved.effort, undefined);
  assert.equal(unknownObserved.requestedEffort, 'medium');
  const unknownRequested = find('high', undefined);
  assert.ok(unknownRequested);
  assert.equal(unknownRequested.requestedEffort, undefined);
  const bothUnknown = find(undefined, undefined);
  assert.ok(bothUnknown);
  assert.equal(bothUnknown.effort, undefined);
  assert.equal(bothUnknown.requestedEffort, undefined);
  assert.equal(snapshot.rows.some((row) => row.effort === 'off' || row.requestedEffort === 'off'), false);
});

test('reasoning is accepted only as a bounded subset of accepted output', async t => {
  const dir = home(t);
  const at = now - 1000;
  const entry = (model, responseId, usage) => ({
    kind: 'pi.assistant',
    model: [{
      timestamp: at, provider: 'local', model, responseId, stopReason: 'stop',
      usage: { input: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 }, ...usage },
    }],
  });
  store(dir, 's', [
    entry('bad', 'r1', { output: 2, totalTokens: 3, reasoning: 5 }),
    entry('good', 'r2', { output: 2, totalTokens: 3, reasoning: 2 }),
    entry('no-output', 'r3', { totalTokens: 1, reasoning: 1 }),
  ]);
  const snapshot = await usage(dir, 'owner', [project('a'), session('s', 'a')], now);
  const bad = snapshot.rows.find((row) => row.model === 'local / bad');
  assert.equal(bad.output, 2);
  assert.equal(bad.reasoning, undefined);
  assert.equal(bad.reasoningReports, undefined);
  const good = snapshot.rows.find((row) => row.model === 'local / good');
  assert.equal(good.output, 2);
  assert.equal(good.reasoning, 2);
  assert.equal(good.reasoningReports, 1);
  assert.ok(good.reasoning <= good.output);
  const noOutput = snapshot.rows.find((row) => row.model === 'local / no-output');
  assert.equal(noOutput.output, 0);
  assert.equal(noOutput.tokens, 1);
  assert.equal(noOutput.reasoning, undefined);
  assert.equal(noOutput.reasoningReports, undefined);
});

test('Today assignments describe authorized sessions, never the trigger of an unrelated later turn', async t => {
  const dir = home(t), at = now - 1000;
  const sessions = [
    { id: 's-req', taskId: 'MAN-1', runId: '11111111-1111-4111-8111-111111111111', itemId: '', source: '' },
    { id: 's-sched', taskId: 'MAN-2', runId: '22222222-2222-4222-8222-222222222222', itemId: 'item-1' },
    { id: 's-plan', taskId: 'MAN-3', runId: '33333333-3333-4333-8333-333333333333', itemId: 'item-1', source: 'item:item-1' },
    { id: 's-prop', taskId: 'MAN-4', runId: '44444444-4444-4444-8444-444444444444', itemId: '', source: 'proposal:card-42' },
    { id: 's-invalid', taskId: 'MAN-6', runId: '66666666-6666-1666-8666-666666666666', itemId: '', source: '' },
    { id: 's-bad', taskId: 'MAN-5', runId: '55555555-5555-4555-8555-555555555555', itemId: 'item-1', source: 'item:item-2' },
  ];
  for (const item of sessions) {
    store(dir, item.id, [{
      kind: 'pi.assistant',
      model: [{
        timestamp: at, provider: 'local', model: 'small', responseId: `${item.id}-response`, stopReason: 'stop',
        usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3,
          cost: { total: 0.01 } },
      }],
    }, ...(item.id === 's-req' ? [
      { kind: 'pi.harness.input', model: [{ role: 'user', content: 'PRIVATE follow-up' }] },
      response(now, { model: 'later', responseId: 'later-response' }),
    ] : [])]);
  }
  const tasks = new DatabaseSync(join(dir, 'manolo-tasks.sqlite'));
  tasks.exec(`CREATE TABLE mailbox(owner TEXT PRIMARY KEY, workspace TEXT);
    CREATE TABLE queue_receipts (
      seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, requestId TEXT NOT NULL, fingerprint TEXT NOT NULL,
      runId TEXT, session TEXT, body TEXT,
      UNIQUE(owner,requestId), UNIQUE(owner,runId), UNIQUE(owner,session));
    CREATE TABLE task_moves (
      owner TEXT, session TEXT, runId TEXT, source TEXT, destination TEXT,
      done INTEGER DEFAULT 0, PRIMARY KEY(owner, session));
    CREATE TABLE build_plans (
      owner TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL,
      state TEXT NOT NULL, source TEXT, request TEXT NOT NULL, fingerprint TEXT NOT NULL,
      PRIMARY KEY(owner,id,revision), UNIQUE(owner,request));`);
  sessions.forEach((item, index) => {
    tasks.prepare(
      'INSERT INTO queue_receipts(seq,owner,requestId,fingerprint,runId,session,body) VALUES(?,?,?,?,?,?,?)',
    ).run(index + 1, 'owner', `request-${index + 1}`, '0'.repeat(64), item.runId, item.id, JSON.stringify({
      taskId: item.taskId, id: item.runId, itemId: item.itemId, title: 'PRIVATE', workspace: 'p',
      session: item.id, at, status: 'sent',
    }));
    if (item.source !== undefined && item.source !== null && Object.hasOwn(item, 'source')) {
      tasks.prepare(
        'INSERT INTO build_plans(owner,id,revision,body,state,source,request,fingerprint) VALUES(?,?,?,?,?,?,?,?)',
      ).run('owner', item.runId, 1, '{}', 'approved', item.source, `plan-${index + 1}`, '1'.repeat(64));
    }
  });
  tasks.close();
  const directory = [project('p'), ...sessions.map((item) => session(item.id, 'p'))];
  const withheld = await usage(dir, 'owner', directory, now);
  for (const row of withheld.rows) {
    assert.equal(row.assignment, undefined);
    assert.equal(row.assignmentSource, undefined);
    assert.equal(row.task, undefined);
    assert.equal(row.trigger, undefined);
    assert.equal(row.outcome, undefined);
  }
  const partial = await usage(dir, 'owner', directory, now, undefined,
    { grids: new Map(), sessions: new Set(['s-req']) });
  const partialRows = Object.fromEntries(partial.rows.map((row) => [row.session, row]));
  assert.equal(partialRows['s-req'].assignment, 'Today:task:MAN-1');
  assert.equal(partialRows['s-req'].assignmentSource, 'Today request');
  assert.equal(partialRows['s-sched'].assignment, undefined);
  assert.equal(partialRows['s-sched'].assignmentSource, undefined);
  const linked = await usage(dir, 'owner', directory, now, undefined,
    { grids: new Map(), sessions: new Set(sessions.map((item) => item.id)) });
  const rows = Object.fromEntries(linked.rows.map((row) => [row.session, row]));
  assert.equal(linked.rows.length, 7);
  const later = linked.rows.find(row => row.requested === 'later');
  assert.equal(later.assignment, 'Today:task:MAN-1');
  assert.equal(later.assignmentSource, 'Today request');
  assert.equal(later.requests, 1);
  assert.deepEqual(Object.fromEntries(Object.entries(rows).map(([key, row]) => [key, [row.assignment, row.assignmentSource]])), {
    's-req': ['Today:task:MAN-1', 'Today request'],
    's-sched': ['Today:task:MAN-2', 'Today schedule'],
    's-plan': ['Today:task:MAN-3', 'Today schedule'],
    's-prop': ['Today:task:MAN-4', 'Today proposal'],
    's-invalid': [undefined, undefined],
    's-bad': ['Today:task:MAN-5', undefined],
  });
  for (const row of linked.rows) {
    assert.equal(row.task, undefined);
    assert.equal(row.trigger, undefined);
    assert.equal(row.outcome, undefined);
    assert.equal(row.deliverable, undefined);
    assert.equal(row.activity, undefined);
  }
  assert.ok(!JSON.stringify(linked).includes('PRIVATE'));
});

test('presentation drops email, embedded keys and non-native requested effort without dropping usage', async t => {
  const dir = home(t);
  const unsafe = [
    'person@example.test', 'path/sk-live-PRIVATE', 'path/AKIAPRIVATE123456789',
    'router:AIzaPRIVATE123456789', 'path/ya29.PRIVATE', 'path/eyJabc.PRIVATE.signature',
    'path/ghp_PRIVATE', 'router:Bearer:PRIVATE', 'router:api_key:PRIVATE', 'high\n',
  ];
  store(dir, 's', unsafe.map(value => response(now, {
    provider: value, model: value, responseModel: value, providerThinkingLevel: value, thinkingLevel: 'PRIVATE',
  })));
  const snapshot = await usage(dir, 'owner', [{ ...project('p'), name: 'Team person@example.test' }, session('s', 'p')], now);
  assert.equal(snapshot.rows.length, 1);
  const [row] = snapshot.rows;
  assert.equal(row.requests, unsafe.length);
  assert.equal(row.project, 'Unknown');
  assert.equal(row.model, 'Unknown / Unknown');
  for (const key of ['provider', 'requested', 'served', 'effort', 'requestedEffort']) assert.equal(row[key], undefined);
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE|example\.test/);
});

test('requested effort admits only exact native ModelThinkingLevel values', async t => {
  const dir = home(t);
  const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  store(dir, 's', [...levels, 'HIGH', ' low ', 'provider-medium'].map(thinkingLevel => response(now, { thinkingLevel })));
  const { rows } = await usage(dir, 'owner', [session('s', 'p')], now);
  assert.deepEqual(new Set(rows.map(row => row.requestedEffort)), new Set([...levels, undefined]));
  assert.equal(rows.find(row => row.requestedEffort === undefined).requests, 3);
});

test('replay identity uses exact private provider and response strings, not presentation labels', async t => {
  const dir = home(t);
  const opaque = 'https://private.invalid/' + 'X'.repeat(200);
  const entry = (provider, responseId, model = 'kept') => response(now, { provider, responseId, model });
  store(dir, 's', [
    entry('a@example.test', 'private-id'), entry('b@example.test', 'private-id'),
    entry('local', opaque, 'discarded'), entry('local', opaque),
    entry('local', 'private-id'), entry('local', 'private-id '), entry(' local', 'private-id'),
  ]);
  const snapshot = await usage(dir, 'owner', [session('s', 'p')], now);
  assert.equal(snapshot.duplicates, 1);
  assert.equal(snapshot.rows.reduce((sum, row) => sum + row.requests, 0), 6);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-id|private\.invalid|example\.test|discarded|responseId/);
});

test('10k entries allow callbacks during the actual store read; no concurrent scans or partial overflow', async t => {
  const dir = home(t), rows = [session('s', 'p')];
  store(dir, 's', Array(10_000).fill(response(now)));
  let ticks = 0, armed = false;
  const beat = setInterval(() => { if (armed) ticks++; }, 5);
  t.after(() => clearInterval(beat));
  const pending = usage(dir, 'owner', rows, now, id => { if (id) armed = true; });
  const busy = usage(dir, 'owner', rows, now).then(() => false, () => true);
  const snapshot = await pending;
  assert.equal(snapshot.rows[0].requests, 10_000);
  assert.ok(ticks > 0, 'heartbeat blocked after session authorization');
  assert.ok(await busy);
  await assert.rejects(usage(dir, 'owner', rows, now, id => {
    if (id) throw Error('revoked');
  }), /revoked/);
  store(dir, 'wide', Array.from({length: 5001}, (_, i) => response(now, {model:`m${i}`})));
  await assert.rejects(usage(dir, 'owner', [session('wide', 'p')], now), /Usage unavailable/);
  assert.equal((await usage(dir, 'owner', [], now)).sessions, 0);
});

test('raw budget includes non-assistant records across sessions, not only the current window', async t => {
  const dir = home(t);
  store(dir, 's', [response(now)]);
  store(dir, 'bulk', []);
  const db = new DatabaseSync(join(dir, 'workers/bulk/store.sqlite'));
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100000)
    INSERT INTO "pi.harness.durable:entries"(record) SELECT '{}' FROM n`);
  db.close();
  await assert.rejects(usage(dir, 'owner', [session('s', 'p'), session('bulk', 'p')], now), /Usage unavailable/);
  await assert.rejects(usage(dir, 'owner', Array(10001).fill(session('s', 'p')), now), /Usage unavailable/);
});

test('reader enforces native per-connection limits; oversize SQLite rows are not partial successes', async t => {
  const { openUsageStore } = await import('./usage-proof/usage-db.ts');
  const dir = home(t);
  store(dir, 's', [response(now), response(now, { content: 'x'.repeat(4 * 1024 * 1024) })]);
  const db = openUsageStore(join(dir,'workers/s/store.sqlite'));
  try {
    assert.equal(db.limits.length, 4194304);
    assert.equal(db.limits.attach, 0);
    assert.equal(db.limits.vdbeOp, 100000);
    assert.equal(db.prepare('PRAGMA cache_size').get().cache_size, -2048);
    assert.equal(db.prepare('PRAGMA mmap_size').get().mmap_size, 0);
    assert.throws(() => db.prepare('SELECT zeroblob(4194305)').get(), {errcode:18});
    assert.throws(() => db.exec(`ATTACH ':memory:' AS other`));
    assert.throws(() => db.exec('CREATE TABLE forbidden(x)'));
  } finally { db.close(); }
  await assert.rejects(usage(dir, 'owner', [session('s', 'p')], now), /Usage unavailable/);
});

test('aggregate raw byte budget fails before parsing an oversized history', async t => {
  const dir = home(t);
  store(dir, 's', []);
  const db = new DatabaseSync(join(dir,'workers/s/store.sqlite'));
  // Avoid materializing 129 MiB on disk. A SQLite view generates these synthetic values.
  db.exec(`DROP TABLE "pi.harness.durable:entries";
    CREATE VIEW "pi.harness.durable:entries" AS
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<129)
    SELECT i AS id, zeroblob(1048576) AS record FROM n`);
  db.close();
  await assert.rejects(usage(dir, 'owner', [session('s', 'p')], now), /Usage unavailable/);
});

test('owner mailbox is Manolo; losing access after metadata prevents a worker read', async t => {
  const dir = home(t), rows = [project('p'), session('s', 'p')];
  store(dir, 's', [response(now)]);
  const tasks = new DatabaseSync(join(dir,'manolo-tasks.sqlite'));
  try {
    tasks.exec("CREATE TABLE mailbox(owner TEXT PRIMARY KEY, workspace TEXT); INSERT INTO mailbox VALUES ('owner','p')");
  } finally { tasks.close(); }
  assert.equal((await usage(dir, 'owner', rows, now)).rows[0].project, 'Manolo');
  let checks = 0;
  await assert.rejects(usage(dir, 'owner', rows, now, id => {
    if (id === 's' && ++checks === 2) throw Error('revoked before store open');
  }), /revoked before store open/);
  assert.equal(checks, 2);
});
