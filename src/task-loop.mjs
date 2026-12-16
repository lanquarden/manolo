// The pod's Task scheduler (design §4, §5). The relay's `runTasks` loop is gone with the wire, and what replaces it is the
// order below: the tombstone first, then the obligations it wrote, then a read of what is actually live, then the tick.
//
// The loop owns *when*; `task-tools.mjs` owns *what* (admitting a submission, continuing a blocked execution, aborting a
// conversation). That split is deliberate: the recovery order is the protocol, so it is one readable function here, and
// every step it calls is idempotent, because a crash between any two of them re-runs the same order on the same rows.
//
//   before ingress: repair notices
//   start:  re-abort -> reconcile intents -> reattach -> promote child waits -> offer root outcomes -> tick every intervalMs
//   tick:   renew or reclaim live leases -> discharge or retry abort debts -> drive owed admissions -> promote parked child
//           waits -> claim new work -> offer root outcomes
//
// Nothing here decides that an execution died. A lease expiry only decides what to *ask* Pi, and Pi's own answer - an abort
// that reports `already_placed`, `aborted` or `settled` - is what authorises a renewal, a re-submission or an outcome
// (design §11 D5). Every write goes through the ledger, which is the only owner of Task state.

import { setImmediate } from 'node:timers/promises';
import { repairNotices as repairNoticeProjection } from './task-notices.mjs';

