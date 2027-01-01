import { createHmac, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { compileRoutes } from './routes.mjs';

/**
 * One private SQLite file per installation, stable random 32-byte Buffer key.
 * Supply the trusted decrypted compileRoutes roster and a nonempty string
 * revision (rotate on policy changes). Opening a changed configuration resets
 * ALL approvals; stop the old deployment before changing configuration.
 *
 * Authenticated operator only: review() returns [{handle, home, kind, paired}]
 * in roster order, primary then aliases, groups individually. Match positions
 * against the trusted roster. change({handle, action:'pair'|'unpair'}) returns
 * true only on transition; refresh after each change. Never pass chat commands.
 * allowed(rawInbound) returns null or a private approval version. Require the
 * same non-null version again immediately before sending. Fail closed on DB
 * errors. close() releases the connection.
 */
export function assignments({ path, key, roster, revision }) {
  if (!Buffer.isBuffer(key) || key.length !== 32 || typeof revision !== 'string' || !revision.trim() ||
      typeof path !== 'string' || !path.trim() || path === ':memory:' || path.startsWith('file:')) {
    throw Error('Invalid assignment configuration');
  }
  const route = compileRoutes(roster);
  const secret = Buffer.from(key);
  const hash = (...parts) => createHmac('sha256', secret)
    .update(JSON.stringify(['assignments-v1', ...parts])).digest('hex');
  const scope = hash('scope', revision, roster.account, roster.homes);
  const chats = new Map();
  for (const { home, kind, chat, aliases = [], groups } of roster.homes) {
    const ids = kind === 'group' ? groups.map(group => group.chat) : [chat, ...aliases];
    for (const id of ids) chats.set(id, { home, kind, slot: hash('slot', scope, id) });
  }
  const db = new DatabaseSync(path);
  function close() {
    if (db.isOpen) db.close();
    secret.fill(0);
  }
  function fresh(slot, paired) {
    const token = hash('token', randomBytes(32).toString('hex'));
    return [token, hash('proof', slot, token, paired)];
  }
  try {
    db.exec(`PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS assignments (
        slot TEXT PRIMARY KEY NOT NULL, token TEXT NOT NULL, proof TEXT NOT NULL
      );
      BEGIN IMMEDIATE`);
    const read = db.prepare('SELECT token, proof FROM assignments WHERE slot = ?');
    const slots = [...chats.values()];
    if (db.prepare('SELECT count(*) AS n FROM assignments').get().n !== slots.length ||
        slots.some(({ slot }) => !read.get(slot))) {
      db.exec('DELETE FROM assignments');
      const insert = db.prepare('INSERT INTO assignments VALUES (?, ?, ?)');
      for (const { slot } of slots) insert.run(slot, ...fresh(slot, false));
    }
    db.exec('COMMIT');
    const update = db.prepare('UPDATE assignments SET token = ?, proof = ? WHERE slot = ? AND token = ? AND proof = ?');
    function state(slot) {
      const row = read.get(slot);
      if (!row) return null;
      const { token, proof } = row;
      const paired = proof === hash('proof', slot, token, true);
      if (!paired && proof !== hash('proof', slot, token, false)) throw Error('Invalid assignment state');
      return { token, proof, paired, handle: hash('handle', slot, token) };
    }
    return {
      review() {
        return slots.map(({ home, kind, slot }) => {
          const current = state(slot);
          if (!current) throw Error('Assignment configuration changed');
          return { home, kind, handle: current.handle, paired: current.paired };
        });
      },
      change(input) {
        if (!input || typeof input !== 'object' || Object.keys(input).length !== 2 ||
            !Object.hasOwn(input, 'handle') || !Object.hasOwn(input, 'action')) return false;
        const { handle, action } = input;
        if (typeof handle !== 'string' || !['pair', 'unpair'].includes(action)) return false;
        const paired = action === 'pair';
        for (const { slot } of slots) {
          const current = state(slot);
          if (current?.handle !== handle) continue;
          if (current.paired === paired) return false;
          return update.run(...fresh(slot, paired), slot, current.token, current.proof).changes === 1;
        }
        return false;
      },
      // Re-read an existing private slot, not a synthetic inbound message.
      // A replacement assignment has a different proof, even for the same PN.
      privateApproval(home, chat) {
        const target = chats.get(chat);
        if (target?.kind !== 'adult' || target.home !== home) return null;
        const current = state(target.slot);
        return current?.paired ? hash('approval', target.slot, current.token) : null;
      },
      allowed(event) {
        if (!route(event)) return null;
        const { slot } = chats.get(event.chat);
        const current = state(slot);
        return current?.paired ? hash('approval', slot, current.token) : null;
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
