import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { continuationIdOf, questionIdOf, openInboxStore } from '../src/inbox-store.mjs';
import { openTurnStore } from '../src/turn-store.mjs';

// The keys the relay and the worker both derive, recomputed here so a change on either side breaks the test rather than
// the wire.
const relayKey = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const parentTurn = (owner, agent, id) => relayKey('web', owner, agent, id);

const workspace = t => {
  const root = mkdtempSync(join(tmpdir(), 'manolo-inbox-store-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

// The question store lives on the turn store's own connection, so the tests open it exactly as the worker does.
const opened = t => {
  const turns = openTurnStore(join(workspace(t), 'turns.sqlite'));
  const inbox = openInboxStore(turns.db);
  t.after(() => { try { turns.db.close(); } catch { /* already closed by the test */ } });
  return { turns, inbox };
};

const ask = (inbox, { owner = 'owner', agent = 'primary', id = 'turn-1', prompt = 'Which date?', key = 'key-1' } = {}) =>
  inbox.ask({ agent, owner, parentTurn: parentTurn(owner, agent, id), parentClientId: id, prompt, idempotencyKey: key });

test('a question is scoped by its owner, and its ID is the key the relay used to mint', t => {
  const { inbox } = opened(t);
  const opened1 = ask(inbox);
  assert.deepEqual(opened1, { id: questionIdOf('primary', 'key-1'), status: 'open' });
  assert.equal(opened1.id.length, 64);
  // The same key is the same question: a replayed tool call opens nothing and reports the same ID and status.
  assert.deepEqual(ask(inbox), opened1);
  // A different prompt or a different parent under the same key is a conflict, never a second question.
  assert.throws(() => ask(inbox, { prompt: 'Different?' }), { statusCode: 409 });
  assert.throws(() => ask(inbox, { id: 'turn-2' }), { statusCode: 409 });
  // A second key cannot open a second question for the same turn, not even after the first is answered.
  assert.throws(() => ask(inbox, { key: 'key-2' }), { statusCode: 409 });
  inbox.respond({ owner: 'owner', agent: 'primary', id: opened1.id, answer: 'Tuesday' });
  assert.throws(() => ask(inbox, { key: 'key-2' }), { statusCode: 409 });

  // One owner cannot see or answer another owner's question, and a foreign ID is the same answer as a missing one.
  assert.deepEqual(inbox.list({ owner: 'other', agent: 'primary' }), []);
  assert.equal(inbox.question({ owner: 'other', agent: 'primary', id: opened1.id }), undefined);
  assert.throws(() => inbox.respond({ owner: 'other', agent: 'primary', id: opened1.id, answer: 'Mine' }), { statusCode: 404 });
  assert.throws(() => inbox.respond({ owner: 'owner', agent: 'primary', id: 'f'.repeat(64), answer: 'Mine' }), { statusCode: 404 });
  assert.throws(() => inbox.respond({ owner: 'owner', agent: 'primary', id: 'not-an-id', answer: 'Mine' }), { statusCode: 404 });
  // The owner's own list carries the receipt, in the shape the workspace has always been served - plus the time the question
  // was asked, which the Inbox needs in order to sort it against a Task's own items.
  const listed = inbox.list({ owner: 'owner', agent: 'primary' });
  assert.equal(listed.length, 1);
  assert.equal(Number.isFinite(Date.parse(listed[0].createdAt)), true, JSON.stringify(listed[0]));
  assert.deepEqual(listed.map(({ createdAt, ...row }) => row), [{
    id: opened1.id, parentTurnId: 'turn-1', prompt: 'Which date?', status: 'answered',
    continuationTurnId: continuationIdOf(opened1.id),
  }]);
});

test('the receipt and the continuation intent commit together, and a replay returns the recorded receipt', t => {
  const { inbox, turns } = opened(t);
  const { id } = ask(inbox);
  const answer = 'Keep exact: \u0000\ud800\n';
  const receipt = inbox.respond({ owner: 'owner', agent: 'primary', id, answer });
  assert.deepEqual(receipt, { id, status: 'answered', continuationTurnId: continuationIdOf(id) });
  // The intent is the obligation, committed in the same transaction as the receipt: it names the turn it will admit and
  // the exact text that turn carries.
  const [intent] = inbox.pending(0);
  assert.equal(intent.id, receipt.continuationTurnId);
  assert.equal(intent.pi_turn, parentTurn('owner', 'primary', receipt.continuationTurnId));
  assert.equal(intent.state, 'pending');
  assert.ok(intent.text.endsWith(JSON.stringify(answer)), intent.text);
  for (const part of ['Previous assistant context', 'turn-1', id, JSON.stringify(answer)]) {
    assert.ok(intent.text.includes(part), `continuation text contains ${part}`);
  }
  assert.ok(intent.text.length <= 4000);
  // A replay is the same receipt and nothing else: no second intent, no second row, no second turn.
  assert.deepEqual(inbox.respond({ owner: 'owner', agent: 'primary', id, answer }), receipt);
  assert.equal(inbox.pending(0).length, 1);
  // One judgement per item. A different answer to a closed question is a conflict, and a decline after an answer is too.
  assert.throws(() => inbox.respond({ owner: 'owner', agent: 'primary', id, answer: 'Wednesday' }), { statusCode: 409 });
  assert.throws(() => inbox.respond({ owner: 'owner', agent: 'primary', id, answer: null }), { statusCode: 409 });
  // The discharged obligation disappears from the due list exactly once.
  assert.equal(inbox.admitted(intent.id), true);
  assert.equal(inbox.admitted(intent.id), false);
  assert.deepEqual(inbox.pending(0), []);
  assert.equal(turns.history({ owner: 'owner', agent: 'primary' }).length, 0, 'the store itself admits no turn');
});

test('a refusal before the commit leaves neither a receipt nor an intent', t => {
  const { inbox } = opened(t);
  const { id } = ask(inbox);
  // The write the store performs is refused by SQLite itself, which is what a full disk or a corrupt page looks like.
  inbox.db.exec(`CREATE TRIGGER fail_response BEFORE UPDATE ON inbox_questions BEGIN SELECT RAISE(ABORT, 'response write failed'); END`);
  assert.throws(() => inbox.respond({ owner: 'owner', agent: 'primary', id, answer: 'Tuesday' }), /response write failed/);
  assert.deepEqual(inbox.pending(0), [], 'a rolled-back answer owes no continuation');
  assert.equal(inbox.question({ owner: 'owner', agent: 'primary', id }).status, 'open');
  assert.equal(inbox.list({ owner: 'owner', agent: 'primary' })[0].continuationTurnId, undefined);
  inbox.db.exec('DROP TRIGGER fail_response');
  // The same answer then commits once and owes exactly one continuation.
  assert.equal(inbox.respond({ owner: 'owner', agent: 'primary', id, answer: 'Tuesday' }).status, 'answered');
  assert.equal(inbox.pending(0).length, 1);
});

test('a decline closes the item and owes no continuation, and the cap is per owner', t => {
  const { inbox } = opened(t);
  const { id } = ask(inbox);
  assert.deepEqual(inbox.respond({ owner: 'owner', agent: 'primary', id, answer: null }), { id, status: 'declined' });
  assert.deepEqual(inbox.pending(0), [], 'a decline has nothing to continue');
  assert.throws(() => inbox.respond({ owner: 'owner', agent: 'primary', id, answer: 'Tuesday' }), { statusCode: 409 });
  assert.deepEqual(inbox.respond({ owner: 'owner', agent: 'primary', id, answer: null }), { id, status: 'declined' });

  const many = i => inbox.ask({
    agent: 'primary', owner: 'owner', parentTurn: parentTurn('owner', 'primary', `cap-${i}`),
    parentClientId: `cap-${i}`, prompt: 'When?', idempotencyKey: `owner-${i}`,
  });
  for (let i = 0; i < 50; i++) assert.equal(many(i).status, 'open');
  assert.equal(many(0).status, 'open', 'a replay does not consume capacity');
  assert.throws(() => many(50), { statusCode: 429 });
  // Another owner has its own capacity, and its own list.
  assert.equal(inbox.ask({
    agent: 'primary', owner: 'second', parentTurn: parentTurn('second', 'primary', 'cap-0'),
    parentClientId: 'cap-0', prompt: 'When?', idempotencyKey: 'second-0',
  }).status, 'open');
  assert.equal(inbox.list({ owner: 'owner', agent: 'primary' }).filter(row => row.status === 'open').length, 50);
  assert.equal(inbox.list({ owner: 'second', agent: 'primary' }).length, 1);
  // Closing one frees capacity for the next.
  const open = inbox.list({ owner: 'owner', agent: 'primary' }).find(row => row.status === 'open');
  inbox.respond({ owner: 'owner', agent: 'primary', id: open.id, answer: 'Tuesday' });
  assert.equal(many(50).status, 'open');
});

test('prompts, answers and keys are bounded before anything is stored', t => {
  const { inbox } = opened(t);
  for (const prompt of ['', ' ', 'x'.repeat(2001), `"${'\\'.repeat(1700)}`.slice(0, 2000)]) {
    assert.throws(() => ask(inbox, { prompt }), { statusCode: 400 });
  }
  for (const key of ['', 'x'.repeat(129), 'contains*punctuation']) {
    assert.throws(() => ask(inbox, { key }), { statusCode: 400 });
  }
  assert.throws(() => ask(inbox, { owner: 'owner:not-a-principal' }), { statusCode: 400 });
  const { id } = ask(inbox);
  for (const answer of ['', ' ', 'x'.repeat(4001)]) {
    assert.throws(() => inbox.respond({ owner: 'owner', agent: 'primary', id, answer }), { statusCode: 400 });
  }
  assert.deepEqual(inbox.pending(0), []);
  assert.equal(inbox.list({ owner: 'owner', agent: 'primary' })[0].status, 'open');
});

test('a failed admission keeps the intent with a bounded local backoff instead of losing the answer', t => {
  const { inbox } = opened(t);
  const { id } = ask(inbox);
  const receipt = inbox.respond({ owner: 'owner', agent: 'primary', id, answer: 'Tuesday' });
  assert.equal(inbox.pending(0).length, 1);
  assert.equal(inbox.retry(receipt.continuationTurnId, { now: 1_000 }), true);
  const [waiting] = inbox.db.prepare('SELECT * FROM inbox_continuations').all();
  assert.equal(waiting.attempts, 1);
  assert.ok(waiting.next_at > 1_000, 'the retry is scheduled, not immediate');
  assert.deepEqual(inbox.pending(1_000), [], 'not due yet');
  assert.deepEqual(inbox.pending(waiting.next_at).map(row => row.id), [receipt.continuationTurnId]);
  // The backoff is bounded, so a permanently impossible admission still retries rather than being abandoned.
  for (let i = 0; i < 40; i++) inbox.retry(receipt.continuationTurnId, { now: 2_000 });
  const [capped] = inbox.db.prepare('SELECT * FROM inbox_continuations').all();
  assert.ok(capped.next_at - 2_000 <= 60_000, 'the retry delay is capped');
});
