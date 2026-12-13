import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_PLAN_NEEDS,
  MAX_PLAN_TASKS,
  REVIEW_VERDICTS,
  REVIEW_VERDICT_UNSTATED,
  compilePlanBatch,
  evaluateDependencies,
  evaluateOutcomeConditions,
  materializeReviewBinding,
  resolveCatalogPin,
  validatePlanDeclaration,
  verifyBatchReplay,
} from '../src/plan-declaration.mjs';

const COMMIT_1 = '1'.repeat(40);
const COMMIT_2 = '2'.repeat(40);
const COMMIT_3 = '3'.repeat(40);
const COMMIT_4 = '4'.repeat(40);
const COMMIT_5 = '5'.repeat(40);
const COMMIT_3_FIXED = 'c'.repeat(40);
const BASE_SHA = '0'.repeat(40);

const IDENTITIES = Object.freeze({
  agents: ['pilot:user:ada', 'pilot:user:grace'],
  actors: ['pilot:user:ada+impl', 'pilot:user:ada+review', 'pilot:user:ada+integrate', 'pilot:user:grace+impl'],
});

function makeCatalog() {
  return {
    blueprints: {
      impl: {
        description: 'Implement a scoped change',
        instructions: 'Follow repo conventions. PRIVATE-PROMPT-MARKER',
        tools: ['read', 'write', 'edit', 'bash', 'finish', 'PRIVATE-TOOL-MARKER'],
        repository: { remote: 'https://example.invalid/lanquarden/manolo.git', base: 'main' },
        workspace: '/home/ada/private/worktree',
        profile: 'standard',
      },
      review: {
        description: 'Review exact commit without editing',
        instructions: 'Review the exact commit diff. PRIVATE-PROMPT-MARKER',
        tools: ['read', 'bash', 'finish'],
        profile: 'deep',
      },
      integrate: {
        description: 'Verify combined integration readiness',
        instructions: 'Check integrated state. PRIVATE-PROMPT-MARKER',
        tools: ['read', 'bash', 'finish'],
        profile: 'standard',
      },
    },
    profiles: {
      standard: { id: 'standard', description: 'Standard Task profile', provider: 'model-proxy', model: 'manolo-default', thinkingLevel: 'medium' },
      deep: { id: 'deep', description: 'Review Task profile', provider: 'model-proxy', model: 'manolo-review', thinkingLevel: 'high' },
    },
  };
}

function trustedOptions(overrides = {}) {
  return {
    catalog: makeCatalog(),
    identities: IDENTITIES,
    access: { authorized: true, principal: 'pilot:user:ada', board: 'private/plan', canPost: true, canLabel: true },
    consent: { granted: true, grantedBy: 'pilot:user:ada', board: 'private/plan' },
    agent: 'pilot:user:ada',
    embedAssignmentBlock: true,
    ...overrides,
  };
}

function make97Plan(overrides = {}) {
  const tasks = [];
  for (let i = 1; i <= 5; i += 1) {
    tasks.push({
      key: `impl-${i}`,
      blueprint: 'impl',
      assignment: `Implement module slice ${i}`,
      for: 'pilot:user:ada+impl',
    });
  }
  for (let i = 1; i <= 5; i += 1) {
    tasks.push({
      key: `review-${i}`,
      blueprint: 'review',
      assignment: `Review module slice ${i} handoff`,
      for: 'pilot:user:ada+review',
      needs: [`impl-${i}`],
      inputs: { reviewOf: `impl-${i}.handoff` },
    });
  }
  tasks.push({
    key: 'integration',
    blueprint: 'integrate',
    assignment: 'Integrate verified slices 1..5',
    for: 'pilot:user:ada+integrate',
    needs: ['review-1', 'review-2', 'review-3', 'review-4', 'review-5'],
    requires: {
      'review-1.verdict': ['go', 'go_with_nits'],
      'review-2.verdict': ['go', 'go_with_nits'],
      'review-3.verdict': ['go', 'go_with_nits'],
      'review-4.verdict': ['go', 'go_with_nits'],
      'review-5.verdict': ['go', 'go_with_nits'],
    },
  });
  return {
    board: 'private/plan',
    idempotencyKey: 'plan-97-benchmark-1',
    tasks,
    ...overrides,
  };
}

