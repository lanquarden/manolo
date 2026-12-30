import { createPublicKey, randomBytes, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { verify } from './retained.mjs';
import { DatabaseSync } from 'node:sqlite';
import { verifyAuthenticationResponse } from '@simplewebauthn/server';
import { decodeCredentialPublicKey } from '@simplewebauthn/server/helpers';
import { check, exact, snapshot } from './protocol.mjs';
import { hash } from './https.mjs';

export function ledger({ file, scope, credential, ttl, digest, current, operate }) {
  const publicKey = Buffer.from(credential.publicKey, 'base64url');
  const cose = decodeCredentialPublicKey(publicKey);
  check(
    exact(credential, 'id', 'publicKey') &&
      typeof credential.id === 'string' &&
      /^[a-zA-Z0-9_-]{16,1024}$/.test(credential.id) &&
      Buffer.from(credential.id, 'base64url').toString('base64url') === credential.id &&
      publicKey.toString('base64url') === credential.publicKey &&
      cose.get(1) === 2 &&
      cose.get(3) === -7 &&
      cose.get(-1) === 1 &&
      !cose.has(-4),
  );
  const coordinate = (k) => {
    const value = cose.get(k);
    check(value instanceof Uint8Array && value.length === 32);
    return Buffer.from(value).toString('base64url');
  };
  createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: coordinate(-2), y: coordinate(-3) } });
  check(Number.isSafeInteger(ttl) && ttl >= 1 && ttl <= 30000);
  const rpId = new URL(scope.approval).hostname;
  // URI mode=rw is essential: a preflight stat alone races removal.
  const db = new DatabaseSync(pathToFileURL(file).href + '?mode=rw');
  db.exec('PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
  check(db.prepare('PRAGMA journal_mode').get().journal_mode === 'delete');
  const initial = verify(db, digest);
  const boot = randomUUID();
  let highWater = initial;
  let last = Date.now(),
    active,
    closed = false;
  function record(actor, event, trace = null) {
    if (!db.isTransaction) return tx(() => record(actor, event, trace));
    const added = db.prepare('INSERT INTO audit VALUES(NULL,?,?,?,?)').run(Date.now(), actor, event, trace);
    check(
      added.lastInsertRowid === highWater + 1 &&
        db
          .prepare('UPDATE site SET audit_head=? WHERE id=1 AND audit_head=?')
          .run(added.lastInsertRowid, highWater).changes === 1,
    );
    highWater = added.lastInsertRowid;
  }
  function tx(work) {
    const prior = highWater;
    db.exec('BEGIN IMMEDIATE');
    try {
      const answer = work();
      db.exec('COMMIT');
      return answer;
    } catch (error) {
      highWater = prior;
      db.exec('ROLLBACK');
      throw error;
    }
  }
  tx(() => {
    check(current() && verify(db, digest) === initial);
    check(db.prepare('UPDATE site SET boot=? WHERE digest=?').run(boot, digest).changes === 1);
    for (const { trace } of db
      .prepare("SELECT trace FROM requests WHERE state IN ('consumed','dispatched')")
      .all())
      record('broker', 'unknown', trace);
    db.exec(`UPDATE requests SET state='unknown' WHERE state IN ('consumed','dispatched');
      UPDATE requests SET state='retired' WHERE state IN ('approved','reviewed','intent','pending')`);
    record('broker', 'started');
    check(verify(db, digest) === highWater);
  });
  const site = () => db.prepare('SELECT * FROM site WHERE id=1').get();
  function ready() {
    const now = Date.now();
    if (now < last || !current()) closed = true;
    const row = site();
    check(!closed && row?.boot === boot && row.digest === digest && row.audit_head === highWater);
    last = now;
  }
  function live(row) {
    return row && Date.now() < row.expires && performance.now() < row.deadline;
  }
  function guard(row, state) {
    ready();
    check(
      row &&
        active === row &&
        live(row) &&
        db.prepare('SELECT state FROM requests WHERE key=? AND expires=?').get(row.key, row.expires)?.state ===
          state,
    );
  }
  function transition(row, from, to, actor) {
    guard(row, from);
    check(db.prepare('UPDATE requests SET state=? WHERE key=? AND state=?').run(to, row.key, from).changes === 1);
    record(actor, to, row.trace);
  }
  // Denial needs no passkey and cannot advance an approval. Both authenticated
  // routes can cancel the exact snapshot, including during Connect I/O.
  function revoke(msg, actor) {
    ready();
    check(exact(msg, 'type', 'review') && typeof msg.review === 'string');
    const { id, expires } = JSON.parse(msg.review);
    check(snapshot(scope, id, expires) === msg.review);
    const saved = db.prepare('SELECT * FROM requests WHERE key=? AND expires=?').get(hash(id), expires);
    check(saved);
    if (['dispatched', 'finished', 'unknown'].includes(saved.state)) {
      record(actor, 'too-late', saved.trace);
      return { status: saved.state === 'unknown' ? 'unknown' : 'too-late' };
    }
    const row = active;
    check(row?.review === msg.review);
    tx(() => transition(row, saved.state, 'revoked', actor));
    active = undefined;
    return { status: 'revoked' };
  }
  async function workload(msg) {
    ready();
    if (exact(msg, 'type') && msg.type === 'request') {
      check(!live(active) && !active?.running);
      check(
        !db.prepare("SELECT 1 FROM requests WHERE state IN ('consumed','dispatched','unknown') LIMIT 1").get(),
      );
      const id = randomUUID(),
        key = hash(id),
        trace = randomUUID(),
        expires = Date.now() + ttl;
      const review = snapshot(scope, id, expires);
      tx(() => {
        db.prepare("INSERT INTO requests VALUES(?,?,'pending',?)").run(key, expires, trace);
        record('workload', 'requested', trace);
      });
      active = { id, key, trace, expires, review, deadline: performance.now() + ttl };
      return { status: 'pending', id };
    }
    const row = active;
    if (msg?.type === 'revoke') return revoke(msg, 'today');
    check(live(row));
    const state = db.prepare('SELECT state FROM requests WHERE key=?').get(row.key)?.state;
    check(['pending', 'reviewed', 'intent', 'approved', 'consumed'].includes(state));
    guard(row, state);
    if (exact(msg, 'type') && ['review', 'inspect'].includes(msg.type)) {
      const inspect = msg.type === 'inspect';
      if (!inspect && state === 'pending') tx(() => transition(row, state, 'reviewed', 'today'));
      else record('today', inspect ? 'inspected' : 'reviewed', row.trace);
      return {
        review: row.review,
        status:
          inspect || state === 'consumed'
            ? 'inspect'
            : ['approved', 'intent'].includes(state)
              ? state
              : 'reviewed',
      };
    }
    if (exact(msg, 'type', 'review') && msg.review === row.review) {
      check(msg.type === 'intent' && state === 'reviewed');
      tx(() => transition(row, 'reviewed', 'intent', 'today'));
      return { status: 'intent' };
    }
    check(exact(msg, 'type', 'id') && msg.type === 'execute' && msg.id === row.id);
    // Approval is irreversibly spent before reading even the Connect token.
    tx(() => transition(row, 'approved', 'consumed', 'workload'));
    row.running = true;
    let status = 'failed';
    const dispatch = () => {
      // A cancellation can still win during Connect or TLS negotiation. Once
      // committed, never claim a cancellation or silently drop this outcome.
      tx(() => transition(row, 'consumed', 'dispatched', 'broker'));
      row.dispatched = true;
      guard(row, 'dispatched');
    };
    try {
      if ((await operate(() => guard(row, 'consumed'), dispatch)) === true) status = 'ok';
    } catch {
      if (row.dispatched) status = 'unknown';
    }
    if (active !== row) return { status: 'failed' };
    try {
      tx(() => {
        check(site().boot === boot);
        if (row.dispatched && (!live(row) || !current())) status = 'unknown';
        const terminal = status === 'unknown' ? 'unknown' : 'finished';
        check(
          db
            .prepare('UPDATE requests SET state=? WHERE key=? AND state=?')
            .run(terminal, row.key, row.dispatched ? 'dispatched' : 'consumed').changes === 1,
        );
        record('broker', status === 'ok' ? 'succeeded' : status, row.trace);
      });
    } catch {
      closed = true;
      status = 'unknown';
    }
    active = undefined;
    return { status };
  }
  async function owner(msg) {
    const row = active;
    if (msg?.type === 'revoke') return revoke(msg, 'owner');
    if (exact(msg, 'type') && msg.type === 'inspect') {
      ready();
      check(row && (live(row) || row.running));
      record('owner', 'inspected', row.trace);
      return { review: row.review };
    }
    guard(row, 'intent');
    if (exact(msg, 'type', 'id') && msg.type === 'challenge' && msg.id === row.id) {
      check(!row.verifying);
      const challenge = Buffer.from(
        hash(JSON.stringify(['status-v1', 'approve', row.review, randomBytes(32).toString('hex')])),
        'hex',
      ).toString('base64url');
      record('owner', 'challenge', row.trace);
      row.challenge = challenge;
      return { review: row.review, challenge, credential: credential.id, rpId };
    }
    check(
      exact(msg, 'type', 'review', 'assertion') &&
        msg.type === 'approve' &&
        msg.review === row.review &&
        row.challenge,
    );
    const expectedChallenge = row.challenge;
    row.challenge = undefined;
    row.verifying = true;
    try {
      const response = msg.assertion;
      check(response.id === credential.id);
      const client = JSON.parse(Buffer.from(response.response.clientDataJSON, 'base64url'));
      check(
        client.crossOrigin === false && !Object.hasOwn(client, 'topOrigin') && client.origin === scope.approval,
      );
      const { verified, authenticationInfo } = await verifyAuthenticationResponse({
        response,
        expectedChallenge,
        expectedOrigin: scope.approval,
        expectedRPID: rpId,
        requireUserVerification: true,
        credential: { id: credential.id, publicKey, counter: site().counter },
      });
      check(verified && authenticationInfo.userVerified);
      tx(() => {
        transition(row, 'intent', 'approved', 'owner');
        db.prepare('UPDATE site SET counter=? WHERE id=1').run(authenticationInfo.newCounter);
      });
      return { status: 'approved' };
    } finally {
      row.verifying = false;
    }
  }
  function health() {
    ready();
    tx(() => {
      check(verify(db, digest) === highWater);
      check(!db.prepare("SELECT 1 FROM requests WHERE state='unknown' LIMIT 1").get());
    });
  }
  return {
    workload,
    owner,
    health,
    reject: (actor) => {
      ready();
      record(actor, 'denied');
    },
    close: () => db.close(),
  };
}
