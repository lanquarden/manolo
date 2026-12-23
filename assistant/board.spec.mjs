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
  const { id } = db.propose('me', proposal);
  assert.deepEqual(db.pending('me'), [{ ...proposal, id }]);
  assert.deepEqual(db.pending('other'), []);
  assert.throws(() => db.consume('other', id));
  db.consume('me', id);
  assert.throws(() => db.consume('me', id));
  assert.throws(() => db.propose('me', { ...proposal, title: 'abc\u202e' }));
});