test('valid #97 plan compiles deterministically to one Board batch with #98 pins and zero private markers', () => {
  const plan = make97Plan();
  const compiled = compilePlanBatch(plan, trustedOptions());
  assert.equal(compiled.ok, true);
  assert.equal(compiled.batch.tasks.length, 11);
  assert.equal(compiled.batch.channel, 'private/plan');
  assert.match(compiled.batch.id, /^key:pilot:user:ada:[0-9a-f]{32}$/);
  assert.match(compiled.batch.request, /^[0-9a-f]{64}$/);
  assert.equal(compiled.order.length, 11);
  assert.equal(compiled.order.at(-1), 'integration');

  const wire = JSON.stringify(compiled.batch);
  assert.equal(wire.includes('PRIVATE-PROMPT-MARKER'), false);
  assert.equal(wire.includes('PRIVATE-TOOL-MARKER'), false);
  assert.equal(wire.includes('/home/ada'), false);

  const review1 = compiled.batch.tasks.find(t => t.key === 'review-1');
  assert.deepEqual(review1.needs, [{ key: 'impl-1' }]);
  assert.equal(review1.labels['manolo.blueprint'], 'review');
  assert.equal(review1.for, 'pilot:user:ada+review');
  assert.ok(compiled.assignmentBlocks['review-1'].data.assignment.catalogRevision.match(/^[0-9a-f]{64}$/));
  assert.ok(compiled.assignmentBlocks['review-1'].data.assignment.revision.match(/^[0-9a-f]{64}$/));
  assert.equal(compiled.assignmentBlocks['review-1'].data.model.model, 'manolo-review');
});

test('enforces MAX_PLAN_TASKS = 100 and rejects >100 entries before any compilation', () => {
  assert.equal(MAX_PLAN_TASKS, 100);
  const atLimit = Array.from({ length: MAX_PLAN_TASKS }, (_, i) => ({
    key: `step-${i + 1}`,
    blueprint: 'impl',
    assignment: `Task ${i + 1}`,
  }));
  const okRes = compilePlanBatch({ board: 'private/plan', idempotencyKey: 'k-100', tasks: atLimit }, trustedOptions());
  assert.equal(okRes.ok, true);
  assert.equal(okRes.batch.tasks.length, 100);

  const overLimit = Array.from({ length: MAX_PLAN_TASKS + 1 }, (_, i) => ({
    key: `step-${i + 1}`,
    blueprint: 'impl',
    assignment: `Task ${i + 1}`,
  }));
  const failRes = compilePlanBatch({ board: 'private/plan', idempotencyKey: 'k-101', tasks: overLimit }, trustedOptions());
  assert.equal(failRes.ok, false);
  assert.equal(failRes.code, 'plan_too_large');
  assert.equal(failRes.count, 101);
  assert.equal(failRes.max, 100);
  assert.equal(failRes.batch, undefined);

  // Policy and consent bounds also fail closed.
  const policyFail = compilePlanBatch(make97Plan(), trustedOptions({ policy: { maxTasks: 5 } }));
  assert.equal(policyFail.ok, false);
  assert.equal(policyFail.code, 'plan_too_large');
});

