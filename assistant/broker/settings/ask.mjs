// One synthetic proposal per disposable ledger. No credential, provider or dispatch API.
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export function provisionAsk(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE rehearsal(id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL);
             INSERT INTO rehearsal VALUES(1,'ready')`);
  } finally { db.close(); }
}

function check(ok) {
  if (!ok) throw Error('unavailable');
}

export function askTrial({ file, inventory, authority, ref, now = Date.now, pause = async () => {} }) {
  const db = new DatabaseSync(file);
  let pending;
  let reads = 0;
  const state = () => db.prepare('SELECT state FROM rehearsal WHERE id=1').get()?.state;
  const move = db.prepare('UPDATE rehearsal SET state=? WHERE id=1 AND state=?');
  const step = (from, to) => check(move.run(to, from).changes === 1);
  // Reopen never recreates authority, or retries a possible side effect.
  db.exec(`PRAGMA synchronous=FULL;
           UPDATE rehearsal SET state='retired' WHERE state='review';
           UPDATE rehearsal SET state='unknown' WHERE state IN ('spent','dispatch')`);

  async function scope(actor, live) {
    const a = structuredClone(authority());
    check(a.owner && a.owner === actor?.person && actor.signIn && a.live === true);
    check(a.home === 'first' && a.requester === 'Private project / Lead / task 7' && a.generation === 1);
    const item = await inventory.recheck(ref);
    check(live() === true && isDeepStrictEqual(a, authority()));
    check(item.policy === 'Ask');
    return {
      home: a.home, requester: a.requester, generation: a.generation, audience: 'Owner only',
      action: 'GET', destination: 'https://status.invalid/v1/health', parameters: 'None',
      name: item.name, ref, version: item.version, revision: item.revision,
    };
  }
  async function review(actor, _args, live = () => true, admission) {
    const details = await scope(actor, live);
    const issued = now();
    check(Number.isSafeInteger(issued));
    step('ready', 'review');
    const snapshot = Object.freeze({ ...details, request: randomUUID(), issued, expires: issued + 30000 });
    pending = { snapshot, admission, person: actor.person, signIn: actor.signIn, start: performance.now() };
    return snapshot;
  }
  async function decide(actor, input, live = () => true, admission) {
    const current = pending;
    check(current && admission === current.admission && actor?.person === current.person && actor.signIn === current.signIn);
    check(['approve', 'deny'].includes(input?.decision) &&
      isDeepStrictEqual(input, { decision: input.decision, review: current.snapshot }));
    pending = undefined;
    const { issued, expires, request } = current.snapshot;
    async function advance(from, to) {
      const details = await scope(actor, live);
      check(isDeepStrictEqual({ ...details, issued, expires, request }, current.snapshot));
      // Do not await between the last policy check and this simulated effect.
      // Another local writer can revoke before this fence, not inside it.
      await inventory.fence(ref, current.snapshot.revision, item => {
        const a = authority();
        check(item.policy === 'Ask' && a.live === true && a.owner === current.person &&
          a.home === details.home && a.generation === details.generation && a.requester === details.requester);
        const at = now();
        check(Number.isSafeInteger(at) && at >= issued && at < expires && performance.now() - current.start < 30000);
        check(live() === true);
        step(from, to);
        if (to === 'dispatch') reads++; // Entire simulated effect.
      });
    }
    if (input.decision === 'deny') {
      step('review', 'denied');
      return { status: 'denied' };
    }
    try {
      await advance('review', 'spent');
      await pause('spent');
      await advance('spent', 'dispatch');
      await pause('dispatch');
      await advance('dispatch', 'done');
      return { status: 'done' };
    } catch {
      db.exec(`UPDATE rehearsal SET state='retired' WHERE state='review';
               UPDATE rehearsal SET state='unknown' WHERE state IN ('spent','dispatch')`);
      if (state() === 'unknown') return { status: 'unknown' };
      throw Error('unavailable');
    }
  }
  return { review, decide, state, reads: () => reads, close: () => db.close() };
}
