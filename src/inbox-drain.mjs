// The drainer for committed-but-unadmitted Inbox continuations (design §8 "Handoff windows": pause + item + notice).
//
// An answered question commits its receipt and the intent to admit its continuation in one transaction
// (`src/inbox-store.mjs`), so the obligation survives a crash between them. This discharges it: one turn per intent,
// admitted under the intent's own ID as the idempotency key, so a retry after a restart - or a second answer for the same
// item - produces exactly one continuation.
//
// It is its own module for one reason: this loop must not be able to take the worker down. It runs on a timer (and, on a
// worker whose tick is off, on the traffic that drains what is owed), `void`-ed, with no caller to catch anything, so a
// rejection here is a process exit that interrupts every in-flight turn. The
// escape was real and specific - a transient failure while admitting a continuation weakened the database for the *next*
// call too, and the `retry` that records that failure was itself inside the catch block. One lock, and every turn in the
// pod died with the answer that had already been given.
//
// So: nothing a single intent does may escape, and nothing the drain does may reject. A failure is (a) the intent staying
// pending, which is its default state and the durable obligation, and (b) at most one line per intent saying so - never
// the answer's text, which is the owner's own words about their own household.
const MAX_REPORTED = 512;

export function createInboxDrainer({
  inbox, turns, store, agent: agentId, record, now = Date.now, log = console,
} = {}) {
  let draining = false;
  // Set by a drain request that arrives while a pass is running. That pass read `pending()` before the request's obligation
  // existed, so without this the request would be dropped and the obligation would wait for the next tick - which is exactly
  // what a worker with `MANOLO_INBOX_DRAIN_MS=0` does not have. A coalesced second pass is what makes traffic a guarantee.
  let again = false;
  // Reported once per intent, not once per tick. An intent whose own retry bookkeeping also throws would otherwise log on
  // every tick for as long as the failure lasted, which is how a log becomes noise an operator stops reading.
  const reported = new Set();
  const reportOnce = id => {
    if (reported.has(id)) return;
    if (reported.size >= MAX_REPORTED) reported.clear();
    reported.add(id);
    log.error('Manolo inbox continuation was not admitted; it stays pending.');
  };

  // One obligation, answering whether it was discharged. The only outcomes are "discharged" and "still pending": a throw
  // here is caught here, and the retry bookkeeping that records it is itself guarded, so neither can end the loop. The
  // answer is returned rather than thrown because the caller needs it to know whether another pass could make progress.
  async function discharge(intent) {
    const scope = { owner: intent.owner, agent: agentId };
    try {
      // The answer continues the same orchestrator conversation, with the same policy it was admitted under: a question can
      // only be asked from a work-session turn, so its continuation is one too.
      const result = await turns.put(intent.pi_turn, {
        sessionId: store.sessionKey(scope), text: intent.text, workSessions: true,
      });
      // Written only after the turn service accepted it, and idempotent under the continuation's own ID: a replay of this
      // intent re-reads the same row instead of admitting a second turn.
      store.admit({ ...scope, clientId: intent.id, piTurn: intent.pi_turn, text: intent.text, continuation: true });
      record(intent.owner, intent.id, result);
      inbox.admitted(intent.id);
      reported.delete(intent.id);
      return true;
    } catch {
      // A transient failure keeps the intent; one that cannot ever succeed keeps retrying under a bounded local backoff
      // rather than losing an answer the owner has already given.
      try {
        inbox.retry(intent.id, { now: now() });
      } catch {
        // The failure that needed recording could not be recorded. The intent is still pending - that is the default
        // state and the durable obligation - so nothing is lost by giving up on the bookkeeping for this tick, and
        // nothing is gained by throwing from here.
      }
      reportOnce(intent.id);
      return false;
    }
  }

  // One pass over everything due at the moment it starts, answering how many obligations it discharged. The only outcomes
  // are "discharged" and "still pending": a failure to read the list is a pass that did nothing, and the next one retries
  // rather than throwing.
  async function pass() {
    let intents;
    try {
      intents = inbox.pending(now());
    } catch {
      return 0;
    }
    if (!Array.isArray(intents)) return 0;
    let discharged = 0;
    for (const intent of intents) {
      try {
        if (await discharge(intent) === true) discharged += 1;
      } catch {
        // `discharge` already guards everything inside it; this is the floor, so no single intent can end the loop.
      }
    }
    return discharged;
  }

  return {
    /**
     * One drain: a pass over the due intents, then another pass while there is a reason for one - an obligation that
     * committed while the previous pass was running (its snapshot could not contain it) or a request that arrived during
     * it. Never rejects: the timer calls it with `void`, so a rejection would be an unhandled one and a process exit, and
     * an HTTP handler calls it the same way for the same reason. `pending()` is read under the same guard; a locked
     * database at the top of a pass is the transient failure the next one retries.
     */
    async drain() {
      if (draining) {
        again = true;
        return;
      }
      draining = true;
      try {
        // No `await` between the condition and the flags being read, so a request cannot slip in unseen: everything that
        // marks `again` does so inside a pass. Terminating, because a discharged obligation leaves the due set for good
        // (`admitted` flips its state) and a failed one records a future deadline, so each pass either shrinks what is
        // left to do or finds nothing to do at all - the loop cannot spin on the same failure.
        let discharged;
        do {
          again = false;
          discharged = await pass();
        } while (again || discharged > 0);
      } finally {
        draining = false;
        again = false;
      }
    },
  };
}
