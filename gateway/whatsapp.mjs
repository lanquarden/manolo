import { devicePairing } from './whatsapp-pair.mjs';
import { randomUUID, createHash } from 'node:crypto';
import { whatsappWeb } from './whatsapp-web.mjs';

const opaque = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
const dm = value => typeof value === 'string' && /^[1-9][0-9]{0,19}@(s\.whatsapp\.net|lid)$/.test(value);
const group = value => typeof value === 'string' && /^[1-9][0-9]{0,24}(-[0-9]{1,20})?@g\.us$/.test(value);
const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// Single writer. A destination owns provisioning and message handling inside its private home.
export function whatsappRouter({ db, accounts, destinations, socket, pairingSocket }, enrolled) {
  let closed = false;
  const homes = new Map(), links = new Map(), sessions = new Map();
  const subjects = new Set();
  for (const { id, subject, policy, provision } of destinations) {
    if (!opaque(id) || homes.has(id) || subjects.has(subject) || !enrolled(subject)) throw Error('Invalid destination');
    subjects.add(subject);
    homes.set(id, { subject, policy, provision, binding: digest([id, subject]) });
  }
  if ((socket && pairingSocket) || ((socket || pairingSocket) && accounts.length !== 1)) throw Error('Expected one shared account');
  let web, stop;
  for (const { account, senders, send } of accounts) {
    if (!dm(account) || links.has(account) || !Array.isArray(senders) || !senders.every(dm) ||
        (!socket && !pairingSocket && typeof send !== 'function')) throw Error('Invalid fixture account');
    links.set(account, { senders: new Set(senders), send });
  }
  function eligible(id) {
    const home = homes.get(id);
    if (closed || ((socket || pairingSocket) && !web?.available())) return null;
    return home?.policy === 'adult' && enrolled(home.subject) && typeof home.provision === 'function' ? home : null;
  }
  db.exec(`CREATE TABLE IF NOT EXISTS wa_routes (
    account TEXT NOT NULL, chat TEXT NOT NULL, revision TEXT NOT NULL UNIQUE,
    home TEXT, binding TEXT, PRIMARY KEY(account, chat)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS wa_seen (event TEXT PRIMARY KEY) STRICT;
  CREATE TABLE IF NOT EXISTS wa_outstanding (event TEXT PRIMARY KEY, destination TEXT NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS wa_by_destination ON wa_outstanding(destination);`);
  const beginSend = db.prepare('INSERT INTO wa_outstanding VALUES(?,?)');
  const accepted = db.prepare('DELETE FROM wa_outstanding WHERE event=?');
  const outstanding = db.prepare('SELECT count(*) AS n FROM wa_outstanding WHERE destination=?');
  const list = db.prepare('SELECT * FROM wa_routes ORDER BY account, chat');
  const discover = db.prepare('INSERT OR IGNORE INTO wa_routes(account, chat, revision) VALUES(?,?,?)');
  const route = db.prepare('SELECT * FROM wa_routes WHERE account=? AND chat=?');
  const claim = db.prepare('INSERT OR IGNORE INTO wa_seen VALUES(?)');
  const update = db.prepare(`UPDATE wa_routes SET home=?, binding=?, revision=?
    WHERE account=? AND chat=? AND revision=? AND home IS ?`);
  const kind = chat => group(chat) ? 'group' : 'dm';
  function active(row) {
    const home = eligible(row.home);
    return home && home.binding === row.binding && sessions.get(row.revision)?.receive;
  }
  function review() {
    return {
      device: web ? (web.available() ? 'linked' : 'offline') : pairing?.status() ?? 'offline',
      homes: [...homes.keys()].filter(eligible),
      routes: list.all().filter(row => links.has(row.account)).map(row => ({
        account: row.account, chat: row.chat, revision: row.revision, home: row.home, kind: kind(row.chat),
        ...(web && { uncertain: outstanding.get(digest([row.account, row.chat])).n }),
        state: !row.home ? 'pending' : active(row) ? 'assigned' : 'blocked',
      })),
    };
  }
  async function change(input, authorized) {
    const { account, chat, revision, action, home, instructions } = input ?? {};
    if (!links.has(account) || !(dm(chat) || group(chat)) || !opaque(revision) ||
        !['assign', 'unpair', 'reassign'].includes(action)) return 400;
    const target = eligible(home);
    if (action === 'unpair' ? home !== null : !target || typeof instructions !== 'string' ||
        !instructions.trim() || instructions.length > 3500 || instructions.includes('\0')) return 400;
    const row = route.get(account, chat);
    if (!row || row.revision !== revision || (action === 'assign') !== (row.home === null) || row.home === home) return 409;
    if (target && web && group(chat) && !web.member(chat)) return 409;
    const next = randomUUID();
    // Fence the old session before any asynchronous work. During setup, drop messages.
    if (!update.run(home, target?.binding ?? null, next, account, chat, revision, row.home).changes) return 409;
    sessions.delete(revision);
    if (!target) return 204;
    const current = () => eligible(home) === target && route.get(account, chat)?.revision === next;
    try {
      const receive = await target.provision({ conversation: next, kind: kind(chat), instructions, current });
      if (!authorized()) return 403;
      if (!current()) return 409;
      if (typeof receive !== 'function') return 502;
      sessions.set(next, { receive, depth: 0, tail: Promise.resolve() });
      return 204;
    } catch { return 502; } // blocked until explicit operator action, never retry provisioning
  }
  function receiver(account) {
    const link = links.get(account);
    if (!link) throw Error('Unknown fixture account');
    return function inbound({ chat, sender, id, text, fromMe, mentioned }) {
      if (fromMe !== false || !dm(sender) || sender === account ||
          !(dm(chat) ? chat === sender : group(chat)) || !opaque(id)) return false;
      const event = digest([account, chat, id]);
      if (!claim.run(event).changes) return false;
      if (group(chat) && web && !web.member(chat)) return false;
      // Discovery is metadata-only, even for an unknown sender or unsupported attachment.
      discover.run(account, chat, randomUUID());
      if (group(chat) && mentioned !== true) return false;
      if (!link.senders.has(sender) || typeof text !== 'string' || !text.trim() || text.length > 4096) return false;
      const row = route.get(account, chat);
      const receive = active(row);
      if (!receive) return false;
      const session = sessions.get(row.revision);
      if (session.depth >= 16) return false;
      const current = () => active(row) === receive && route.get(account, chat)?.revision === row.revision;
      let used = false;
      function reply(body) {
        if (used || typeof body !== 'string' || !body.trim() || body.length > 4096 || !current()) return false;
        used = true;
        const outgoing = { account, chat, inReplyTo: id, text: body };
        if (!web) return link.send(outgoing) !== false;
        // Commit before crossing the socket boundary. Never replay an uncertain send.
        beginSend.run(event, digest([account, chat]));
        return link.send(outgoing).then(ok => {
          if (ok && !closed) accepted.run(event);
          else sessions.delete(row.revision);
          return ok;
        }).catch(() => {
          sessions.delete(row.revision);
          return false;
        });
      }
      const message = { conversation: row.revision, kind: kind(chat), text,
        sender: digest([row.revision, sender]), requestId: digest([row.revision, id]) };
      session.depth++;
      session.tail = session.tail.then(() => current() && receive(message, reply)).catch(() => {
        sessions.delete(row.revision); // uncertain submission: stop, do not replay
      }).finally(() => { session.depth--; });
      return true;
    };
  }
  const account = accounts[0]?.account;
  function membership(chat, joined) {
    if (!group(chat)) return;
    if (joined) discover.run(account, chat, randomUUID());
    else {
      const row = route.get(account, chat);
      if (row) {
        sessions.delete(row.revision);
        db.prepare('DELETE FROM wa_routes WHERE account=? AND chat=?').run(account, chat);
      }
    }
  }
  function activate(linked) {
    const adapter = whatsappWeb(linked, account);
    stop = adapter.bind(receiver(account), membership);
    links.get(account).send = adapter.send;
    web = adapter;
  }
  if (socket) activate(socket);
  const pairing = pairingSocket && devicePairing(pairingSocket, account, activate);
  return { review, change, receiver, pair: pairing?.request,
    close() { closed = true; pairing?.stop(); stop?.(); sessions.clear(); } };
}
