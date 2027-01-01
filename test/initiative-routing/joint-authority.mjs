// Disposable only. One local SQLite writer domain for the synthetic policy
// sources and home ledger. The controller's own live checks still run inside
// start(). Never attach a real installation or expose these ports to agents.
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as same } from 'node:util';
import { routeTag } from '../../bridge/deferred.mjs';
import { check, opaque, validate } from '../../bridge/initiative.mjs';

const attributes = ['owner', 'operation', 'key', 'target', 'operator', 'authorityGeneration',
  'channel', 'recipient', 'account', 'routeGeneration', 'revision'];
const origin = ['home', 'binding', 'generation', 'audience', 'thread', 'event', 'initiative'];
function valid(p) {
  return p && p.operation === 'vpn.read' && attributes.every(k => k === 'operation' || opaque(p[k])) &&
    p.refs && origin.every(k => opaque(p.refs[k])) && /^[a-f0-9]{64}$/.test(p.refs.event);
}

// Provision once from the coordinator, not from a delivery or proof request.
// This fixture represents recipient/account by synthetic opaque handles.
export function pinDispatch(db, policy) {
  check(valid(policy));
  validate({ phase:'ack', refs:policy.refs }, policy.refs.home);
  // The disposable policy store is single-home. Every committed policy
  // write invalidates all older pins, even if the old bytes are restored.
  db.exec(`CREATE TABLE IF NOT EXISTS policy_epoch (
    id INTEGER PRIMARY KEY CHECK(id=1), epoch INTEGER NOT NULL CHECK(typeof(epoch)='integer' AND epoch>0));
    INSERT OR IGNORE INTO policy_epoch VALUES(1,1);
    CREATE TRIGGER IF NOT EXISTS policy_update AFTER UPDATE ON live BEGIN
      UPDATE policy_epoch SET epoch=epoch+1; END;
    CREATE TRIGGER IF NOT EXISTS policy_delete AFTER DELETE ON live BEGIN
      UPDATE policy_epoch SET epoch=epoch+1; END;
    CREATE TRIGGER IF NOT EXISTS policy_insert AFTER INSERT ON live BEGIN
      UPDATE policy_epoch SET epoch=epoch+1; END;
    CREATE TABLE IF NOT EXISTS dispatch_pins(
    home TEXT NOT NULL, event TEXT NOT NULL, policy TEXT NOT NULL, epoch INTEGER NOT NULL,
    PRIMARY KEY(home,event));
    CREATE TABLE IF NOT EXISTS dispatch_starts(
    home TEXT NOT NULL, event TEXT NOT NULL, phase TEXT NOT NULL, boundary TEXT NOT NULL,
    PRIMARY KEY(home,event,phase,boundary))`);
  const pin = Object.fromEntries(attributes.map(k => [k, policy[k]]));
  db.prepare('INSERT INTO dispatch_pins VALUES(?,?,?,(SELECT epoch FROM policy_epoch WHERE id=1))').run(policy.refs.home, policy.refs.event,
    JSON.stringify({ ...pin, refs:policy.refs }));
}

// `current` reads both trusted live policy sources synchronously under the
// same writer lock. No await or external operation between check and start.
export function jointAuthority(path, current, route, resultKey) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=250; PRAGMA synchronous=FULL');
  const proofs = new Map();
  function authorize({ refs, revision, phase, code, route:commitment }) {
    check(phase !== 'ack' || code === undefined);
    validate(phase === 'ack' ? { refs, phase } : { refs, phase, code }, refs.home);
    const row = db.prepare('SELECT policy FROM dispatch_pins WHERE home=? AND event=? AND epoch=(SELECT epoch FROM policy_epoch WHERE id=1)').get(refs.home, refs.event);
    check(row);
    const pin = JSON.parse(row.policy);
    check(valid(pin) && same(pin.refs, refs) && revision === pin.revision && same(current(db), pin));
    const expected = { home:refs.home, account:pin.account, recipient:pin.recipient,
      routeGeneration:pin.routeGeneration, revision:pin.revision };
    check(same(route(), expected) && commitment === routeTag(resultKey, expected));
    const r = db.prepare(`SELECT o.id, n.session, d.status, d.code FROM origins o
      JOIN native_links n ON n.origin_id=o.id AND n.home=o.home
      JOIN deliveries d ON d.origin_id=o.id AND d.phase=?
      WHERE ${origin.map(k => `o.${k}=?`).join(' AND ')}`).get(phase, ...origin.map(k => refs[k]));
    check(r?.status === 'claimed' && r.session === pin.channel && r.code === (code ?? null));
    if (phase === 'result') {
      check(db.prepare(`SELECT 1 FROM work w
        JOIN action_claims a USING(origin_id) JOIN tasks t USING(origin_id)
        JOIN outcomes v USING(origin_id) JOIN deliveries ack USING(origin_id)
        WHERE w.origin_id=? AND w.operation=? AND a.home=? AND a.action_key=? AND a.target=? AND a.revision=?
        AND t.home=a.home AND t.session=? AND t.grid=a.target AND t.generation=a.revision
        AND v.home=a.home AND v.code=? AND v.evidence_request_id=t.request
        AND v.evidence_session=t.session AND v.evidence_conversation=t.conversation
        AND ack.phase='ack' AND ack.status='sent'`).get(r.id, pin.operation, refs.home, pin.key,
          pin.target, pin.authorityGeneration, pin.operator, code));
    }
  }
  const version = () => db.prepare('PRAGMA data_version').get().data_version;
  return {
    // Bind one independently verified home proof to one synchronous start.
    // Versions span the asynchronous proof, not just its last statement.
    async prove(scope, verify) {
      check(opaque(scope.nonce) && Number.isSafeInteger(scope.issued));
      const snapshot = structuredClone(scope);
      const before = version();
      authorize(scope);
      check(await verify() === true && before === version() && same(snapshot, scope));
      authorize(scope);
      for (const [nonce, p] of proofs) if (Date.now() - p.scope.issued > 24000) proofs.delete(nonce);
      check(proofs.size < 64 && !proofs.has(scope.nonce));
      proofs.set(scope.nonce, { scope:snapshot, before });
    },
    dispatchFence(scope, start) {
      const proof = proofs.get(scope.nonce);
      proofs.delete(scope.nonce);
      check(proof && same(scope, proof.scope));
      db.exec('BEGIN IMMEDIATE');
      try {
        check(proof.before === version());
        authorize(scope);
        const { refs, phase, boundary } = scope;
        check((boundary === 'provider' || (phase === 'result' && boundary === 'exchange')) &&
          Date.now() >= scope.issued && Date.now() - scope.issued <= (phase === 'ack' ? 24000 : 5000));
        if (phase === 'result')
          check(db.prepare("SELECT 1 FROM dispatch_starts WHERE home=? AND event=? AND phase='ack' AND boundary='provider'")
            .get(refs.home, refs.event));
        if (phase === 'result' && boundary === 'provider')
          check(db.prepare("SELECT 1 FROM dispatch_starts WHERE home=? AND event=? AND phase='result' AND boundary='exchange'")
            .get(refs.home, refs.event));
        db.prepare('INSERT INTO dispatch_starts VALUES(?,?,?,?)').run(refs.home, refs.event, phase, boundary);
        // Upstream durable claims survive a crash even if this transaction
        // rolls back. Commit the local marker even when start throws.
        try { start(); } finally { db.exec('COMMIT'); }
      } finally { if (db.isTransaction) db.exec('ROLLBACK'); }
    },
    close() { proofs.clear(); db.close(); },
  };
}