export function createTaskLoop({ store, tasks, now = Date.now, intervalMs = 500, limit = 8, onError = () => {}, paused = () => false,
  conversationOutcome }) {
  let timer;
  let stopping = false;
  let ticking = false;
  let current;

  // One pass at a time. A pass awaits Pi, so without this guard a slow read would overlap the next tick and the same
  // submission could be asked about twice - which is survivable (every step is idempotent) but makes the failure modes of a
  // slow harness indistinguishable from a bug in the order.
  async function guarded(pass) {
    if (ticking) return current;
    ticking = true;
    current = pass();
    try {
      await current;
    } catch (error) {
      onError(error);
    } finally {
      ticking = false;
    }
  }

  // Step 2 of §5: every cancelled row that still owes an abort is handed to Pi before anything is read from it, so the
  // replay Pi's own `resume()` performs is fenced by a tombstone that is already durable. A row whose debt cannot be
  // discharged stays owed and is retried behind a local backoff; one that can never be met again is discharged by reason.
  async function reAbort() {
    for (const task of store.dueAbort(now())) {
      if (stopping) return;
      const result = await tasks.abort(task).catch(() => ({ outcome: 'retry' }));
      if (result.outcome === 'discharged') store.dischargeAbort({ taskId: task.id, reason: result.reason, now: now() });
      else store.retryAbort({ taskId: task.id, now: now() });
    }
  }

  // Step 3 of §5: every running row whose admission never recorded a submission re-drives with its recorded execution
  // identity. A start is re-admitted under the requestId it was minted with (Pi returns the existing submission if it
  // already holds it) and a resume re-delivers its answer to the parked call; neither mints a second child.
  async function reconcileIntents() {
    for (const task of store.dueIntents(now(), limit)) {
      if (stopping) return;
      await tasks.dispatch(task).catch(() => ({ outcome: 'retry' }));
    }
  }

  // Step 4 of §5: for each admitted execution, read the submission the ledger recorded. A child that finished during the
  // crash is settled from its own result before anything is reclaimed, and a child Pi still owns has its lease renewed and
  // its watcher attached. Only the executor can answer this, so the whole decision is one call.
  async function reattach() {
    for (const task of store.dueLease(now(), limit)) {
      if (stopping) return;
      await tasks.reattach(task).catch(() => ({ outcome: 'retry' }));
    }
  }

  // The projection repair of §6: `turn_notices` is the authority and `task_events.delivered_at` is its projection. A crash
  // between admitting the turn that carried a notice and stamping the message row is repaired here, from the authority,
  // instead of the notice being redelivered to the next turn.
  async function repairNotices() {
    return repairNoticeProjection({
      ledger: store, now: now(),
      resolveAdmission: turn => tasks.turnAdmission(turn),
    });
  }

  // A parked parent whose child has finished. The pass is the ledger's own bounded reconciliation: only child-wait rows whose
  // parent is already parked are candidates, and each is woken by the FIFO event its *own scoped* lookup reports, so an Inbox
  // park, a queued resume or another owner's row can never be selected here. It admits nothing itself - the wake is dispatched
  // by the ordinary intent pass that follows, from the sequence this pass froze.
  async function promoteWaits() {
    const childWaits = store.waits;
    const events = store.parentEvents;
    if (typeof childWaits?.promoteChildWaits !== 'function' || typeof events?.pending !== 'function') return [];
    // A scoped lookup is per row and refuses a row that is no longer its receiver's. One row's silence is not this pass's
    // answer, so a refusal reads as "no event yet" for that row and the lap continues.
    const pendingEvent = args => { try { return events.pending(args); } catch { return undefined; } };
    try {
      return childWaits.promoteChildWaits({ now: now(), limit, pendingEvent });
    } catch (error) {
      onError(error);
      return [];
    }
  }

  // The Conversation's outbox (design §6): the terminal root outcomes the ledger says are still owed and no receipt answers.
  // The ledger names the candidates; this pass only asks Pi and writes back what Pi answered, and it is bounded by the same
  // `limit` as every other pass. The event id is the ledger's own sequence-derived id and Pi's `requestId`, so a retry after
  // a lost acknowledgement finds the submission Pi already holds and returns that same identity - nothing here polls, and no
  // second entry is placed. A reply that does not name this exact event, this exact Conversation and a submission is no
  // receipt at all: the store records a deferral, which is its persisted local backoff, rather than a delivery. Each event's
  // failure is that event's, so the roots behind it in the batch are still offered.
  //
  // A paused worker holds turns, and an update is an input into one, so the pass waits with the tick instead of admitting
  // into a worker that is being replaced. The candidates stay due for the next pass.
  async function pumpConversationOutcomes() {
    if (typeof store.dueConversationOutcomes !== 'function' || typeof conversationOutcome !== 'function') return [];
    if (paused()) return [];
    const recorded = [];
    const settle = (event, submissionId) => {
      try {
        recorded.push(store.recordConversationOutcome({
          seq: event.seq, sessionId: event.sessionId, conversationId: event.conversationId,
          submissionId, now: now(),
        }));
      } catch (error) {
        onError(error);
      }
    };
    for (const event of store.dueConversationOutcomes(now(), limit)) {
      if (stopping) return recorded;
      let submissionId;
      try {
        const receipt = await conversationOutcome(event);
        // The receipt is the admission, never this pass's belief: it has to name the same event and the same Conversation and
        // carry the submission that accepted it. Anything else is recorded as the deferral the store already models.
        if (receipt && typeof receipt === 'object' && receipt.eventId === event.eventId
          && receipt.conversationId === event.conversationId
          && receipt.submissionId !== undefined && receipt.submissionId !== null && receipt.submissionId !== '') {
          submissionId = receipt.submissionId;
        }
      } catch (error) {
        onError(error);
      }
      // Pi can already hold the next write transaction when admission resolves. Let its
      // SQLite microtasks commit before the ledger's synchronous BEGIN blocks this thread.
      await setImmediate();
      settle(event, submissionId);
    }
    return recorded;
  }

  // Deterministic plan edge/binding/condition advancement (#95) with 0 model calls: runs inside terminal ledger commits
  // and here before claimNew so a crash or restart also reconciles any pending plan steps before claiming queued work.
  async function reconcilePlans() {
    if (typeof store.reconcilePlanSteps !== 'function') return { updated: 0, released: [], blocked: [] };
    try {
      return store.reconcilePlanSteps({ now: now() });
    } catch (error) {
      onError(error);
      return { updated: 0, released: [], blocked: [] };
    }
  }

  // New work. The claim is one transaction that mints the execution and records the admission it owes, so this pass only
  // has to hand each claimed row to the executor; a failure there leaves the obligation durable for the next pass.
  async function claimNew() {
    for (let slot = 0; slot < limit; slot += 1) {
      if (stopping) return;
      const task = store.claim(now());
      if (!task) return;
      await tasks.dispatch(task).catch(() => ({ outcome: 'retry' }));
    }
  }

  // Step 5, and the steady state: lease, debt, obligation, new work. The lease pass asks Pi about every live submission whose
  // claim horizon has passed; the tick renews the ones still owned and reclaims only the ones Pi says are not.
  async function tick() {
    for (const task of store.dueLease(now(), limit)) {
      if (stopping) return;
      await tasks.reattach(task).catch(() => ({ outcome: 'retry' }));
    }
    if (!stopping) tasks.retryWatches?.(limit);
    await reAbort();
    await reconcileIntents();
    // Before claims: a parked parent with a pending outcome becomes a queued wake, and the claim below picks it up in this same
    // pass. Nothing is promoted while the `waiting` row still holds a person's Inbox turn.
    await promoteWaits();
    await reconcilePlans();
    await claimNew();
    // Last, so a root this pass settled is offered in the same pass rather than waiting a whole interval.
    await pumpConversationOutcomes();
  }

  return {
    async start() {
      await reAbort();
      await reconcileIntents();
      // Watching is passive. The abort probe in reattach could withdraw a queued input;
      // keep it exclusively for expired leases, even on a cold start.
      if (tasks.restoreWatch) {
        for (const task of store.liveWatches(now(), limit)) {
          if (stopping) return;
          tasks.restoreWatch(task);
        }
      }
      await reattach();
      // A child that finished while this pod was down is now a pending outcome; promoting it here means the restart re-drives
      // the wake instead of leaving the parent parked until the first tick.
      await promoteWaits();
      await reconcilePlans();
      // A root that finished while this pod was down is owed to its Conversation now, exactly as its recovery passes left it.
      await pumpConversationOutcomes();
      const beat = () => { if (!paused()) void guarded(tick); };
      // `intervalMs` of 0 means "no tick", the same convention the Inbox drainer uses: the recovery passes above still ran,
      // which is what a test needs when it drives the tick itself.
      if (intervalMs > 0) {
        timer = setInterval(beat, Math.max(intervalMs, 20));
        timer.unref?.();
      }
      // One pass straight away, so a restart does not wait a whole interval before settling work that already finished.
      beat();
    },
    // The passes are exposed for the crash tests: a test drives one step at a time and asserts what it wrote, rather than
    // sleeping and hoping a timer ran.
    tick: () => guarded(tick),
    // The pass that is running, so a caller can wait for the immediate one `start` fires instead of polling a clock. It
    // never throws: the pass's own errors are the loop's, reported through `onError`.
    idle: () => (ticking && current ? current.catch(() => {}) : Promise.resolve()),
    claimNew,
    reAbort,
    reconcileIntents,
    reattach,
    promoteWaits,
    reconcilePlans,
    pumpConversationOutcomes,
    repairNotices,
    stop() {
      stopping = true;
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
