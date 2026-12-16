// #95 synthetic proof only. No listener, Board client, Task admission or runtime switch.
import { execFile } from 'node:child_process'
import { verify } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual, promisify } from 'node:util'
import { canonical, digestOf, materializeReviewBinding } from '../../src/plan-declaration.mjs'
import { openTaskGit } from '../../src/task-git.mjs'
import { executionKey, obligationKey } from './board-fairness.mjs'

const exec = promisify(execFile)
const refuse = code => ({ ok: false, code })
const identifier = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(value)
const sha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)

// Only operator fixture paths enter Git. Neither a URL nor a ref is a wire field.
export function reviewArtifact({ boardId, boardTaskId, claimEpoch, publisher, consumer, sourceKey, sourceTaskId,
  repository, base, commit }) {
  return Object.freeze({ kind: 'manolo.pilot.review.v1', source: executionKey({ boardId, boardTaskId, claimEpoch }),
    publisher, consumer, sourceKey, sourceTaskId, repository, base, commit })
}

// `pin` and `publicKey` are independently supplied local policy for exactly one publication.
// Only the JSON artifact and detached signature are foreign. A copied Board result proves nothing.
export async function bindReviewArtifact({ dataDir, pin, publicKey, remote, handoff }, artifact, signature) {
  if (!pin || publicKey?.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519' ||
      ![remote, handoff].every(path => typeof path === 'string' && isAbsolute(path)) ||
      ![pin.publisher, pin.consumer, pin.sourceKey].every(identifier) || pin.publisher === pin.consumer ||
      typeof pin.sourceTaskId !== 'string' || !/^[0-9a-f]{32}$/.test(pin.sourceTaskId) ||
      typeof pin.repository !== 'string' || !/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9_.-]*$/.test(pin.repository) ||
      !sha(pin.base) || !sha(pin.commit) || pin.base === pin.commit) return refuse('untrusted_scope')

  let expected
  try { expected = reviewArtifact(pin) } catch { return refuse('untrusted_scope') }
  if (!isDeepStrictEqual(artifact, expected)) return refuse('artifact_mismatch')
  if (!Buffer.isBuffer(signature) || !verify(null, Buffer.from(canonical(expected)), publicKey, signature)) {
    return refuse('untrusted_publisher')
  }
  const { source, sourceTaskId, sourceKey, repository, base, commit } = expected
  const obligation = obligationKey(pin)
  const digest = digestOf(expected)
  const reviewId = digest.slice(0, 32)
  const git = openTaskGit({ dataDir })
  const receipts = new DatabaseSync(join(dataDir, 'review-artifacts.sqlite'))
  try {
    receipts.exec(`CREATE TABLE IF NOT EXISTS verified (
      source TEXT PRIMARY KEY, digest TEXT NOT NULL, obligation TEXT NOT NULL, sha TEXT NOT NULL,
      UNIQUE (obligation, sha)) STRICT`)
    const prior = receipts.prepare('SELECT digest FROM verified WHERE source = ?').get(source)
    if (prior && prior.digest !== digest) return refuse('artifact_conflict')
    const replay = receipts.prepare('SELECT 1 FROM verified WHERE obligation = ? AND sha = ?').get(obligation, commit)
    if (replay) return refuse('duplicate_review_replay')

    // prepareReview also knows how to consult a retained *local* Task. Never resolve a foreign id that way.
    if (await git.readMeta(sourceTaskId) !== undefined) return refuse('local_source_collision')
    const ref = `refs/heads/task/${sourceTaskId}`
    let tip
    try {
      const object = await exec('git', ['--git-dir', remote, 'cat-file', '-t', base])
      if (object.stdout.trim() !== 'commit') return refuse('repository_or_handoff_missing')
      const { stdout } = await exec('git', ['ls-remote', '--exit-code', '--', handoff, ref], { cwd: dataDir })
      tip = stdout.trim().split('\t')[0]
    } catch { return refuse('repository_or_handoff_missing') }
    const result = materializeReviewBinding({ sourceKey, handoff: { repository, base, commit },
      expectedRepository: { remote: repository, baseSha: base }, observedBranchTip: tip })
    if (!result.ok) return refuse(result.code)

    const workspace = await git.prepareReview(reviewId, { name: repository, remote, base: 'main', handoff },
      { sourceTaskId, baseSha: base, commit, handoff })
    const finish = await git.checkFinish(reviewId)
    if (workspace.remote !== remote || workspace.handoff !== handoff || workspace.repository !== repository ||
        !finish.ok || !finish.unchanged || finish.commit !== commit || finish.base !== base ||
        finish.review?.sourceTaskId !== sourceTaskId || finish.review.commit !== commit || finish.review.baseSha !== base) {
      return refuse('checkout_mismatch')
    }
    const saved = receipts.prepare('INSERT OR IGNORE INTO verified VALUES (?, ?, ?, ?)').run(source, digest, obligation, commit)
    if (!saved.changes) return refuse('duplicate_review_replay')
    return Object.freeze({ ok: true, source, digest, reviewId, binding: result.binding })
  } catch (error) {
    return refuse(error.code === 'review_commit_missing' ? error.code : 'verification_failed')
  } finally { receipts.close() }
}