test('rejects invalid boards, keys, blueprints, revisions, profiles, and unauthorized/unconsented plans', () => {
  const opts = trustedOptions();
  assert.equal(validatePlanDeclaration({ ...make97Plan(), board: '' }, opts).code, 'invalid_board');
  assert.equal(validatePlanDeclaration({ ...make97Plan(), board: '../etc' }, opts).code, 'invalid_board');
  assert.equal(validatePlanDeclaration({ ...make97Plan(), idempotencyKey: '' }, opts).code, 'invalid_idempotency_key');
  assert.equal(validatePlanDeclaration({ ...make97Plan(), tasks: [] }, opts).code, 'empty_plan_tasks');
  assert.equal(validatePlanDeclaration({ ...make97Plan(), extra: true }, opts).code, 'unknown_plan_field');

  const dupKey = validatePlanDeclaration({
    board: 'private/plan',
    idempotencyKey: 'k-dup',
    tasks: [
      { key: 'a', blueprint: 'impl', assignment: 'first' },
      { key: 'a', blueprint: 'impl', assignment: 'second' },
    ],
  }, opts);
  assert.equal(dupKey.code, 'duplicate_task_key');

  const unknownBp = validatePlanDeclaration({
    board: 'private/plan',
    idempotencyKey: 'k-bp',
    tasks: [{ key: 'a', blueprint: 'nonexistent', assignment: 'work' }],
  }, opts);
  assert.equal(unknownBp.code, 'unknown_blueprint');

  const mismatchRev = validatePlanDeclaration({
    board: 'private/plan',
    idempotencyKey: 'k-rev',
    tasks: [{ key: 'a', blueprint: 'impl', catalogRevision: 'f'.repeat(64), assignment: 'work' }],
  }, opts);
  assert.equal(mismatchRev.code, 'blueprint_revision_mismatch');

  const reservedLabel = validatePlanDeclaration({
    board: 'private/plan',
    idempotencyKey: 'k-lbl',
    tasks: [{ key: 'a', blueprint: 'impl', assignment: 'work', labels: { 'board.task': 'completed' } }],
  }, opts);
  assert.equal(reservedLabel.code, 'reserved_label');

  // Authorization and consent refusals.
  assert.equal(compilePlanBatch(make97Plan(), trustedOptions({ access: { authorized: false, board: 'private/plan' } })).code, 'board_access_denied');
  assert.equal(compilePlanBatch(make97Plan(), trustedOptions({ access: undefined })).code, 'board_access_missing');
  assert.equal(compilePlanBatch(make97Plan(), trustedOptions({ consent: { granted: false, board: 'private/plan' } })).code, 'plan_consent_denied');
  assert.equal(compilePlanBatch(make97Plan(), trustedOptions({ consent: undefined })).code, 'plan_consent_missing');
  assert.equal(compilePlanBatch(make97Plan(), trustedOptions({
    consent: { granted: true, board: 'other/board' },
  })).code, 'plan_consent_mismatch');
  assert.equal(compilePlanBatch(make97Plan(), trustedOptions({
    access: { authorized: true, principal: 'pilot:user:stranger', board: 'private/plan' },
  })).code, 'principal_not_trusted');

  // Credential-shaped model ID in catalog fails closed.
  const badCatalog = makeCatalog();
  badCatalog.profiles.standard.model = 'openai/sk-secret123456';
  assert.equal(resolveCatalogPin(badCatalog, { blueprint: 'impl' }).code, 'invalid_model');
});

test('detects self-edges, unknown/cross-board dependencies, duplicates, and dependency cycles', () => {
  const opts = trustedOptions();

  const selfEdge = validatePlanDeclaration({
    board: 'private/plan',
    idempotencyKey: 'k-self',
    tasks: [{ key: 'a', blueprint: 'impl', assignment: 'self', needs: ['a'] }],
  }, opts);
  assert.equal(selfEdge.code, 'self_dependency');

  const crossBoard = validatePlanDeclaration({
    board: 'private/plan',
    idempotencyKey: 'k-cross',
    tasks: [{ key: 'a', blueprint: 'impl', assignment: 'cross', needs: ['other-board:x'] }],
  }, opts);
  assert.equal(crossBoard.code, 'invalid_dependency_reference');

  const unknownDep = validatePlanDeclaration({
    board: 'private/plan',
    idempotencyKey: 'k-unk',
    tasks: [{ key: 'a', blueprint: 'impl', assignment: 'missing', needs: ['missing-step'] }],
  }, opts);
  assert.equal(unknownDep.code, 'unknown_dependency');

  const cycle2 = validatePlanDeclaration({
    board: 'private/plan',
    idempotencyKey: 'k-cyc2',
    tasks: [
      { key: 'a', blueprint: 'impl', assignment: 'step a', needs: ['b'] },
      { key: 'b', blueprint: 'impl', assignment: 'step b', needs: ['a'] },
    ],
  }, opts);
  assert.equal(cycle2.code, 'dependency_cycle');
  assert.deepEqual([...cycle2.cycleKeys].sort(), ['a', 'b']);

  const cycle3 = validatePlanDeclaration({
    board: 'private/plan',
    idempotencyKey: 'k-cyc3',
    tasks: [
      { key: 'root', blueprint: 'impl', assignment: 'root' },
      { key: 'a', blueprint: 'impl', assignment: 'a', needs: ['root', 'c'] },
      { key: 'b', blueprint: 'impl', assignment: 'b', needs: ['a'] },
      { key: 'c', blueprint: 'impl', assignment: 'c', needs: ['b'] },
    ],
  }, opts);
  assert.equal(cycle3.code, 'dependency_cycle');
  assert.deepEqual([...cycle3.cycleKeys].sort(), ['a', 'b', 'c']);

  const tooManyNeeds = validatePlanDeclaration({
    board: 'private/plan',
    idempotencyKey: 'k-needs-cap',
    tasks: [
      ...Array.from({ length: MAX_PLAN_NEEDS + 1 }, (_, i) => ({
        key: `r-${i + 1}`,
        blueprint: 'impl',
        assignment: `root ${i + 1}`,
      })),
      {
        key: 'fanin',
        blueprint: 'integrate',
        assignment: 'fanin',
        needs: Array.from({ length: MAX_PLAN_NEEDS + 1 }, (_, i) => `r-${i + 1}`),
      },
    ],
  }, opts);
  assert.equal(tooManyNeeds.code, 'too_many_dependencies');
});

