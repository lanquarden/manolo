// Isolated issuer. No HTTP entry point or runtime worker key. The grant and
// sealed snapshot come from the personal pod, never a Board label or reply.
import { execFileSync } from 'node:child_process'
import { createHash, sign } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { outcomeBytes, outcomeNote } from '../../src/board-outcome.mjs'
import { verifyBlueprintSnapshot } from '../../src/work-blueprints.mjs'
import { publicFinishCommitment } from './cancel-finish-receipts.mjs'

// Also the Pi request ID. The relay admission signature binds the input and
// this exact assignment, not just a task number on some Board.
export function finishTurn(grant) {
  const { instance, board, channel, id, epoch, assigned, agent, actor, base, snapshot } = grant
  return createHash('sha256').update(JSON.stringify(['pilot.shared.finish.v1', instance, board,
    channel, id, epoch, assigned, agent, actor, base, snapshot.revision])).digest('hex')
}

function requireEvidence(ok) {
  if (!ok) throw new Error('Public finish evidence unavailable')
}

// Produce a receipt only from the same authorized attempt and accepted finish.
// The pilot's contract is one clean, direct child of the admitted git base.
// "passed" here certifies that check, not a review, merge or owner decision.
export function preparePublicFinish({ db, receipts, grant, attempt, privateKey, repo }) {
  const { taskId, executionId, submissionId } = attempt
  const { agent, actor, assigned, board, id, epoch, base } = grant
  const row = db.prepare(`SELECT owner, agent, origin_turn_id, execution_id, admitted_submission_id,
    admission_pending, admission_withdrawn, status, finish_accepted_at, handoff_evidence,
    blueprint_id, blueprint_revision, blueprint_snapshot, profile_snapshot, review_snapshot
    FROM task_ledger WHERE id=?`).get(taskId)
  requireEvidence(row && row.owner === agent && row.agent === agent && row.origin_turn_id === finishTurn(grant)
    && row.status === 'done' && row.finish_accepted_at && !row.review_snapshot
    && executionId && submissionId && row.execution_id === executionId
    && row.admitted_submission_id === submissionId && !row.admission_pending && !row.admission_withdrawn)
  const pin = verifyBlueprintSnapshot(JSON.parse(row.blueprint_snapshot))
  // Only a locally approved public tuple may leave the worker. A syntactically
  // valid model name in an otherwise valid snapshot isn't a disclosure grant.
  requireEvidence(grant.publicPin && pin.id === grant.publicPin.blueprint
    && pin.profile?.id === grant.publicPin.profile && pin.profile?.model === grant.publicPin.model)
  requireEvidence(pin.id === row.blueprint_id && pin.revision === row.blueprint_revision
    && pin.revision === grant.snapshot.revision && pin.profile && pin.catalogRevision
    && isDeepStrictEqual(pin.profile, JSON.parse(row.profile_snapshot)))
  const evidence = JSON.parse(row.handoff_evidence)
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  requireEvidence(evidence?.base === base && /^[0-9a-f]{40}$/.test(base)
    && git('rev-list', '--parents', '-1', 'HEAD') === `${evidence.commit} ${base}`
    && !git('status', '--porcelain'))
  const facts = {
    board, boardTaskId: id, taskId, executionId, submissionId, outcomeKind: 'finish',
    commitSha: evidence.commit, baseSha: base, externalEffectCommitted: true,
    claimGeneration: epoch, boardEpoch: epoch, reconciler: assigned,
  }
  const note = outcomeNote({
    agent, actor, blueprint: pin.id, catalogRevision: pin.catalogRevision, revision: pin.revision,
    profile: pin.profile.id, model: pin.profile.model, outcome: 'passed',
  }, publicFinishCommitment(facts))
  requireEvidence(privateKey?.asymmetricKeyType === 'ed25519' && privateKey.type === 'private')
  const signature = sign(null, outcomeBytes(grant, note), privateKey).toString('base64url')
  return receipts.prepare({ ...facts, signedResult: note + ':' + signature })
}
