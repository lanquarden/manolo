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