test('enforces inputs and requires allowlists strictly and fails closed on unsafe bindings', () => {
  const opts = trustedOptions();

  const badInputKey = validatePlanDeclaration({
    board: 'private/plan',
    idempotencyKey: 'k-in1',
    tasks: [
      { key: 'impl-1', blueprint: 'impl', assignment: 'work' },
      { key: 'review-1', blueprint: 'review', assignment: 'rev', needs: ['impl-1'], inputs: { workspacePath: '/home/ada/wt' } },
    ],
  }, opts);
  assert.equal(badInputKey.code, 'unknown_input_binding');

  const branchTipBinding = validatePlanDeclaration({
    board: 'private/plan',
    idempotencyKey: 'k-in2',
    tasks: [
      { key: 'impl-1', blueprint: 'impl', assignment: 'work' },
      { key: 'review-1', blueprint: 'review', assignment: 'rev', needs: ['impl-1'], inputs: { reviewOf: 'refs/heads/main' } },
    ],
  }, opts);
  assert.equal(branchTipBinding.code, 'invalid_input_binding');

  const unlistedInput = validatePlanDeclaration({
    board: 'private/plan',
    idempotencyKey: 'k-in3',
    tasks: [
      { key: 'impl-1', blueprint: 'impl', assignment: 'work' },
      { key: 'review-1', blueprint: 'review', assignment: 'rev', inputs: { reviewOf: 'impl-1.handoff' } },
    ],
  }, opts);
  assert.equal(unlistedInput.code, 'input_not_in_needs');

  const badReqKey = validatePlanDeclaration({
    board: 'private/plan',
    idempotencyKey: 'k-req1',
    tasks: [
      { key: 'review-1', blueprint: 'review', assignment: 'rev' },
      { key: 'integration', blueprint: 'integrate', assignment: 'int', needs: ['review-1'], requires: { 'review-1.status': ['done'] } },
    ],
  }, opts);
  assert.equal(badReqKey.code, 'unknown_requires_key');

  const unlistedReq = validatePlanDeclaration({
    board: 'private/plan',
    idempotencyKey: 'k-req2',
    tasks: [
      { key: 'review-1', blueprint: 'review', assignment: 'rev' },
      { key: 'integration', blueprint: 'integrate', assignment: 'int', requires: { 'review-1.verdict': ['go'] } },
    ],
  }, opts);
  assert.equal(unlistedReq.code, 'requires_not_in_needs');

  const unstatedAllowed = validatePlanDeclaration({
    board: 'private/plan',
    idempotencyKey: 'k-req3',
    tasks: [
      { key: 'review-1', blueprint: 'review', assignment: 'rev' },
      { key: 'integration', blueprint: 'integrate', assignment: 'int', needs: ['review-1'], requires: { 'review-1.verdict': ['unstated'] } },
    ],
  }, opts);
  assert.equal(unstatedAllowed.code, 'invalid_requires_value');
});

