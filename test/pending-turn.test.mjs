import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PENDING_TURN_STORAGE, clearPendingTurn, newTurnId, pendingTurnKey, readPendingTurn, writePendingTurn,
} from '../src/web/pending-turn.mjs';

// The pending turn id (design §8 "Handoff windows"). `src/web/app.js` imports exactly this module, so these are the rules
// the page runs - not a re-implementation. The window being closed: the worker commits an admission, the reply is lost (or
// the page is reloaded), and the browser must retry the *same* turn rather than minting a second one.
const storage = () => {
  const entries = new Map();
  return {
    getItem: key => (entries.has(key) ? entries.get(key) : null),
    setItem: (key, value) => { entries.set(key, String(value)); },
    removeItem: key => { entries.delete(key); },
    entries,
  };
};

test('a pending turn is filed per owner and agent, and read back exactly', () => {
  const store = storage();
  const turn = { id: '5b0fa0f1-6d70-4d2c-9a55-0a4e0cbb2f1a', text: 'Which date?' };
  assert.equal(writePendingTurn(store, 'owner', 'canary', turn), true);
  assert.deepEqual(readPendingTurn(store, 'owner', 'canary'), turn);
  // Another conversation in the same browser has its own record: one owner's submission is not another's.
  assert.equal(readPendingTurn(store, 'owner', 'other'), undefined);
  assert.equal(readPendingTurn(store, 'tester', 'canary'), undefined);
  assert.equal(pendingTurnKey('owner', 'canary'), `${PENDING_TURN_STORAGE}.owner.canary`);
  assert.notEqual(pendingTurnKey('owner', 'canary'), pendingTurnKey('owner!', 'canary'));
});

test('an unusable key or turn is refused rather than stored', () => {
  const store = storage();
  assert.equal(pendingTurnKey('owner:not-a-browser-name', 'canary'), undefined);
  assert.equal(pendingTurnKey('owner', ''), undefined);
  assert.equal(pendingTurnKey(undefined, 'canary'), undefined);
  for (const turn of [undefined, null, {}, { id: 'not a valid id', text: 'x' }, { id: 'ok', text: '' },
    { id: 'ok', text: '   ' }, { id: 'ok', text: 'x'.repeat(4001) }, { id: 'ok', text: 7 }]) {
    assert.equal(writePendingTurn(store, 'owner', 'canary', turn), false, JSON.stringify(turn));
  }
  assert.equal(store.entries.size, 0);
  // Storage that is absent, disabled, or full degrades to "not remembered" instead of throwing into the submit path.
  assert.equal(writePendingTurn(undefined, 'owner', 'canary', { id: 'ok', text: 'x' }), false);
  assert.deepEqual(readPendingTurn(undefined, 'owner', 'canary'), undefined);
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  assert.equal(writePendingTurn(broken, 'owner', 'canary', { id: 'ok', text: 'x' }), false);
  assert.deepEqual(readPendingTurn(broken, 'owner', 'canary'), undefined);
  assert.equal(clearPendingTurn(broken, 'owner', 'canary', 'ok'), false);
});

test('a corrupted record is dropped instead of being resubmitted', () => {
  const store = storage();
  const key = pendingTurnKey('owner', 'canary');
  for (const raw of ['', 'not json', '{"id":"ok"}', '{"text":"hello"}', '[]', '{"id":"bad id","text":"hello"}',
    JSON.stringify({ id: 'ok', text: 'x'.repeat(4001) }), 'x'.repeat(20_000)]) {
    store.setItem(key, raw);
    assert.deepEqual(readPendingTurn(store, 'owner', 'canary'), undefined, raw.slice(0, 40));
    assert.equal(store.entries.has(key), false, 'the unusable record is removed');
  }
});

test('clearing is scoped to the turn that was confirmed', () => {
  const store = storage();
  const first = { id: 'first', text: 'One' };
  const second = { id: 'second', text: 'Two' };
  writePendingTurn(store, 'owner', 'canary', first);
  // A different tab's newer submission is not cleared by an older turn finishing.
  assert.equal(clearPendingTurn(store, 'owner', 'canary', second.id), false);
  assert.deepEqual(readPendingTurn(store, 'owner', 'canary'), first);
  // Its own confirmation clears it, and clearing again is harmless.
  assert.equal(clearPendingTurn(store, 'owner', 'canary', first.id), true);
  assert.equal(readPendingTurn(store, 'owner', 'canary'), undefined);
  assert.equal(clearPendingTurn(store, 'owner', 'canary', first.id), true);
  // An unconditional clear is what a corrupted record uses: it names no turn that could be another tab's.
  writePendingTurn(store, 'owner', 'canary', second);
  assert.equal(clearPendingTurn(store, 'owner', 'canary', undefined), true);
  assert.equal(store.entries.size, 0);
});

test('a turn id comes from the browser generator, and an insecure context reports that instead of inventing one', () => {
  const id = '5b0fa0f1-6d70-4d2c-9a55-0a4e0cbb2f1a';
  assert.equal(newTurnId({ randomUUID: () => id }), id);
  assert.equal(newTurnId(undefined), undefined);
  assert.equal(newTurnId({}), undefined);
  assert.equal(newTurnId({ randomUUID: () => 'not a valid id' }), undefined);
  // Two submissions of different text are different turns; the ID is the browser's, not derived from the text.
  assert.notEqual(newTurnId({ randomUUID: () => 'a' }), newTurnId({ randomUUID: () => 'b' }));
});

test('the same text retried reuses the stored id, and the stored record is what a reload finds', () => {
  // The retry rule the submit handler implements: the record is read first, and its ID is reused only for the same text.
  // This is the guarantee that makes a lost reply a retry rather than a second turn.
  const store = storage();
  const owed = { id: 'first-attempt', text: 'Which date?' };
  writePendingTurn(store, 'owner', 'canary', owed);
  const reuse = (text) => {
    const pending = readPendingTurn(store, 'owner', 'canary');
    return pending && pending.text === text ? pending.id : newTurnId({ randomUUID: () => 'fresh-attempt' });
  };
  assert.equal(reuse('Which date?'), 'first-attempt', 'the retry is the same turn');
  assert.equal(reuse('Which date, exactly?'), 'fresh-attempt', 'changed text is a different submission');
  // A reload reads the same record and therefore submits the same ID.
  assert.equal(readPendingTurn(store, 'owner', 'canary').id, 'first-attempt');
});
