import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assignments } from './assignments.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'assignments-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const roster = {
    account: '100@s.whatsapp.net',
    homes: [
      { home: 'first', kind: 'adult', chat: '101@s.whatsapp.net', aliases: ['501@lid'] },
      { home: 'second', kind: 'adult', chat: '102@s.whatsapp.net' },
      { home: 'third', kind: 'child', chat: '103@lid' },
      { home: 'fourth', kind: 'child', chat: '104@lid' },
      { home: 'shared', kind: 'group', groups: [
        { chat: '201@g.us', participants: ['103@lid'] },
        { chat: '202@g.us', participants: ['103@lid'] },
      ] },
    ],
  };
  const config = { roster, path: join(dir, 'state.db'), key: randomBytes(32), revision: 'initial-policy' };
  return { ...config, open(overrides) {
    const db = assignments({ ...config, ...overrides });
    t.after(db.close);
    return db;
  } };
}
const event = (chat, sender = chat) => ({ chat, sender, id: 'm', fromMe: false, mentioned: true, text: 'pair this chat' });

test('only explicit exact operator changes; private roster and content stay off disk', t => {
  const { open, path } = fixture(t);
  const db = open();
  const rows = db.review();
  assert.equal(rows.length, 7);
  assert.ok(rows.every(row => row.paired === false));
  assert.doesNotMatch(JSON.stringify(rows), /@|initial-policy/);
  const { handle } = rows[0];
  const dm = event('101@s.whatsapp.net');
  for (const input of [null, dm, { handle }, { handle, action: 'approve' },
    { handle, action: 'pair', home: 'second' }, { handle: dm.chat, action: 'pair' }]) {
    assert.equal(db.change(input), false);
  }
  assert.equal(db.allowed(dm), null);
  assert.equal(db.change({ handle, action: 'pair' }), true);
  assert.equal(typeof db.allowed(dm), 'string');
  assert.equal(db.allowed(event('501@lid')), null);
  assert.equal(db.allowed(event(dm.chat, '501@lid')), null);
  assert.equal(db.allowed({ ...dm, fromMe: true }), null);
  assert.equal(db.allowed(event('999@lid')), null);
  assert.equal(db.review().length, 7);
  db.close();
  assert.doesNotMatch(readFileSync(path, 'latin1'), /@lid|@g\.us|whatsapp\.net|first|initial-policy|pair this chat/);
});

test('restart preserves approval, concurrent revocation and re-pair fence old replies and stale forms', t => {
  const { open } = fixture(t);
  const db = open();
  const dm = event('501@lid');
  const pair = { handle: db.review()[1].handle, action: 'pair' };
  assert.ok(db.change(pair));
  const version = db.allowed(dm);
  db.close();
  const reader = open(), writer = open();
  assert.equal(reader.allowed(dm), version);
  const unpair = { handle: writer.review()[1].handle, action: 'unpair' };
  assert.ok(writer.change(unpair));
  assert.equal(reader.allowed(dm), null);
  assert.equal(reader.change(pair), false);
  assert.ok(writer.change({ handle: writer.review()[1].handle, action: 'pair' }));
  assert.equal(reader.change(unpair), false);
  assert.ok(reader.allowed(dm));
  assert.notEqual(reader.allowed(dm), version);
});

test('exact groups still require mentions, eligible sender and current child policy', t => {
  const { roster, open } = fixture(t);
  let verified = false;
  roster.verifyChild = () => verified;
  const db = open();
  const msg = event('201@g.us', '103@lid');
  assert.ok(db.change({ handle: db.review()[5].handle, action: 'pair' }));
  assert.equal(db.allowed(msg), null);
  verified = true;
  assert.ok(db.allowed(msg));
  assert.equal(db.allowed({ ...msg, mentioned: false }), null);
  assert.equal(db.allowed({ ...msg, sender: '501@lid' }), null);
  assert.equal(db.allowed({ ...msg, chat: '202@g.us' }), null);
  assert.equal(db.allowed(event(msg.sender)), null);
});

test('revision or roster changes invalidate approvals even on rollback', t => {
  const { open, roster } = fixture(t);
  const dm = event('101@s.whatsapp.net');
  const first = open();
  assert.ok(first.change({ handle: first.review()[0].handle, action: 'pair' }));
  const next = open({ revision: 'updated' });
  assert.equal(next.allowed(dm), null);
  assert.equal(first.allowed(dm), null);
  const restored = open();
  assert.equal(restored.allowed(dm), null);
  assert.ok(restored.change({ handle: restored.review()[0].handle, action: 'pair' }));
  roster.homes[0].home = 'different';
  assert.equal(open().allowed(dm), null);
  roster.homes[1].chat = dm.chat;
  assert.throws(() => open());
});