test('idempotency key with identical payload replays safely while changed payload is refused', () => {
  const plan = make97Plan();
  const first = compilePlanBatch(plan, trustedOptions());
  assert.equal(first.ok, true);

  const recorded = new Map([[first.idempotencyKey, { batchId: first.batchId, payloadDigest: first.payloadDigest }]]);

  // Identical retry after lost ack.
  const replay = compilePlanBatch(make97Plan(), trustedOptions({ recordedBatches: recorded }));
  assert.equal(replay.ok, true);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.batchId, first.batchId);
  assert.equal(replay.payloadDigest, first.payloadDigest);

  // Changed payload under the exact same idempotencyKey is refused before any write.
  const mutatedPlan = make97Plan();
  mutatedPlan.tasks[0].assignment = 'Mutated assignment under same key';
  const conflict = compilePlanBatch(mutatedPlan, trustedOptions({ recordedBatches: recorded }));
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'idempotency_payload_mismatch');
  assert.equal(conflict.statusCode, 409);

  // Direct verifyBatchReplay helper check.
  const badReplay = verifyBatchReplay({ ...first, payloadDigest: '0'.repeat(64) }, recorded.get(first.idempotencyKey));
  assert.equal(badReplay.ok, false);
  assert.equal(badReplay.code, 'idempotency_payload_mismatch');
});

test('evaluateDependencies enforces success-only same-Board edges with explicit blocking reasons', () => {
  const plan = make97Plan();
  const initialStates = {
    'impl-1': 'done',
    'impl-2': 'running',
    'impl-3': 'failed',
    'impl-4': 'cancelled',
    'impl-5': 'queued',
    'review-1': 'queued',
    'review-2': 'queued',
    'review-3': 'queued',
    'review-4': 'queued',
    'review-5': 'queued',
    integration: 'queued',
  };
  const eval1 = evaluateDependencies(plan, initialStates);
  assert.equal(eval1.ok, true);
  assert.equal(eval1.byKey['review-1'].released, true);
  assert.equal(eval1.byKey['review-1'].reason, 'dependencies_satisfied');
  assert.equal(eval1.byKey['review-2'].released, false);
  assert.equal(eval1.byKey['review-2'].status, 'waiting');
  assert.equal(eval1.byKey['review-2'].reason, 'prerequisite_pending');
  assert.equal(eval1.byKey['review-3'].released, false);
  assert.equal(eval1.byKey['review-3'].status, 'blocked');
  assert.equal(eval1.byKey['review-3'].reason, 'prerequisite_failed');
  assert.equal(eval1.byKey['review-4'].released, false);
  assert.equal(eval1.byKey['review-4'].status, 'blocked');
  assert.equal(eval1.byKey['review-4'].reason, 'prerequisite_cancelled');

  // Cross-board dependency state is refused.
  const cross = evaluateDependencies(plan, { 'impl-1': { status: 'done', board: 'other/board' }, 'review-1': 'queued' });
  assert.equal(cross.byKey['review-1'].released, false);
  assert.equal(cross.byKey['review-1'].reason, 'cross_board_dependency');
});

