import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { normaliseInboxBody } from '../src/inbox-body.mjs'
import {
  MAX_PLAN_EVIDENCE_BYTES,
  PLAN_EVIDENCE_MODE,
  renderPlanEvidence,
  writePlanEvidence,
} from '../pilots/board/plan-evidence.mjs'

// The #97 evidence snapshot's contract, proved without a Board and without a clock. Three properties matter, and each
// case below is about one of them: the page shows only observations that were really made (and says so where one was
// not), every value it prints fits a closed shape so no private text can ride along, and the result is a read-only
// report body the existing Inbox renderer accepts. A test that would still pass after a workspace path, an instruction
// marker or an assignment leaked is not one of these.

const REPOSITORY = 'lanquarden/manolo'
const BASE = '0'.repeat(40)
const COMMIT = index => String(index).repeat(40)
const MARKERS = ['PRIVATE-PROMPT-MARKER', 'PRIVATE-TOOL-MARKER', '/home/ada', 'sk-secret']
const VERDICTS = ['go', 'go_with_nits']

// The 11-step #97 shape, with the two gate observations the pilot actually makes: blocked on `no_go`/`unstated`, then
// released after corrected commits were re-reviewed.
function observations(overrides = {}) {
  const steps = []
  for (let index = 1; index <= 5; index += 1) {
    steps.push({ key: `impl-${index}`, blueprint: 'impl', needs: [], requires: {}, state: 'completed' })
  }
  for (let index = 1; index <= 5; index += 1) {
    steps.push({ key: `review-${index}`, blueprint: 'review', needs: [`impl-${index}`], requires: {}, state: 'completed' })
  }
  const requires = {}
  for (let index = 1; index <= 5; index += 1) requires[`review-${index}.verdict`] = VERDICTS
  steps.push({
    key: 'integration',
    blueprint: 'integrate',
    needs: [1, 2, 3, 4, 5].map((index) => `review-${index}`),
    requires,
    state: 'completed',
  })
  const conditions = (observed) => [1, 2, 3, 4, 5].map((index) => ({
    targetKey: `review-${index}`,
    accepted: VERDICTS,
    observed: observed[index - 1],
    code: observed[index - 1] === 'no_go'
      ? 'verdict_rejected'
      : observed[index - 1] === 'unstated' ? 'unstated_verdict' : 'satisfied',
  }))
  return {
    plan: { board: 'private/plan', stepCount: 11, payloadDigest: 'a'.repeat(64) },
    steps,
    dependencies: [
      {
        case: 'initial',
        ready: ['impl-1', 'impl-2', 'impl-3', 'impl-4', 'impl-5'],
        waiting: [
          ...steps.slice(5, 10).map((step, index) => ({
            key: step.key,
            reason: 'prerequisite_pending',
            dependencies: [{ key: `impl-${index + 1}`, status: 'waiting' }],
          })),
          {
            key: 'integration',
            reason: 'prerequisite_pending',
            dependencies: [1, 2, 3, 4, 5].map((index) => ({ key: `review-${index}`, status: 'waiting' })),
          },
        ],
        blocked: [],
      },
      {
        case: 'after_implementations',
        ready: [1, 2, 3, 4, 5].map((index) => `review-${index}`),
        waiting: [{
          key: 'integration',
          reason: 'prerequisite_pending',
          dependencies: [1, 2, 3, 4, 5].map((index) => ({ key: `review-${index}`, status: 'ready' })),
        }],
        blocked: [],
      },
      {
        case: 'failed_prerequisite',
        ready: [],
        waiting: [],
        blocked: [{ key: 'review-1', reason: 'prerequisite_failed', dependencies: ['impl-1'] }],
      },
    ],
    bindings: {
      // Five first-round reviews plus the two re-reviews of corrected commits: 7 bindings, each named by its own review
      // key and carrying the verdict that review actually recorded.
      accepted: [
        ...[1, 2, 3, 4, 5].map((index) => ({
          sourceKey: `impl-${index}`,
          reviewKey: `review-${index}`,
          repository: REPOSITORY,
          base: BASE,
          commit: COMMIT(index),
          verdict: ['go', 'go_with_nits', 'no_go', 'go', 'unstated'][index - 1],
        })),
        {
          sourceKey: 'impl-3',
          reviewKey: 'review-3-r2',
          repository: REPOSITORY,
          base: BASE,
          commit: 'c'.repeat(40),
          verdict: 'go',
          corrected: true,
        },
        {
          sourceKey: 'impl-5',
          reviewKey: 'review-5-r2',
          repository: REPOSITORY,
          base: BASE,
          commit: 'e'.repeat(40),
          verdict: 'go_with_nits',
          corrected: true,
        },
      ],
      refused: [
        { case: 'missing_handoff', code: 'handoff_missing' },
        { case: 'mutable_base', code: 'invalid_handoff_base' },
        { case: 'moved_tip', code: 'branch_tip_moved' },
        { case: 'wrong_repository', code: 'repository_mismatch' },
        { case: 'duplicate_replay', code: 'duplicate_review_replay' },
      ],
    },
    gates: [
      {
        case: 'blocked_verdicts',
        stepKey: 'integration',
        released: false,
        blockingKeys: ['review-3', 'review-5'],
        exceptionId: `plan-exc:integration:${'b'.repeat(32)}`,
        authority: { merge: false, deploy: false },
        conditions: conditions(['go', 'go_with_nits', 'no_go', 'go', 'unstated']),
      },
      {
        case: 'released_after_remediation',
        stepKey: 'integration',
        released: true,
        blockingKeys: [],
        authority: { merge: false, deploy: false },
        conditions: conditions(['go', 'go_with_nits', 'go', 'go', 'go_with_nits']),
      },
    ],
    ...overrides,
  }
}

