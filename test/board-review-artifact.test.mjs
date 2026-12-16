import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { bindReviewArtifact, reviewArtifact } from '../pilots/board/review-artifact.mjs'
import { canonical } from '../src/plan-declaration.mjs'
import { openTaskGit } from '../src/task-git.mjs'

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
const sourceTaskId = 'a'.repeat(32)

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'manolo-artifact-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const remote = join(root, 'upstream.git')
  const handoff = join(root, 'fork.git')
  const dataDir = join(root, 'reviewer')
  mkdirSync(dataDir)
  const commitFile = (path, body) => {
    writeFileSync(join(path, 'sample'), body)
    git(path, 'add', 'sample')
    git(path, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-m', body)
  }
  git(root, 'init', '-b', 'main', 'seed')
  commitFile(join(root, 'seed'), 'base')
  git(root, 'clone', '--bare', 'seed', remote)
  git(root, 'init', '--bare', handoff)
  const producer = openTaskGit({ dataDir: join(root, 'producer') })
  const consumer = openTaskGit({ dataDir })
  const repository = 'fixture/sample'
  const workspace = await producer.prepare(sourceTaskId, { remote, handoff, name: repository, base: 'main' })
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const signature = artifact => sign(null, Buffer.from(canonical(artifact)), privateKey)
  async function publish(claimEpoch, body) {
    commitFile(workspace.path, body)
    git(workspace.path, 'push', handoff, `HEAD:refs/heads/${workspace.branch}`)
    const finish = await producer.checkFinish(sourceTaskId)
    assert.equal(finish.ok, true)
    assert.equal(finish.handoff, handoff)
    const pin = { boardId: 'demo', boardTaskId: 'step42', claimEpoch, publisher: 'ada', consumer: 'bob',
      sourceKey: 'impl', sourceTaskId, repository, base: workspace.baseSha, commit: finish.commit }
    const policy = { dataDir, pin, publicKey, remote, handoff }
    const artifact = reviewArtifact({ ...pin, base: finish.base })
    return { policy, artifact, proof: signature(artifact) }
  }
  return { publish, signature, consumer, remote, handoff, workspace, root }
}

test('only the authorized publisher and closed, exactly pinned evidence can reach Git', async t => {
  const { publish, signature, workspace, root, consumer } = await fixture(t)
  const { policy, artifact, proof } = await publish(1, 'first')
  const reject = async (policy, evidence, sig, code) => {
    assert.deepEqual(await bindReviewArtifact(policy, evidence, sig), { ok: false, code })
  }
  await reject({ ...policy, handoff: undefined }, artifact, proof, 'untrusted_scope')
  await reject({ ...policy, publicKey: undefined }, artifact, proof, 'untrusted_scope')
  await reject({ ...policy, publicKey: generateKeyPairSync('ed25519').publicKey }, artifact, proof, 'untrusted_publisher')
  await reject(policy, artifact, undefined, 'untrusted_publisher')
  for (const change of [{ publisher: 'other' }, { consumer: 'other' }, { source: 'board-exec:elsewhere:step42:1' },
    { sourceKey: 'other' }, { sourceTaskId: 'b'.repeat(32) }, { repository: 'wrong/sample' },
    { base: artifact.commit }, { commit: artifact.base }, { base: 'main' }, { commit: 'HEAD' },
    { repository: workspace.path }, { path: workspace.path }, { handoff: workspace.path }, { branch: workspace.branch }]) {
    const altered = { ...artifact, ...change }
    await reject(policy, altered, signature(altered), 'artifact_mismatch')
  }
  const missing = join(root, 'empty.git')
  git(root, 'init', '--bare', missing)
  for (const key of ['remote', 'handoff']) {
    await reject({ ...policy, [key]: missing }, artifact, proof, 'repository_or_handoff_missing')
  }
  // Advertise the right SHA but withhold the object. The producer's private store still has it.
  mkdirSync(join(missing, 'refs/heads/task'))
  writeFileSync(join(missing, 'refs/heads/task', sourceTaskId), `${artifact.commit}\n`)
  await reject({ ...policy, handoff: missing }, artifact, proof, 'review_commit_missing')
  await consumer.prepare(sourceTaskId, { remote: policy.remote, handoff: policy.handoff, base: 'main' })
  await reject(policy, artifact, proof, 'local_source_collision')
})

test('independent Git stores: real exact fetch, durable replay refusal and a fresh corrected review', async t => {
  const { publish, signature, consumer, remote, workspace } = await fixture(t)
  const { policy, artifact, proof } = await publish(1, 'first')
  assert.throws(() => git(remote, 'cat-file', '-e', artifact.commit))
  assert.ok(!await consumer.readMeta(sourceTaskId))
  const accepted = await bindReviewArtifact(policy, structuredClone(artifact), proof)
  assert.equal(accepted.ok, true, accepted.code)
  assert.deepEqual(accepted.binding, { sourceKey: 'impl', repository: artifact.repository,
    base: artifact.base, commit: artifact.commit, immutable: true })
  assert.ok(!JSON.stringify(accepted).includes(workspace.path))
  const original = await consumer.assertWorkspace(accepted.reviewId)
  assert.notEqual(original.mirror, workspace.mirror)
  assert.equal(git(original.path, 'rev-parse', `refs/manolo/pinned/${artifact.commit}`), artifact.commit)
  assert.equal(git(original.path, 'show', `${artifact.base}:sample`), 'base')
  assert.equal((await bindReviewArtifact(policy, artifact, proof)).code, 'duplicate_review_replay')
  const retry = { ...policy.pin, claimEpoch: 2 }
  const repeated = reviewArtifact(retry)
  assert.equal((await bindReviewArtifact({ ...policy, pin: retry }, repeated, signature(repeated))).code, 'duplicate_review_replay')

  const next = await publish(2, 'correction')
  const changed = { ...artifact, commit: next.artifact.commit }
  const changedPolicy = { ...policy, pin: { ...policy.pin, commit: changed.commit } }
  assert.equal((await bindReviewArtifact(changedPolicy, changed, proof)).code, 'untrusted_publisher')
  assert.equal((await bindReviewArtifact(changedPolicy, changed, signature(changed))).code, 'artifact_conflict')
  const corrected = await bindReviewArtifact(next.policy, next.artifact, next.proof)
  assert.equal(corrected.ok, true, corrected.code)
  assert.notEqual(corrected.reviewId, accepted.reviewId)
  const review = await consumer.assertWorkspace(corrected.reviewId)
  assert.equal(git(review.path, 'rev-parse', 'HEAD'), next.artifact.commit)
  assert.equal(git(review.path, 'show', 'HEAD:sample'), 'correction')
  assert.equal(git(original.path, 'rev-parse', 'HEAD'), artifact.commit)
})

test('a moved handoff tip refuses even a reachable, signed ancestor', async t => {
  const { publish } = await fixture(t)
  const { policy, artifact, proof } = await publish(1, 'first')
  await publish(2, 'moved')
  assert.deepEqual(await bindReviewArtifact(policy, artifact, proof), { ok: false, code: 'branch_tip_moved' })
})
