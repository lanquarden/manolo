// Test-only state machine. No wire format, credential, listener or provider.
// Every successful "hop" is just a counter. Only disposable invented data.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';

// Model a previously authenticated, independent review of this entire tuple,
// not the shorter #288 snapshot. All values are fixed by the fixture.
export const review = Object.freeze({
  audience: 'synthetic-broker',
  protocol: 'synthetic-only',
  home: 'home',
  owner: 'owner',
  signIn: 'sign-in',
  project: 'project',
  grid: 'grid',
  agent: 'agent',
  session: 'session',
  main: '1',
  conversation: '1',
  run: 'run',
  invocation: 'invocation',
  task: 'task',
  action: 'action',
  generation: 'generation',
  grant: 'grant',
  revision: 'revision',
  accountRef: 'account',
  version: 1,
  destination: 'https://status.invalid/v1/health',
  operation: 'check-status',
  approval: 'https://owner.invalid',
  request: 'request',
  issued: 1000,
  expires: 31000,
});
export const required = Object.freeze({
  signedIn: true,
  owner: true,
  privateProject: true,
  ordinary: true,
  selectedMain: true,
  activeInvocation: true,
  liveTask: true,
  granted: true,
  frozen: false,
  sealed: false,
  demoted: false,
  reserved: false,
  revoked: false,
  connected: true,
});

export function simulation(t) {
  const dir = mkdtempSync(join(tmpdir(), 'workload-model-'));
  const file = join(dir, 'fixture.sqlite');
  const connections = [];
  t.after(() => {
    for (const db of connections) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  // Test controls, never request arguments. Model independent sources, including
  // the broker's existing owner channel and a fixed protected placement policy.
  const control = {
    now: review.issued,
    host: { scope: { ...review }, live: { ...required } },
    decision: { scope: { ...review }, todayIntent: true, ownerMTLS: true, webAuthnUV: true },
  };
  const hops = { connect: 0, target: 0 };
  function eligible() {
    return (
      Number.isSafeInteger(control.now) &&
      control.now >= review.issued &&
      control.now < review.expires &&
      isDeepStrictEqual(control.host, { scope: review, live: required }) &&
      isDeepStrictEqual(control.decision, {
        scope: review,
        todayIntent: true,
        ownerMTLS: true,
        webAuthnUV: true,
      })
    );
  }
  function boot() {
    const db = new DatabaseSync(file);
    connections.push(db);
    // One row for this one synthetic action. Restart never grants a replacement.
    if (connections.length === 1) {
      db.exec(`CREATE TABLE action(state TEXT NOT NULL, revoked INTEGER NOT NULL);
               INSERT INTO action VALUES ('approved', 0)`);
    } else {
      db.exec(`UPDATE action SET state = CASE WHEN state = 'dispatched' THEN 'unknown' ELSE 'retired' END
               WHERE state IN ('approved','spent','connecting','dispatched')`);
    }
    const change = db.prepare('UPDATE action SET state=? WHERE state=? AND revoked=0');
    // Each phase has one attempt. A failed check burns the remaining right.
    function step(from, to) {
      const allowed = eligible();
      const changed = change.run(allowed ? to : 'denied', from).changes;
      return allowed && changed === 1;
    }
    return {
      state: () => db.prepare('SELECT state FROM action').get().state,
      revoke: () =>
        db
          .prepare(
            `UPDATE action SET revoked=1, state='revoked'
        WHERE state IN ('approved','spent','connecting') AND revoked=0`,
          )
          .run().changes === 1,
      // Opaque continuations model private host execution. No public phase RPC.
      begin(...args) {
        if (args.length || !step('approved', 'spent')) return null;
        return function firstHop() {
          if (!step('spent', 'connecting')) return null;
          hops.connect++;
          return function dispatch() {
            if (!step('connecting', 'dispatched')) return false;
            hops.target++;
            return true;
          };
        };
      },
    };
  }
  return { control, hops, worker: boot(), restart: boot };
}
