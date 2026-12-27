import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { BufferJSON, initAuthCreds, proto } from 'baileys';

// One linked device, one writer. Authenticate the entire snapshot so neither
// record names nor values leak, and deleting a key cannot mimic a cache miss.
const encode = value => JSON.stringify(value, BufferJSON.replacer);
const decode = value => JSON.parse(value, BufferJSON.reviver);

export function openVault({ path, key, account }) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw Error('Expected 32-byte vault key');
  if (typeof account !== 'string' || !/^\d+@s\.whatsapp\.net$/.test(account)) throw Error('Invalid WhatsApp account');
  if (typeof path !== 'string' || !path || path === ':memory:' || path.startsWith('file:')) throw Error('Invalid vault path');
  let fresh = false;
  try {
    closeSync(openSync(path, 'wx', 0o600));
    fresh = true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const file = lstatSync(path);
    if (!file.isFile() || !file.size || file.nlink !== 1 || (file.mode & 0o077)) throw Error('Unsafe or empty vault');
  }

  const db = new DatabaseSync(path);
  const secret = Buffer.from(key);
  const aad = Buffer.from(`manolo:baileys:v1:${account}`);
  function close() {
    secret.fill(0);
    if (db.isOpen) db.close();
  }
  function verify(creds) {
    if (!db.isOpen) throw Error('Vault closed');
    if ((creds.registered || creds.me != null) && creds.me?.id?.replace(/:\d+@s\.whatsapp\.net$/, '@s.whatsapp.net') !== account) {
      throw Error('Wrong linked WhatsApp identity');
    }
  }
  function seal(credentials, records) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', secret, iv);
    cipher.setAAD(aad);
    const bytes = cipher.update(JSON.stringify([credentials, [...records]]));
    return Buffer.concat([iv, bytes, cipher.final(), cipher.getAuthTag()]);
  }
  function restore(sealed) {
    const decipher = createDecipheriv('aes-256-gcm', secret, sealed.subarray(0, 12));
    decipher.setAAD(aad);
    decipher.setAuthTag(sealed.subarray(-16));
    const plain = Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()]);
    const [credentials, entries] = JSON.parse(plain.toString());
    return [credentials, new Map(entries)];
  }

  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE');
    if (fresh) {
      db.exec('CREATE TABLE vault (id INTEGER PRIMARY KEY CHECK(id=1), sealed BLOB NOT NULL) STRICT');
      db.prepare('INSERT INTO vault VALUES (1, ?)').run(seal(encode(initAuthCreds()), new Map()));
    }
    let [credentials, records] = restore(db.prepare('SELECT sealed FROM vault WHERE id=1').get().sealed);
    const creds = decode(credentials);
    verify(creds);
    db.exec('COMMIT');

    // Each UPDATE is one SQLite transaction. Publish the staged map only after
    // commit. Key changes never implicitly persist pending creds.update events.
    const update = db.prepare('UPDATE vault SET sealed=? WHERE id=1');
    function commit(nextCredentials, nextRecords) {
      verify(creds);
      if (update.run(seal(nextCredentials, nextRecords)).changes !== 1) throw Error('Missing vault');
      credentials = nextCredentials;
      records = nextRecords;
    }
    const keys = {
      async get(type, ids) {
        verify(creds);
        const result = [];
        for (const id of ids) {
          const stored = records.get(JSON.stringify([type, id]));
          if (stored === undefined) continue;
          const value = decode(stored);
          result.push([id, type === 'app-state-sync-key' ? proto.Message.AppStateSyncKeyData.fromObject(value) : value]);
        }
        return Object.fromEntries(result);
      },
      async set(batch) {
        const next = new Map(records);
        for (const [type, changes] of Object.entries(batch)) {
          for (const [id, value] of Object.entries(changes)) {
            const index = JSON.stringify([type, id]);
            if (value === null) next.delete(index);
            else {
              const serialized = encode(value);
              if (serialized === undefined) throw Error('Invalid key record');
              next.set(index, serialized);
            }
          }
        }
        commit(credentials, next);
      },
      async clear() { commit(credentials, new Map()); },
    };
    return { state: { creds, keys }, async saveCreds() { commit(encode(creds), records); }, close };
  } catch {
    close();
    throw Error('Cannot open or authenticate WhatsApp vault');
  }
}