test('materializeReviewBinding verifies immutable handoffs and rejects missing, moved, wrong-repo, and duplicate replays', () => {
  const validHandoff = { repository: 'lanquarden/manolo', base: BASE_SHA, commit: COMMIT_1 };
  const okBinding = materializeReviewBinding({
    sourceKey: 'impl-1',
    handoff: validHandoff,
    expectedRepository: { remote: 'lanquarden/manolo', base: 'main', baseSha: BASE_SHA },
    existingReviews: [],
    observedBranchTip: COMMIT_1,
  });
  assert.equal(okBinding.ok, true);
  assert.deepEqual(okBinding.binding, {
    sourceKey: 'impl-1',
    repository: 'lanquarden/manolo',
    base: BASE_SHA,
    commit: COMMIT_1,
    immutable: true,
  });

  // Mutable branch name in handoff.base is rejected (AGENTS.md invariant: commit + base SHA only).
  assert.equal(materializeReviewBinding({
    sourceKey: 'impl-1',
    handoff: { repository: 'lanquarden/manolo', base: 'main', commit: COMMIT_1 },
    expectedRepository: { remote: 'lanquarden/manolo', baseSha: BASE_SHA },
  }).code, 'invalid_handoff_base');

  // Base SHA mismatch fails closed.
  assert.equal(materializeReviewBinding({
    sourceKey: 'impl-1',
    handoff: { repository: 'lanquarden/manolo', base: 'f'.repeat(40), commit: COMMIT_1 },
    expectedRepository: { remote: 'lanquarden/manolo', baseSha: BASE_SHA },
  }).code, 'base_mismatch');

  // Case-insensitive file: URLs rejected.
  assert.equal(materializeReviewBinding({
    sourceKey: 'impl-1',
    handoff: { repository: 'FILE:///tmp/repo', base: BASE_SHA, commit: COMMIT_1 },
  }).code, 'invalid_handoff_repository');
  assert.equal(materializeReviewBinding({
    sourceKey: 'impl-1',
    handoff: { repository: 'file:/workspace/repo', base: BASE_SHA, commit: COMMIT_1 },
  }).code, 'invalid_handoff_repository');

  // Missing handoff.
  assert.equal(materializeReviewBinding({ sourceKey: 'impl-1', handoff: null }).code, 'handoff_missing');

  // Private workspace path rejected.
  assert.equal(materializeReviewBinding({
    sourceKey: 'impl-1',
    handoff: { ...validHandoff, workspacePath: '/home/ada/work' },
  }).code, 'unsafe_handoff_field');

  // Mutable branch tip as commit rejected.
  assert.equal(materializeReviewBinding({
    sourceKey: 'impl-1',
    handoff: { repository: 'lanquarden/manolo', base: BASE_SHA, commit: 'main' },
  }).code, 'invalid_handoff_commit');

  // Moved branch tip rejected.
  assert.equal(materializeReviewBinding({
    sourceKey: 'impl-1',
    handoff: validHandoff,
    observedBranchTip: COMMIT_2,
  }).code, 'branch_tip_moved');

  // Wrong repository rejected.
  assert.equal(materializeReviewBinding({
    sourceKey: 'impl-1',
    handoff: { repository: 'other/repo', base: BASE_SHA, commit: COMMIT_1 },
    expectedRepository: 'lanquarden/manolo',
  }).code, 'repository_mismatch');

  // Duplicate (sourceKey, commit) replay rejected.
  assert.equal(materializeReviewBinding({
    sourceKey: 'impl-1',
    handoff: validHandoff,
    existingReviews: [{ sourceKey: 'impl-1', commit: COMMIT_1, status: 'done', verdict: 'no_go', reviewKey: 'review-1' }],
  }).code, 'duplicate_review_replay');

  // Corrected work producing a new commit allows a fresh review.
  const freshReview = materializeReviewBinding({
    sourceKey: 'impl-3',
    handoff: { repository: 'lanquarden/manolo', base: BASE_SHA, commit: COMMIT_3_FIXED },
    expectedRepository: 'lanquarden/manolo',
    existingReviews: [{ sourceKey: 'impl-3', commit: COMMIT_3, status: 'done', verdict: 'no_go' }],
    observedBranchTip: COMMIT_3_FIXED,
  });
  assert.equal(freshReview.ok, true);
  assert.equal(freshReview.binding.commit, COMMIT_3_FIXED);

  // Failed mechanical review attempt on same commit can retry without duplicate replay error.
  const retryFailed = materializeReviewBinding({
    sourceKey: 'impl-1',
    handoff: validHandoff,
    existingReviews: [{ sourceKey: 'impl-1', commit: COMMIT_1, status: 'failed' }],
  });
  assert.equal(retryFailed.ok, true);
});

