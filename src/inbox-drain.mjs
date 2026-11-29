// The drainer for committed-but-unadmitted Inbox continuations (design §8 "Handoff windows": pause + item + notice).
//
// An answered question commits its receipt and the intent to admit its continuation in one transaction
// (`src/inbox-store.mjs`), so the obligation survives a crash between them. This discharges it: one turn per intent,
// admitted under the intent's own ID as the idempotency key, so a retry after a restart - or a second answer for the same
// item - produces exactly one continuation.
//
// It is its own module for one reason: this loop must not be able to take the worker down. It runs on a timer, `void`-ed,
// with no caller to catch anything, so a rejection here is a process exit that interrupts every in-flight turn. The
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
  // Reported once per intent, not once per tick. An intent whose own retry bookkeeping also throws would otherwise log on
  // every tick for as long as the failure lasted, which is how a log becomes noise an operator stops reading.
  const reported = new Set();
  const reportOnce = id => {
    if (reported.has(id)) return;
    if (reported.size >= MAX_REPORTED) reported.clear();
    reported.add(id);
    log.error('Manolo inbox continuation was not admitted; it stays pending.');
  };

  // One obligation. The only outcomes are "discharged" and "still pending": a throw here is caught by the caller, and the
  // retry bookkeeping that records it is itself guarded, so neither can end the loop.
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
    }
  }

  return {
    /**
     * One pass over the due intents. Never rejects: the timer calls it with `void`, so a rejection would be an unhandled
     * one and a process exit. `pending()` is read under the same guard for the same reason - a locked database at the top
     * of the loop is the transient failure the next tick retries.
     */
    async drain() {
      if (draining) return;
      draining = true;
      try {
        let intents;
        try {
          intents = inbox.pending(now());
        } catch {
          return;
        }
        if (!Array.isArray(intents)) return;
        for (const intent of intents) {
          try {
            await discharge(intent);
          } catch {
            // `discharge` already guards everything inside it; this is the floor, so no single intent can end the loop.
          }
        }
      } finally {
        draining = false;
      }
    },
  };
}
