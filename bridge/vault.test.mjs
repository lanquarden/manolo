import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { proto } from 'baileys';
import { openVault } from './vault.mjs';

const account = '101@s.whatsapp.net';
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-vault-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = { path: join(dir, 'auth.sqlite'), key: randomBytes(32), account };
  function open(overrides) {
    const vault = openVault({ ...options, ...overrides });
    t.after(() => vault.close());
    return vault;
  }
  return { dir, options, open };
}

test('Baileys credentials, binary keys and app state survive restart without cleartext identifiers', async t => {
  const { dir, options, open } = fixture(t);
  const first = open();
  const { creds, keys } = first.state;
  creds.me = { id: '101:4@s.whatsapp.net', name: 'synthetic-name' };
  creds.registered = true;
  await first.saveCreds();
  const bytes = randomBytes(32);
  await keys.set({ session: { 'private-session-id': new Uint8Array(bytes) },
    'app-state-sync-key': { a: proto.Message.AppStateSyncKeyData.fromObject({ keyData: bytes }) } });
  assert.equal(statSync(options.path).mode & 0o777, 0o600);
  for (const file of readdirSync(dir)) {
    const data = readFileSync(join(dir, file));
    for (const marker of [account, creds.me.id, creds.me.name, creds.advSecretKey, 'private-session-id', bytes, bytes.toString('base64')]) {
      assert.equal(data.includes(marker), false);
    }
  }
  first.close();
  const next = open().state;
  assert.deepEqual(next.creds.me, creds.me);
  assert.deepEqual(next.creds.noiseKey.private, creds.noiseKey.private);
  assert.deepEqual(await next.keys.get('session', ['private-session-id', 'missing']), { 'private-session-id': bytes });
  const { a } = await next.keys.get('app-state-sync-key', ['a']);
  assert.deepEqual(Buffer.from(a.keyData), bytes);
});

test('mixed updates roll back together; tombstones survive restart', async t => {
  const { open } = fixture(t);
  const first = open();
  const { keys } = first.state;
  const original = Buffer.from('old');
  await keys.set({ session: { a: original } });
  await assert.rejects(keys.set({ session: { a: null, b: original }, 'pre-key': { bad: 1n } }));
  first.close();
  const second = open();
  assert.deepEqual(await second.state.keys.get('session', ['a', 'b']), { a: original });
  await second.state.keys.set({ session: { a: null, b: original } });
  second.close();
  assert.deepEqual(await open().state.keys.get('session', ['a', 'b']), { b: original });
});

test('wrong account, invalid key, second writer and mismatched pairing fail closed', async t => {
  const { open } = fixture(t);
  assert.throws(() => open({ key: randomBytes(31) }));
  const first = open();
  assert.throws(() => open());
  first.state.creds.me = { id: '202:1@s.whatsapp.net' };
  await assert.rejects(first.saveCreds());
  await assert.rejects(first.state.keys.set({ session: { a: Buffer.alloc(32) } }));
  first.close();
  assert.throws(() => open({ key: randomBytes(32) }));
  assert.throws(() => open({ account: '202@s.whatsapp.net' }));
  const next = open();
  assert.equal(next.state.creds.me, undefined);
  assert.equal(next.state.creds.advSecretKey, first.state.creds.advSecretKey);
});

for (const damage of ['truncate', 'delete', 'tamper']) {
  test(`${damage} cannot silently bootstrap a new identity`, t => {
    const { open, options } = fixture(t);
    open().close();
    if (damage === 'truncate') truncateSync(options.path);
    else {
      const db = new DatabaseSync(options.path);
      db.exec(damage === 'delete' ? 'DELETE FROM vault' : 'UPDATE vault SET sealed = zeroblob(length(sealed))');
      db.close();
    }
    assert.throws(() => open());
    assert.throws(() => open());
  });
}