async function scratch(context) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-plan-evidence-'))
  context.after(() => rm(dir, { recursive: true, force: true }).catch(() => {}))
  return dir
}

test('every step, its needs edge, the exact bound handoff and the required verdicts are on the page', () => {
  const markdown = renderPlanEvidence(observations())

  assert.match(markdown, /^# Pilot snapshot: #97 declarative plan\n/)
  for (let index = 1; index <= 5; index += 1) {
    assert.ok(markdown.includes(`\`impl-${index}\``), `impl-${index} is listed`)
    assert.ok(markdown.includes(`- \`review-${index}\` — blueprint \`review\`; needs \`impl-${index}\``),
      `review-${index} names its needs edge`)
    assert.ok(markdown.includes(`- Review \`review-${index}\` of \`impl-${index}\`: repository \`${REPOSITORY}\`, base \`${BASE}\`, commit \`${COMMIT(index)}\``),
      `impl-${index} shows the exact bound repository, base and commit`)
  }
  // Every accepted binding is on the page, and there are 7: 5 first-round reviews and both corrected re-reviews.
  assert.equal(markdown.split('- Review `').length - 1, 7, '7 accepted bindings')
  assert.ok(markdown.includes(
    `- Review \`review-3-r2\` of \`impl-3\` (re-review after a corrected commit): repository \`${REPOSITORY}\`, `
    + `base \`${BASE}\`, commit \`${'c'.repeat(40)}\`, recorded verdict \`go\`.`,
  ))
  assert.ok(markdown.includes(
    `- Review \`review-5-r2\` of \`impl-5\` (re-review after a corrected commit): repository \`${REPOSITORY}\`, `
    + `base \`${BASE}\`, commit \`${'e'.repeat(40)}\`, recorded verdict \`go_with_nits\`.`,
  ))
  // The first-round verdicts are the ones those reviews recorded, including the corrected-away `no_go` and `unstated`.
  assert.ok(markdown.includes(`- Review \`review-3\` of \`impl-3\`: repository \`${REPOSITORY}\`, base \`${BASE}\`, commit \`${COMMIT(3)}\`, recorded verdict \`no_go\`.`))
  assert.ok(markdown.includes(`- Review \`review-5\` of \`impl-5\`: repository \`${REPOSITORY}\`, base \`${BASE}\`, commit \`${COMMIT(5)}\`, recorded verdict \`unstated\`.`))
  assert.ok(markdown.includes(
    '- `integration` — blueprint `integrate`; needs `review-1`, `review-2`, `review-3`, `review-4`, `review-5`; '
    + 'requires `review-1.verdict` in [`go`, `go_with_nits`], `review-2.verdict` in [`go`, `go_with_nits`], '
    + '`review-3.verdict` in [`go`, `go_with_nits`], `review-4.verdict` in [`go`, `go_with_nits`], '
    + '`review-5.verdict` in [`go`, `go_with_nits`]; observed state `completed`.',
  ))
  assert.ok(markdown.includes('- blocking keys: `review-3`, `review-5`'))
  assert.ok(markdown.includes('- `review-3.verdict` in [`go`, `go_with_nits`]: observed `no_go`, refused `verdict_rejected`'))
  assert.ok(markdown.includes('- `review-5.verdict` in [`go`, `go_with_nits`]: observed `unstated`, refused `unstated_verdict`'))
  assert.ok(markdown.includes('### Negative: a failed prerequisite'))
  assert.ok(markdown.includes('blocked: `review-1` (`prerequisite_failed` on `impl-1`)'))
  assert.ok(markdown.includes('### Refused handoffs'))
  assert.ok(markdown.includes('- replayed review of the same commit: `duplicate_review_replay`'))
  // Released is not approval: the page reports the gate's own authority values, which stay false.
  assert.ok(markdown.includes('- released: `true`'))
  assert.ok(markdown.includes('- authority: merge `false`, deploy `false`'))
  assert.ok(markdown.includes('## Non-claims'))
  assert.ok(!markdown.includes('not observed in this run'), 'a snapshot with every section has no gap line')
})

test('the snapshot is a bounded report body the real Inbox renderer accepts', () => {
  const markdown = renderPlanEvidence(observations())
  const body = normaliseInboxBody(markdown)

  assert.equal(body.markdown, markdown)
  assert.deepEqual(body.images, [])
  assert.ok(Buffer.byteLength(markdown, 'utf8') <= MAX_PLAN_EVIDENCE_BYTES)
  assert.ok(!markdown.includes(']('), 'no Markdown link or image')
  assert.ok(!markdown.includes('!['), 'no Markdown image')
  assert.ok(!/<[A-Za-z]/.test(markdown), 'no raw HTML')
})

test('text the page never renders cannot leak, even when it is planted in the observation', () => {
  const planted = {
    assignment: MARKERS.join(' '),
    instructions: MARKERS.join(' '),
    tools: MARKERS,
    labels: { 'manolo.blueprint': 'PRIVATE-PROMPT-MARKER' },
    workspace: '/home/ada/private/wt',
    title: 'sk-secret title',
    actor: 'PRIVATE-TOOL-MARKER',
  }
  const base = observations()
  const markdown = renderPlanEvidence({
    ...base,
    plan: { ...base.plan, ...planted },
    steps: base.steps.map((step) => ({ ...step, ...planted })),
    bindings: {
      ...base.bindings,
      accepted: base.bindings.accepted.map((binding) => ({ ...binding, ...planted })),
    },
    gates: base.gates.map((gate) => ({ ...gate, ...planted })),
    dependencies: base.dependencies.map((entry) => ({ ...entry, ...planted })),
  })

  for (const marker of MARKERS) {
    assert.ok(!markdown.includes(marker), `${marker} is absent`)
  }
  // The values that are rendered still are.
  assert.ok(markdown.includes(`repository \`${REPOSITORY}\``))
})

test('an unsafe value in a rendered field is refused, and the refusal writes nothing', async (t) => {
  const dir = await scratch(t)
  const cases = [
    ['unsafe_step_key', observations({ steps: [{ key: '../../home/ada', blueprint: 'impl' }] })],
    ['unsafe_payload_digest', observations({ plan: { board: 'private/plan', stepCount: 11, payloadDigest: '/home/ada/secret' } })],
    ['unsafe_repository', observations({
      bindings: { accepted: [{ sourceKey: 'impl-1', reviewKey: 'review-1', repository: '/home/ada/private', base: BASE, commit: COMMIT(1), verdict: 'go' }], refused: [] },
    })],
    ['unsafe_review_key', observations({
      bindings: { accepted: [{ sourceKey: 'impl-1', reviewKey: '../../home/ada', repository: REPOSITORY, base: BASE, commit: COMMIT(1), verdict: 'go' }], refused: [] },
    })],
    ['unsafe_binding_verdict', observations({
      bindings: { accepted: [{ sourceKey: 'impl-1', reviewKey: 'review-1', repository: REPOSITORY, base: BASE, commit: COMMIT(1), verdict: 'PRIVATE-PROMPT-MARKER' }], refused: [] },
    })],
    ['unsafe_board_channel', observations({ plan: { board: 'private/../plan', stepCount: 11, payloadDigest: 'a'.repeat(64) } })],
    ['unsafe_dependency_reason', observations({
      dependencies: [{ case: 'initial', ready: [], waiting: [], blocked: [{ key: 'review-1', reason: 'PRIVATE-PROMPT-MARKER', dependencies: ['impl-1'] }] }],
    })],
  ]
  for (const [index, [code, snapshot]] of cases.entries()) {
    assert.throws(() => renderPlanEvidence(snapshot), (error) => error.code === code, `case ${index} refuses with ${code}`)
    const path = join(dir, `refused-${index}.md`)
    await assert.rejects(() => writePlanEvidence(path, snapshot), (error) => error.code === code)
    await assert.rejects(() => stat(path), (error) => error.code === 'ENOENT', `case ${index} wrote no file`)
  }
})

test('an unknown case is refused instead of inventing a section title', () => {
  assert.throws(
    () => renderPlanEvidence(observations({ dependencies: [{ case: 'overrides', ready: [], waiting: [], blocked: [] }] })),
    (error) => error.code === 'unknown_dependency_case',
  )
  assert.throws(
    () => renderPlanEvidence(observations({ bindings: { accepted: [], refused: [{ case: 'overrides', code: 'handoff_missing' }] } })),
    (error) => error.code === 'unknown_binding_case',
  )
  assert.throws(
    () => renderPlanEvidence(observations({ gates: [{ case: 'overrides' }] })),
    (error) => error.code === 'unknown_gate_case',
  )
})

test('an observation the run did not make says so instead of being filled in', () => {
  const markdown = renderPlanEvidence({
    plan: { board: 'private/plan', stepCount: 1, payloadDigest: 'a'.repeat(64) },
    steps: [{ key: 'impl-1', blueprint: 'impl' }],
  })

  assert.ok(markdown.includes('- `impl-1` — blueprint `impl`; needs none; requires none; observed state `not observed`.'))
  assert.equal(markdown.split('- not observed in this run.').length - 1, 3, 'dependencies, bindings and gates')
  assert.ok(!markdown.includes('ready: `'), 'no dependency evaluation was invented')
})

test('the 16 KiB body bound is enforced, not truncated', () => {
  const needs = Array.from({ length: 20 }, (_, index) => `${'n'.repeat(60)}${index}`)
  const steps = Array.from({ length: 100 }, (_, index) => ({
    key: `s${'x'.repeat(60)}${index}`,
    blueprint: 'impl',
    needs,
    state: 'completed',
  }))
  assert.throws(
    () => renderPlanEvidence(observations({ steps, plan: { board: 'private/plan', stepCount: 100, payloadDigest: 'a'.repeat(64) } })),
    (error) => error.code === 'evidence_too_large' && /^evidence_too_large: \d+$/.test(error.message),
  )
})

test('the file is created read-only and a path is used once, never overwritten', async (t) => {
  const dir = await scratch(t)
  const path = join(dir, 'manolo-97-plan.md')
  const snapshot = observations()

  const first = await writePlanEvidence(path, snapshot)
  assert.equal(first.mode, PLAN_EVIDENCE_MODE)
  assert.equal((await stat(path)).mode & 0o777, PLAN_EVIDENCE_MODE)
  const written = await readFile(path, 'utf8')
  assert.equal(written, renderPlanEvidence(snapshot))
  assert.equal(first.bytes, Buffer.byteLength(written, 'utf8'))
  assert.equal((await stat(path)).mode & 0o222, 0, 'no write bit for anyone')

  // The exclusive create is the refusal: a second run must take a fresh path, and it leaves the first snapshot alone.
  await assert.rejects(() => writePlanEvidence(path, snapshot), (error) => error.code === 'evidence_path_exists')
  assert.equal(await readFile(path, 'utf8'), written)
  assert.equal((await stat(path)).mode & 0o777, PLAN_EVIDENCE_MODE)

  const fresh = await writePlanEvidence(join(dir, 'manolo-97-plan-run2.md'), snapshot)
  assert.equal(fresh.bytes, first.bytes)
  assert.equal((await stat(fresh.path)).mode & 0o777, PLAN_EVIDENCE_MODE)
})

test('a snapshot is never written through a symlink or into a directory', async (t) => {
  const dir = await scratch(t)
  const target = join(dir, 'target.md')
  await writeFile(target, 'do not overwrite me\n', 'utf8')
  const link = join(dir, 'link.md')
  await symlink(target, link)
  await assert.rejects(() => writePlanEvidence(link, observations()), (error) => error.code === 'evidence_path_exists')
  assert.equal(await readFile(target, 'utf8'), 'do not overwrite me\n')

  const directory = join(dir, 'directory.md')
  await mkdir(directory)
  await assert.rejects(() => writePlanEvidence(directory, observations()), (error) => error.code === 'evidence_path_exists')
  assert.ok((await stat(directory)).isDirectory(), 'the directory is still a directory')
})