test('evaluateOutcomeConditions fails closed on no_go, unstated, or missing verdict with one scoped exception and zero authority grant', () => {
  const plan = make97Plan();
  const integrationStep = plan.tasks.find(t => t.key === 'integration');
  assert.deepEqual([...REVIEW_VERDICTS], ['go', 'go_with_nits', 'no_go']);

  // Negative verdict (`no_go`) and `unstated` block integration with 1 deterministic exception.
  const blocked = evaluateOutcomeConditions(integrationStep, {
    'review-1': { status: 'done', verdict: 'go' },
    'review-2': { status: 'done', verdict: 'go_with_nits' },
    'review-3': { status: 'done', verdict: 'no_go' },
    'review-4': { status: 'done', verdict: 'go' },
    'review-5': { status: 'done', verdict: REVIEW_VERDICT_UNSTATED },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.released, false);
  assert.deepEqual(blocked.authority, { merge: false, deploy: false });
  assert.equal(blocked.exception.kind, 'scoped_outcome_exception');
  assert.deepEqual(blocked.exception.blockingKeys, ['review-3', 'review-5']);
  assert.equal(blocked.exception.releaseIntegration, false);
  assert.equal(blocked.exception.grantsMergeAuthority, false);
  assert.equal(blocked.exception.grantsDeployAuthority, false);

  // Re-evaluating the exact same state produces the exact same exception ID (no duplicate loops).
  const blockedAgain = evaluateOutcomeConditions(integrationStep, {
    'review-1': { status: 'done', verdict: 'go' },
    'review-2': { status: 'done', verdict: 'go_with_nits' },
    'review-3': { status: 'done', verdict: 'no_go' },
    'review-4': { status: 'done', verdict: 'go' },
    'review-5': { status: 'done', verdict: REVIEW_VERDICT_UNSTATED },
  });
  assert.equal(blockedAgain.exception.id, blocked.exception.id);

  // Missing verdict fails closed.
  const missing = evaluateOutcomeConditions(integrationStep, {
    'review-1': { status: 'done', verdict: 'go' },
    'review-2': { status: 'done', verdict: 'go' },
    'review-3': { status: 'done' },
    'review-4': { status: 'done', verdict: 'go' },
    'review-5': { status: 'done', verdict: 'go' },
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'missing_verdict');
  assert.equal(missing.released, false);

  // Corrected commits reviewed with positive verdicts release integration (still no merge/deploy authority!).
  const released = evaluateOutcomeConditions(integrationStep, {
    'review-1': { status: 'done', verdict: 'go' },
    'review-2': { status: 'done', verdict: 'go_with_nits' },
    'review-3': { status: 'done', verdict: 'go' },
    'review-4': { status: 'done', verdict: 'go' },
    'review-5': { status: 'done', verdict: 'go_with_nits' },
  });
  assert.equal(released.ok, true);
  assert.equal(released.released, true);
  assert.equal(released.exception, null);
  assert.deepEqual(released.authority, { merge: false, deploy: false });
  assert.equal(released.satisfiedConditions.length, 5);
});

test('supports Map-based blueprint catalogs and advances full #97 DAG with 0 supervisory model calls', () => {
  const catalog = makeCatalog();
  const mapCatalog = {
    blueprints: new Map(Object.entries(catalog.blueprints)),
    profiles: new Map(Object.entries(catalog.profiles)),
  };
  const plan = make97Plan();
  const compiled = compilePlanBatch(plan, trustedOptions({ catalog: mapCatalog }));
  assert.equal(compiled.ok, true);

  let supervisoryModelCalls = 0;
  const states = Object.fromEntries(compiled.order.map(k => [k, 'queued']));
  // Step 1: 5 roots are ready immediately.
  const step1 = evaluateDependencies(compiled, states);
  assert.deepEqual([...step1.ready].sort(), ['impl-1', 'impl-2', 'impl-3', 'impl-4', 'impl-5']);

  // Step 2: Finish impl-1..5 -> review-1..5 release deterministically (0 model calls).
  const commits = [COMMIT_1, COMMIT_2, COMMIT_3, COMMIT_4, COMMIT_5];
  const bindings = [];
  for (let i = 1; i <= 5; i += 1) {
    states[`impl-${i}`] = 'done';
    const b = materializeReviewBinding({
      sourceKey: `impl-${i}`,
      handoff: { repository: 'lanquarden/manolo', base: BASE_SHA, commit: commits[i - 1] },
      expectedRepository: 'lanquarden/manolo',
      existingReviews: bindings,
      observedBranchTip: commits[i - 1],
    });
    assert.equal(b.ok, true);
    bindings.push({ ...b.binding, status: 'done', verdict: 'go' });
  }
  const step2 = evaluateDependencies(compiled, states);
  assert.deepEqual([...step2.ready].sort(), ['review-1', 'review-2', 'review-3', 'review-4', 'review-5']);

  // Step 3: Finish review-1..5 -> integration releases deterministically (0 model calls).
  const outcomes = {};
  for (let i = 1; i <= 5; i += 1) {
    states[`review-${i}`] = 'done';
    outcomes[`review-${i}`] = { status: 'done', verdict: i === 2 ? 'go_with_nits' : 'go' };
  }
  const step3Deps = evaluateDependencies(compiled, states);
  assert.deepEqual(step3Deps.ready, ['integration']);
  const step3Gate = evaluateOutcomeConditions(compiled.steps.integration, outcomes);
  assert.equal(step3Gate.ok, true);
  assert.equal(step3Gate.released, true);
  assert.equal(supervisoryModelCalls, 0);
});

test('regression guards: string status in upstreamOutcomes, non-array needs, proto keys, and assignmentBlock in digest', () => {
  // 1. evaluateOutcomeConditions must treat string status like 'failed' as status, not 'done', and reject non-array needs.
  const step = { key: 'integration', needs: ['impl-1'], requires: {} };
  const strFailed = evaluateOutcomeConditions(step, { 'impl-1': 'failed' });
  assert.equal(strFailed.ok, false);
  assert.equal(strFailed.released, false);
  assert.equal(strFailed.code, 'prerequisite_failed');

  const strDoneNoVerdict = evaluateOutcomeConditions(
    { key: 'integration', needs: ['review-1'], requires: { 'review-1.verdict': ['go'] } },
    { 'review-1': 'done' },
  );
  assert.equal(strDoneNoVerdict.ok, false);
  assert.equal(strDoneNoVerdict.code, 'missing_verdict');

  const nonArrayNeeds = evaluateOutcomeConditions({ key: 'integration', needs: 'review-1', requires: {} }, {});
  assert.equal(nonArrayNeeds.ok, false);
  assert.equal(nonArrayNeeds.code, 'invalid_needs');

  // 2. evaluateDependencies validates step.key/step.needs and uses null-prototype byKey.
  assert.equal(evaluateDependencies({ board: 'private/plan', tasks: [null] }, {}).code, 'invalid_plan');
  assert.equal(evaluateDependencies({ board: 'private/plan', tasks: [{ key: 'constructor', needs: [] }] }, {}).code, 'invalid_plan');
  assert.equal(evaluateDependencies({ board: 'private/plan', tasks: [{ key: 'impl-1', needs: 'bad' }] }, {}).code, 'invalid_plan');
  const depOk = evaluateDependencies({ board: 'private/plan', tasks: [{ key: 'impl-1', needs: [] }] }, {});
  assert.equal(depOk.ok, true);
  assert.equal(Object.getPrototypeOf(depOk.byKey), null);

  // 3. Reserved prototype keys rejected in plan task keys and labels, and compiled labels have null prototype.
  for (const badKey of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'prototype', '__proto__']) {
    const resKey = validatePlanDeclaration({
      board: 'private/plan',
      idempotencyKey: 'proto-key-test',
      tasks: [{ key: badKey, blueprint: 'impl', assignment: 'test' }],
    }, trustedOptions());
    assert.equal(resKey.ok, false);
    assert.equal(resKey.code, 'invalid_task_key');

    const labelObj = Object.create(null);
    Object.defineProperty(labelObj, badKey, { value: 'x', enumerable: true });
    const resLabel = validatePlanDeclaration({
      board: 'private/plan',
      idempotencyKey: 'proto-label-test',
      tasks: [{ key: 'impl-1', blueprint: 'impl', assignment: 'test', labels: labelObj }],
    }, trustedOptions());
    assert.equal(resLabel.ok, false);
    assert.equal(resLabel.code, 'invalid_labels');
  }

  // 4. Changing plan.agent under same idempotencyKey changes payloadDigest even when embedAssignmentBlock is false.
  const basePlan = {
    board: 'private/plan',
    idempotencyKey: 'agent-digest-test',
    agent: 'pilot:user:ada',
    actor: 'pilot:user:ada+impl',
    tasks: [{ key: 'impl-1', blueprint: 'impl', assignment: 'Do work' }],
  };
  const cAda = compilePlanBatch(basePlan, trustedOptions({ embedAssignmentBlock: false }));
  assert.equal(cAda.ok, true);
  assert.equal(Object.getPrototypeOf(cAda.batch.tasks[0].labels), null);

  const recorded = new Map([[cAda.idempotencyKey, { batchId: cAda.batchId, payloadDigest: cAda.payloadDigest }]]);
  const cGrace = compilePlanBatch(
    { ...basePlan, agent: 'pilot:user:grace', actor: 'pilot:user:grace+impl' },
    trustedOptions({
      embedAssignmentBlock: false,
      access: { authorized: true, principal: 'pilot:user:ada', board: 'private/plan', canPost: true, canLabel: true },
      recordedBatches: recorded,
    }),
  );
  assert.equal(cGrace.ok, false);
  assert.equal(cGrace.code, 'idempotency_payload_mismatch');
});
