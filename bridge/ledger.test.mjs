import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openLedger } from './ledger.mjs';

const event = { chat: 'private-test-chat', sender: 'private-test-sender', id: 'private-test-id', body: 'private-test-body' };
const next = { ...event, id: 'different-message' };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-ledger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = { path: join(dir, 'ledger.sqlite'), key: randomBytes(32) };
  function open() {
    const ledger = openLedger(options);
    t.after(() => ledger.close());
    return ledger;
  }
  return { dir, options, open };
}

for (const state of ['claimed', 'submitted', 'uncertain']) {
  test(`${state} blocks the chat across connections and restart`, t => {
    const { open } = fixture(t);
    const first = open();
    const second = open();
    const ticket = first.claim(event);
    assert.ok(ticket);
    if (state !== 'claimed') first.mark(ticket, state);
    assert.equal(second.claim(event), null);
    first.close();
    second.close();
    const restarted = open();
    assert.equal(restarted.claim({ ...next, sender: 'another' }), null);
    assert.ok(restarted.claim({ ...event, chat: 'another' }));
  });
}

test('receipts survive restart, late updates cannot regress delivery or replay an event', t => {
  const { open, options } = fixture(t);
  const first = open();
  const ticket = first.claim(event);
  first.mark(ticket, 'submitted');
  first.mark(ticket, 'sent', 'outbound');
  first.close();
  const restarted = open();
  assert.equal(restarted.receipt('another', 'outbound'), false);
  assert.equal(restarted.receipt(event.chat, 'wrong'), false);
  assert.equal(restarted.receipt(event.chat, 'outbound'), true);
  assert.equal(restarted.receipt(event.chat, 'outbound'), false);
  restarted.mark(ticket, 'sent');
  restarted.mark(ticket, 'uncertain');
  assert.equal(restarted.claim(event), null);
  const other = restarted.claim({ ...event, sender: 'another' });
  assert.ok(other);
  restarted.mark(other, 'noReply');
  assert.ok(restarted.claim(next));
  const db = new DatabaseSync(options.path, { readOnly: true });
  t.after(() => db.close());
  assert.deepEqual(db.prepare('SELECT status FROM messages ORDER BY status').all().map(row => row.status),
    ['claimed', 'delivered', 'noReply']);
});

test('reject malformed inputs and wrong keys; never store raw identifiers, key or body', t => {
  const { open, options, dir } = fixture(t);
  const ledger = open();
  assert.throws(() => ledger.claim({ ...event, id: '' }));
  const ticket = ledger.claim(event);
  assert.throws(() => ledger.mark(ticket, event.body));
  ledger.mark(ticket, 'sent', 'private-outgoing-id');
  ledger.close();
  assert.throws(() => openLedger({ ...options, key: randomBytes(32) }));
  assert.throws(() => openLedger({ ...options, key: randomBytes(31) }));
  for (const file of readdirSync(dir)) {
    const bytes = readFileSync(join(dir, file));
    for (const value of [...Object.values(event), 'private-outgoing-id', options.key]) assert.equal(bytes.includes(value), false);
  }
});
