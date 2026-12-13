import { submissionIdentity } from './task-store.mjs';

// Task notices, in the pod that owns both halves of them (design §6, §11 D8).
//
// A notice is a row in `task_events`, projected into the originating conversation's next turn. `turn_notices` - written in
// the same transaction as the turn row that carried them - is the **authority**; the ledger's `delivered_at`/`submission_id`
// stamp is a **projection** of it. They cannot share a transaction: the turn store and the ledger are two connections to one
// file, Pi exposes no raw SQL inside `commit`, and there is no savepoint. So the design is one authority, one projection, a
// durable **claim** that serialises selection, and a repair - never a claim that two connections committed together.
//
// Three callers, one each: the admission claims what the turn may carry, the same admission stamps what it did carry, and
// startup repairs anything a crash left between the two.

// What the next turn of this conversation may carry, claimed for that turn in one ledger transaction. Selection used to be a
// pure read, which let two admissions of the same conversation select the same sequence before either had committed; the
// claim is what makes a sequence selectable once. A turn is required because the claim has to name its owner: an admission
// that cannot say which turn it is gets nothing, rather than consuming a notice nobody can attribute. `beforeAdmission` is the
// caller's own verified fact that Pi does not hold the turn yet: a turn Pi already holds was prompted without these notices,
// so selecting them for it would stamp notices that turn never carried.
export function selectNotices(ledger, { workSessions, sessionId, turn, piTurn, beforeAdmission = false, now, viewer, activeOwners } = {}) {
  if (workSessions !== true || typeof sessionId !== 'string' || sessionId.length === 0) return [];
  if (typeof turn !== 'string' || turn.length === 0) return [];
  if (beforeAdmission !== true) return [];
  return ledger.claimNotices(sessionId, {
    turn, piTurn, beforeAdmission, ...(now !== undefined && { now }),
    ...(viewer !== undefined && { viewer }), ...(activeOwners !== undefined && { activeOwners }),
  });
}

// The text and the identities travel together: the text is what the model reads, and only the identities can be stamped, so
// a caller cannot mark delivered a notice it did not assemble into the prompt.
export function attachNotices(body, notices) {
  body.taskNotices = notices.map(note => note.text);
  body.noticeIds = notices.map(note => note.seq);
  return body;
}

// The projection of one admission. The authoritative record is read back from the turn store rather than taken from the
// caller, so a notice is stamped only for a turn that actually carried it, and a replay of a turn that already exists stamps
// nothing because that turn carried nothing new. The stamp names the Pi submission, which is what "bound to the submission,
// not the conversation" means in the ledger.
//
// A legacy replay has no Pi receipt. Only for that format may the frozen legacy claim stand in for the authority.
export function stampCarried({ ledger, turns, owner, agent, clientId, submissionId, turn, legacyReplay = false, now = undefined }) {
  // Pi may hand the identity back as a number; the projection records one normalised text, so the guard is on the normal form.
  if (submissionIdentity(submissionId) === undefined || typeof turn !== 'string' || turn.length === 0) return 0;
  const carried = turns.notices({ owner, agent, id: clientId });
  const seqs = carried.length > 0 || !legacyReplay ? carried : ledger.noticeClaimsFor(turn, { legacyOnly: true });
  if (seqs.length === 0) return 0;
  return ledger.stampNotices({ seqs, submissionId, turnId: clientId, turn, ...(now !== undefined && { now }) });
}

// Keyset pagination lets startup finish the repair without loading the full history.
function* batches(read) {
  for (let after = null, batch; (batch = read(after)).length > 0; after = batch.at(-1).seq) yield* batch;
}

// The repair of §6, in two halves, both driven from what is durable.
//
//   1. The authority: every notice `turn_notices` says an admitted turn carried but the projection has not recorded.
//   2. The claim with no authority row: Pi's co-committed receipt names the precise sequences its submission carried.
//      If the turn exists without that sequence, release it; if it never admitted, release an expired reservation.
//      Old claims predate the exact receipt and are inferred from their own turn's admission, never another turn's.
//
// Startup calls this before any ingress can admit a turn. Thus an absent Pi record cannot become admitted between
// the read and classification/expiry; a read that throws is not absence and must not allow startup to proceed.
export async function repairNotices({ ledger, resolveAdmission, now, staleMs = 600_000 }) {
  for (let batch; (batch = ledger.unclassifiedNoticeTurns()).length > 0;) {
    for (const { turn, admission_turn } of batch) {
      ledger.classifyNoticeTurn(turn, (await resolveAdmission(admission_turn)) !== undefined);
    }
  }

  let stamped = 0;
  const time = now === undefined ? {} : { now };
  for (const { seq, turn, pi_turn } of batches(after => ledger.unstampedNotices(after))) {
    const admission = await resolveAdmission(pi_turn);
    if (!admission) continue;
    stamped += ledger.stampNotices({ seqs: [seq], submissionId: admission.submissionId, turnId: turn, turn, ...time });
  }
  for (const { seq, turn, pi_turn, admission_turn, before_admission, created_at } of batches(after => ledger.noticeClaims(after))) {
    const admission = before_admission === 1 ? await resolveAdmission(admission_turn) : undefined;
    const receipt = admission?.noticeReceipt;
    const carried = receipt?.turn === turn && receipt.seqs.includes(seq);
    const legacy = pi_turn === null && receipt === undefined;
    if (admission && (carried || legacy)) {
      stamped += ledger.stampNotices({ seqs: [seq], submissionId: admission.submissionId, turnId: turn, turn, ...time });
      continue;
    }
    // An admitted turn with no matching receipt is conclusive. Otherwise preserve the age rule for abandoned claims.
    const expired = now !== undefined && Date.parse(created_at) + staleMs <= now;
    if (admission || expired) ledger.releaseNotices({ seqs: [seq], turn });
  }
  return stamped;
}
