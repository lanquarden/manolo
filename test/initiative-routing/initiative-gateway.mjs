// Disposable PN-only adapter, not a second listener on a deployed socket.
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { whatsappWeb } from '../../gateway/whatsapp-web.mjs';
import { personalSource } from '../../bridge/runtime.mjs';
import { check, opaque, outcomes, validate } from './initiative.mjs';

const pn = (value) => typeof value === 'string' && /^[1-9]\d{6,14}@s\.whatsapp\.net$/.test(value);
const ack = 'I received your VPN request. I’ll report the read-only findings here.';
export const diagnostic = 'Please check my VPN.';
// Trusted configuration pins the audience to a canonical phone, never supplied
// by the home. current() returns the live, opaque assignment proof or null.
export function initiativeGateway({
  path,
  key,
  sourceKey,
  account,
  routes,
  socket,
  epoch,
  cutoff,
  now = Date.now,
}) {
  check(
    pn(account) &&
      [key, sourceKey].every((k) => Buffer.isBuffer(k) && k.length === 32) &&
      !key.equals(sourceKey),
  );
  check(
    typeof path === 'string' &&
      path.startsWith('/') &&
      Number.isSafeInteger(epoch) &&
      epoch > 0 &&
      Number.isSafeInteger(cutoff) &&
      cutoff > 0 &&
      cutoff <= Math.floor(now() / 1000),
  );
  const table = routes.map((r) => Object.freeze({ ...r }));
  check(table.length === 2);
  for (const field of ['home', 'chat', 'binding', 'audience', 'thread'])
    check(new Set(table.map((r) => r[field])).size === table.length);
  for (const r of table)
    check(
      pn(r.chat) &&
        r.chat !== account &&
        [r.home, r.binding, r.generation, r.audience, r.thread].every(opaque) &&
        [r.current, r.submit, r.confirm, r.peer?.receive].every((fn) => typeof fn === 'function'),
    );
  const hash = (...args) =>
    createHmac('sha256', key)
      .update(JSON.stringify(['gateway-v1', account, ...args]))
      .digest('hex');
  const scope = (r) => [r.home, r.binding, r.generation, r.audience, r.thread, r.chat];
  const web = whatsappWeb(socket, account);
  const db = new DatabaseSync(path);
  const policy = hash('policy', cutoff, table.map(scope), sourceKey.toString('hex'));
  let closed = false,
    pending = 0,
    stop;
  const active = new Set();
  const owner = () => db.prepare('SELECT * FROM policy').get();
  try {
    db.exec(`PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS policy(id INTEGER PRIMARY KEY CHECK(id=1),identity TEXT,epoch INTEGER,cutoff INTEGER,pin TEXT,active INTEGER);
 CREATE TABLE IF NOT EXISTS origins(event TEXT PRIMARY KEY,epoch INTEGER,pin TEXT,initiative TEXT UNIQUE,expires INTEGER,stage TEXT);
 CREATE TABLE IF NOT EXISTS sends(event TEXT,phase TEXT,status TEXT,receipt TEXT UNIQUE,PRIMARY KEY(event,phase));
 BEGIN IMMEDIATE`);
    const prior = owner();
    if (prior) {
      check(prior.identity === hash('identity') && prior.active === 0);
      check(
        (epoch === prior.epoch && policy === prior.pin) || (epoch > prior.epoch && cutoff > prior.cutoff),
      );
      db.prepare('UPDATE policy SET epoch=?,cutoff=?,pin=?,active=1').run(epoch, cutoff, policy);
    } else db.prepare('INSERT INTO policy VALUES(1,?,?,?,?,1)').run(hash('identity'), epoch, cutoff, policy);
    db.exec('COMMIT');
  } catch (error) {
    db.close();
    throw error;
  }
  const authorize = (r) => {
    check(!closed && web.available() && owner().active === 1 && owner().pin === policy);
    const grant = r.current();
    check(opaque(grant));
    return hash('origin', epoch, ...scope(r), grant);
  };
  const find = (event) => db.prepare('SELECT * FROM origins WHERE event=?').get(event);
  async function receive(event) {
    const { chat, sender, id, text, timestamp } = event;
    const route = table.find((r) => r.chat === chat);
    if (
      !route ||
      sender !== chat ||
      event.fromMe !== false ||
      event.alternate != null ||
      text !== diagnostic ||
      !opaque(id) ||
      !Number.isSafeInteger(timestamp) ||
      timestamp <= cutoff ||
      Math.abs(timestamp - Math.floor(now() / 1000)) > 60
    )
      return;
    const ticket = hash('event', chat, id);
    const pin = authorize(route);
    if (
      !db
        .prepare("INSERT OR IGNORE INTO origins VALUES(?,?,?,NULL,?,'received')")
        .run(ticket, epoch, pin, now() + 300000).changes
    )
      return;
    // A concurrent event is not queued or replayed. Keep its tombstone.
    if (active.has(chat)) return;
    active.add(chat);
    try {
      const source = personalSource(sourceKey, {
        account,
        home: route.home,
        chat,
        family: false,
        grant: route.current(),
      });
      check(authorize(route) === pin);
      // The signed synchronous trip through #283 returns ONLY an opaque
      // initiative reference from the trusted receiver wrapper, never agent prose.
      const initiative = await route.submit({ kind: 'adult', ...source, requestId: ticket, text });
      check(opaque(initiative) && authorize(route) === pin);
      check(
        db
          .prepare("UPDATE origins SET initiative=?,stage='ready' WHERE event=? AND stage='received'")
          .run(initiative, ticket).changes === 1,
      );
      await route.confirm(ticket);
    } finally {
      active.delete(chat);
    }
  }
  stop = web.bind(
    (event) => {
      if (pending >= 16) return;
      pending++;
      void receive(event)
        .catch(() => {})
        .finally(() => pending--);
    },
    () => {},
  ); // Group membership is never authority for a private DM.
  async function release(delivery) {
    const { refs, phase, code } = delivery;
    const route = table.find((r) => r.home === refs.home);
    check(route);
    validate(delivery, route.home);
    const { event, initiative } = refs;
    const row = find(event);
    const guard = () =>
      check(
        row &&
          row.epoch === epoch &&
          row.pin === authorize(route) &&
          row.initiative === initiative &&
          row.expires > now() &&
          ['binding', 'generation', 'audience', 'thread'].every((f) => refs[f] === route[f]),
      );
    guard();
    check(row.stage === (phase === 'ack' ? 'ready' : 'ack'));
    // Unknown by default; no resend after crash, send exception or bad receipt.
    check(
      db.prepare("INSERT OR IGNORE INTO sends VALUES(?,?,'uncertain',NULL)").run(event, phase).changes === 1,
    );
    pending++;
    try {
      guard();
      const { key: receipt } = await socket.sendMessage(route.chat, {
        text: phase === 'ack' ? ack : outcomes[code],
        linkPreview: null,
      });
      check(receipt?.fromMe === true && receipt.remoteJid === route.chat && opaque(receipt.id));
      db.exec('BEGIN IMMEDIATE');
      try {
        check(
          db
            .prepare(
              "UPDATE sends SET status='sent',receipt=? WHERE event=? AND phase=? AND status='uncertain'",
            )
            .run(hash('receipt', route.chat, receipt.id), event, phase).changes === 1,
        );
        check(db.prepare('UPDATE origins SET stage=? WHERE event=?').run(phase, event).changes === 1);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      guard();
      return 'sent';
    } finally {
      pending--;
    }
  }
  return {
    // Trusted fixture callback only. Never expose a route lookup to a client.
    current(origin) {
      try {
        const route = table.find((r) => r.home === origin.home);
        const row = find(origin.event);
        return (
          !!route &&
          !!row &&
          row.epoch === epoch &&
          (origin.initiative === undefined || row.initiative === origin.initiative) &&
          row.expires > now() &&
          row.pin === authorize(route) &&
          ['binding', 'generation', 'audience', 'thread'].every((f) => origin[f] === route[f])
        );
      } catch {
        return false;
      }
    },
    receive(home, envelope) {
      const route = table.find((r) => r.home === home);
      check(route);
      return route.peer.receive(envelope, (delivery) => {
        check(delivery.refs.home === home);
        return release(delivery);
      });
    },
    get pending() {
      return pending;
    },
    close() {
      check(!pending && !closed);
      closed = true;
      stop();
      db.prepare('UPDATE policy SET active=0').run();
      db.close();
    },
  };
}
