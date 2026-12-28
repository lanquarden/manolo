import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Board } from './plugin/board.ts';

const main = { workspace: 'personal', session: 'primary', configured: true };
const proposal = {
  title: 'Plan',
  brief: 'Research options',
  project: '',
  provider: '',
  model: '',
  when: 0,
  repeat: 'once',
};
test('setup is single-use, cannot substitute another owner or agent, including after interrupted setup', (t) => {
  const db = new Board(':memory:');
  t.after(() => db.close());
  assert.ok(db.reserve('me'));
  assert.equal(db.read('me').state, 'incomplete');
  assert.equal(db.reserve('me'), false);
  assert.throws(() => db.forAgent('me', 'primary'));
  db.finish('me', main);
  assert.equal(db.read('me').session, 'primary');
  assert.throws(() => db.finish('me', { ...main, session: 'other' }));
  assert.throws(() => db.forAgent('other', 'primary'));
  assert.throws(() => db.forAgent('me', 'other'));
  db.forAgent('me', 'primary');
});
test('proposal belongs to one owner and is consumed at most once', (t) => {
  const db = new Board(':memory:');
  t.after(() => db.close());
  const { id } = db.propose('me', { ...proposal, proposalId: 'original' });
  assert.deepEqual(db.pending('me'), [{ ...proposal, id }]);
  assert.deepEqual(db.pending('other'), []);
  assert.throws(() => db.consume('other', id));
  db.consume('me', id);
  assert.throws(() => db.consume('me', id));
  assert.throws(() => db.propose('me', { ...proposal, proposalId: 'bad', title: 'abc\u202e' }));
});

test('linked reviews commit as a batch, isolate cards and survive restart and consumption', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'review-'));
  const file = join(dir, 'board.sqlite');
  let db = new Board(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.reserve('me');
  db.finish('me', main);
  const prepare = (request, card, batch = [proposal]) => db.prepare('me', main.session, request, card, batch);
  assert.throws(() => db.prepare('other', main.session, 'a', '1', [proposal]));
  assert.throws(() => db.prepare('me', 'wrong', 'a', '1', [proposal]));
  assert.throws(() => prepare('a', '1', [proposal, { ...proposal, brief: '' }]));
  assert.deepEqual(db.pending('me'), []);
  const ids = prepare('a', '1');
  const independent = prepare('b', '2');
  db.consume('me', ids[0]);
  db.close();
  db = new Board(file);
  assert.deepEqual(prepare('a', '1'), ids);
  assert.equal(prepare('a', 'foreign'), null);
  assert.deepEqual(db.pending('me').map((p) => p.id), independent);
});

test('direct proposal retries survive restart, capacity and consumption without reviving cards', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'direct-'));
  const file = join(dir, 'board.sqlite');
  let db = new Board(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const input = { ...proposal, proposalId: 'plan:1' };
  for (const proposalId of [undefined, '', 'not valid', 'a'.repeat(101)])
    assert.throws(() => db.propose('me', { ...proposal, proposalId }), /Invalid proposal ID/);
  const first = db.propose('me', input);
  db.close();
  db = new Board(file);
  assert.deepEqual(db.propose('me', input), first);
  assert.notEqual(db.propose('other', input).id, first.id);
  assert.throws(() => db.propose('me', { ...input, model: 'changed' }), /different handoff/);
  assert.deepEqual(db.pending('me'), [{ ...proposal, ...first }]);
  const add = (i) => db.propose('me', { ...proposal, proposalId: `more-${i}` });
  for (let i = 0; i < 11; i++) add(i);
  assert.throws(() => add(11), /Review pending/);
  assert.deepEqual(db.propose('me', input), first);
  db.consume('me', first.id);
  db.close();
  db = new Board(file);
  assert.deepEqual(db.propose('me', input), first);
  assert.throws(() => db.propose('me', { ...input, when: 1 }), /different handoff/);
  assert.equal(db.pending('me').length, 11);
  const last = add(11);
  assert.equal(db.pending('me').at(-1).id, last.id);
});

test('lost receipt write rolls back the card; concurrent retries through independent writers converge', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'proposal-race-'));
  const file = join(dir, 'board.sqlite');
  const db = new Board(file), sql = new DatabaseSync(file);
  t.after(() => { db.close(); sql.close(); rmSync(dir, {recursive:true,force:true}); });
  const input = {...proposal, proposalId:'race'};
  sql.exec(`CREATE TRIGGER fault BEFORE INSERT ON direct_reviews BEGIN SELECT RAISE(ABORT,'receipt fault'); END;`);
  assert.throws(() => db.propose('me', input), /receipt fault/);
  assert.deepEqual(db.pending('me'),[]);
  const receipts = () => sql.prepare('SELECT COUNT(*) AS n FROM direct_reviews').get().n;
  assert.equal(receipts(),0);
  sql.exec('DROP TRIGGER fault');
  const url = new URL('./plugin/board.ts', import.meta.url).href;
  const code = `import {parentPort,workerData} from 'node:worker_threads';
    import {Board} from '${url}';
    const db = new Board(workerData.file);
    parentPort.once('message', () => {
      const result = db.propose('me',workerData.input);
      db.close(); parentPort.postMessage(result);
    });
    parentPort.postMessage('ready');`;
  const workers = [1,2].map(() => new Worker(new URL('data:text/javascript,'+encodeURIComponent(code)),{workerData:{file,input}}));
  t.after(() => Promise.all(workers.map(w => w.terminate())));
  await Promise.all(workers.map(w => once(w,'message')));
  const results = Promise.all(workers.map(w => once(w,'message')));
  workers.forEach(w => w.postMessage('start'));
  const [[a],[b]] = await results;
  assert.deepEqual(a,b);
  assert.deepEqual(db.pending('me'),[{...proposal,...a}]);
  assert.equal(receipts(),1);
  for (const change of [{brief:'Different'},{project:'elsewhere'}])
    assert.throws(() => db.propose('me',{...input,...change}),/different handoff/);
});
