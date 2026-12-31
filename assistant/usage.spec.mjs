import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { usage } from './plugin/usage-server.ts';
import { rank, report, DAY } from './plugin/usage.ts';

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
  assert.deepEqual(calls, [undefined, 's']);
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
  assert.equal(high.reasoning, 0);
  assert.equal(high.reasoningReports, 1);
  assert.equal(high.estimated, 0);
  assert.equal(high.billed, 0.01);
  const invalid = rows.find((row) => row.effort === 'low');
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
