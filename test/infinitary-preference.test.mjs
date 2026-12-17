import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openPreference } from '../pilots/infinitary/preference.mjs';

const id = 'a'.repeat(64), anotherId = 'b'.repeat(64);
const choices = ['2030-01-12', '2030-01-26'];
const alice = { user: 'alice', agent: 'dm-a' }, bob = { user: 'bob', agent: 'dm-b' };
const authenticate = async owner => ({ alice, bob })[owner];
const bodyFor = ({ id, revision, choices }, index = 0) => ({ id, revision, choice: choices[index] });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'preference207-'));
  const handles = [];
  t.after(async () => {
    for (const handle of handles) handle.close();
    await rm(root, { force: true, recursive: true });
  });
  const open = options => {
    const handle = openPreference({ root, authenticate, ...options });
    handles.push(handle);
    return handle;
  };
  return { root, open };
}

test('preference is a closed offer to a fresh authenticated Alice/dm-a, not a room or name assertion', async t => {
  const { open } = await fixture(t);
  let authenticateAs = authenticate;
  const seen = [];
  const pref = open({ authenticate: async name => { seen.push(name); return authenticateAs(name); } });
  assert.equal(await pref.offer('alice'), undefined);
  for (const invalid of [[], [...choices].reverse(), [choices[0], choices[0]], ['2030-02-02']]) {
    assert.throws(() => pref.publish(id, invalid));
  }
  assert.throws(() => pref.publish(id + '\n', choices));
  const revision = pref.publish(id, choices);
  assert.match(revision, /^[a-f0-9]{64}$/);
  assert.equal(pref.publish(id, choices), revision);
  assert.throws(() => pref.publish(id, [choices[0]]));
  assert.throws(() => pref.publish(anotherId, choices));
  const offer = await pref.offer('alice');
  assert.deepEqual(offer, { id, revision, choices });
  const body = bodyFor(offer);
  for (const role of ['bob', 'family', 'telegram:101', undefined, { user: 'alice', agent: 'dm-a' }]) {
    assert.equal(await pref.offer(role), undefined);
    assert.equal(await pref.answer(role, body), undefined);
  }
  assert.ok(seen.includes('bob'), 'the selected personal credential must be authenticated, not replaced by Alice');
  authenticateAs = async () => ({ ...alice, agent: 'family' });
  assert.equal(await pref.offer('alice'), undefined);
  assert.equal(await pref.answer('alice', body), undefined);
  authenticateAs = async () => alice;
  assert.equal(await pref.answer('bob', body), undefined);
  authenticateAs = async () => undefined;
  assert.equal(await pref.answer('alice', body), undefined);
  authenticateAs = authenticate;
  for (const invalid of [null, [], { ...body, revision: anotherId }, { ...body, id: anotherId },
    { ...body, choice: '2030-01-05' }, { ...body, private: 'synthetic' }, { ...body, user: 'alice' },
    { ...body, [Symbol('extra')]: true }, Object.create(body)]) {
    assert.equal(await pref.answer('alice', invalid), undefined);
  }
  offer.choices.splice(0, 2);
  assert.deepEqual(await pref.offer('alice'), { id, revision, choices });
  assert.deepEqual(await pref.answer('alice', body), body);
});

test('competing handles persist one first-valid authenticated receipt and replay only an identical request', async t => {
  const { root, open } = await fixture(t);
  const one = open(), two = open();
  one.publish(id, choices);
  const offer = await two.offer('alice');
  const bodies = [bodyFor(offer), bodyFor(offer, 1)];
  const results = await Promise.all([one.answer('alice', bodies[0]), two.answer('alice', bodies[1])]);
  const wins = results.filter(Boolean);
  assert.equal(wins.length, 1);
  const winner = wins[0], loser = bodies.find(body => body.choice !== winner.choice);
  assert.deepEqual(winner, bodies.find(body => body.choice === winner.choice));
  one.close();
  two.close();
  const reopened = open();
  assert.deepEqual(await reopened.answer('alice', winner), winner);
  assert.equal(await reopened.answer('alice', loser), undefined);
  assert.equal(await open({ revoked: true }).offer('alice'), undefined);
  assert.equal(await open({ revoked: true }).answer('alice', winner), undefined);
  assert.equal(await open({ authenticate: async () => undefined }).answer('alice', winner), undefined);
  const db = new DatabaseSync(join(root, 'pilot207-preference.sqlite'), { readOnly: true });
  try {
    assert.deepEqual({ ...db.prepare('SELECT id, revision, choice, actor, agent FROM pilot207_preference').get() },
      { ...winner, actor: 'alice', agent: 'dm-a' });
  } finally { db.close(); }
});

test('body and published revision are rechecked after asynchronous authentication', async t => {
  const { root, open } = await fixture(t);
  const normal = open();
  normal.publish(id, choices);
  const body = bodyFor(await normal.offer('alice'));
  const changing = open({ authenticate: async () => { body.choice = choices[1]; return alice; } });
  assert.equal(await changing.answer('alice', body), undefined);
  assert.deepEqual(await normal.answer('alice', body), body, 'mutated request did not commit its original choice');

  const db = new DatabaseSync(join(root, 'pilot207-preference.sqlite'));
  t.after(() => db.close());
  const corrupting = open({ authenticate: async () => {
    db.prepare('UPDATE pilot207_preference SET choices = ?').run(JSON.stringify([choices[1]]));
    return alice;
  } });
  assert.equal(await corrupting.offer('alice'), undefined, 'cannot return a snapshot invalidated during authentication');
  assert.equal(await normal.answer('alice', body), undefined, 'even an old receipt cannot override invalid offer evidence');
});

test('abort and close deny an in-flight answer without waiting for or trusting late session results', { timeout: 5000 }, async t => {
  const { open } = await fixture(t);
  const normal = open();
  normal.publish(id, choices);
  const offer = await normal.offer('alice');
  for (const stop of ['abort', 'close']) {
    const signal = new AbortController();
    const entered = Promise.withResolvers(), holding = Promise.withResolvers();
    const pref = open({ signal: signal.signal, authenticate: async () => { entered.resolve(); return holding.promise; } });
    const answering = pref.answer('alice', bodyFor(offer));
    await entered.promise;
    if (stop === 'abort') signal.abort();
    else pref.close();
    assert.equal(await answering, undefined);
    holding.resolve(alice);
    assert.equal(await pref.offer('alice'), undefined);
    assert.throws(() => pref.publish(id, choices));
  }
  const body = bodyFor(offer, 1);
  assert.deepEqual(await normal.answer('alice', body), body, 'neither late answer was committed');
});
