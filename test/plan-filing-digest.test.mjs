import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAdmission } from '../src/authority.mjs';
import {
  PLAN_FILING_ACTION,
  digestOf,
  planDeclarationDigest,
  planFilingDigest,
  preparePlanFiling,
  resolvePlanFilingExecution,
  validatePlanDeclaration,
} from '../src/plan-declaration.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { verifyBlueprintSnapshot } from '../src/work-blueprints.mjs';

// #95 preparation, proven against the bytes it has to preserve and the execution it has to bind.
// `LEGACY_DECLARATION_DIGEST` was computed before the extraction by the exact expression that used to sit inside
// `filePlan`; `FILING_DIGEST` pins the proposed digest's canonical form. Neither constant is an approval.

const LEGACY_DECLARATION_DIGEST = '3d9f3fc7e44d9847ea0c5013530cc99ccaed5e7d7de974c4ec12049b903e91a5';
const FILING_DIGEST = '69e652f034f34893e0dcd239d8aa216ac1a7eaa90db66ed8279d085ffe0da164';

const CATALOG_REVISION_IMPL = 'a'.repeat(64);
const CATALOG_REVISION_REVIEW = 'b'.repeat(64);
const CATALOG_REVISION_INTEGRATE = 'c'.repeat(64);
const CATALOG_REVISION_MEMORY = 'd'.repeat(64);
const GLOBAL_CONTEXT_A = 'e'.repeat(64);
const GLOBAL_CONTEXT_B = 'f'.repeat(64);
const REPO_A = 'lanquarden/manolo';
const REPO_B = 'lanquarden/manolo-fork';
const SCOPE = '5c9c2f1f5a5f4bd6b1c79fb7b7f0f3e2a8d1c9b7e6f5a4b3c2d1e0f9a8b7c6d5';
const PARENT_SESSION = '4242';
const ORIGIN_TURN = 'turn-plan-95';
const OWNER = 'pilot:user:ada';
const AGENT = 'pilot:user:ada';
const OFFER_ID = 'item-95-offer';
const NOW = 1_700_000_000_000;
// The admission identity in a token follows `src/authority.mjs` (a principal owner and a bare agent id), which is a
// different grammar from the plan filing's own owner/agent. The approval says who sanctioned the filing; the digest says
// which filing. Both are bound, and neither is proved by the other here.
const TOKEN_OWNER = 'owner-a';
const TOKEN_AGENT = 'primary';

function makeCatalog(overrides = {}) {
  return {
    blueprints: {
      impl: {
        catalogRevision: CATALOG_REVISION_IMPL,
        description: 'Implement a scoped change',
        instructions: 'Implement the slice cleanly.',
        tools: ['read', 'write', 'edit', 'bash', 'finish'],
        repository: { remote: REPO_A, base: 'main' },
        profile: 'standard',
        ...overrides.impl,
      },
      review: {
        catalogRevision: CATALOG_REVISION_REVIEW,
        description: 'Review an immutable commit handoff',
        instructions: 'Review the exact handed-off commit.',
        tools: ['read', 'bash', 'finish'],
        repository: { remote: REPO_A, base: 'main' },
        profile: 'deep',
        ...overrides.review,
      },
      integrate: {
        catalogRevision: CATALOG_REVISION_INTEGRATE,
        description: 'Integrate verified slices',
        instructions: 'Integrate verified slices.',
        tools: ['read', 'bash', 'finish'],
        profile: 'standard',
        ...overrides.integrate,
      },
      memory: {
        catalogRevision: CATALOG_REVISION_MEMORY,
        description: 'Read the active global context',
        instructions: 'Use the active global context revision.',
        tools: ['read', 'finish'],
        profile: 'standard',
        globalContext: true,
        ...overrides.memory,
      },
    },
    profiles: {
      standard: { id: 'standard', description: 'Standard profile', provider: 'manolo-plan-test', model: 'plan-model', thinkingLevel: 'medium' },
      deep: { id: 'deep', description: 'Deep review profile', provider: 'manolo-plan-test', model: 'plan-review', thinkingLevel: 'high' },
    },
  };
}

const declaration = () => ({
  board: 'private/plan',
  idempotencyKey: 'plan-95-filing-digest',
  tasks: [
    { key: 'impl-1', blueprint: 'impl', assignment: 'Implement the digest preparation', for: 'pilot:user:ada+impl', labels: { slice: 'one' } },
    {
      key: 'review-1', blueprint: 'review', assignment: 'Review the digest preparation', for: 'pilot:user:ada+review',
      needs: ['impl-1'], inputs: { reviewOf: 'impl-1.handoff' },
    },
    {
      key: 'integration', blueprint: 'integrate', assignment: 'Integrate verified slices', for: 'pilot:user:ada+integrate',
      needs: ['review-1'], requires: { 'review-1.verdict': ['go', 'go_with_nits'] },
    },
  ],
});

const memoryDeclaration = () => ({
  board: 'private/plan',
  idempotencyKey: 'plan-95-filing-digest-memory',
  tasks: [{ key: 'memory-1', blueprint: 'memory', assignment: 'Read the active global context', for: 'pilot:user:ada+impl' }],
});

function planOptions(overrides = {}) {
  return {
    catalog: makeCatalog(),
    owner: OWNER,
    agent: AGENT,
    parentSessionId: PARENT_SESSION,
    originTurnId: ORIGIN_TURN,
    access: { authorized: true, principal: AGENT, board: 'private/plan', canPost: true, canLabel: true },
    consent: { granted: true, grantedBy: AGENT, board: 'private/plan' },
    identities: {
      agents: [AGENT],
      actors: ['pilot:user:ada+impl', 'pilot:user:ada+review', 'pilot:user:ada+integrate'],
    },
    now: NOW,
    ...overrides,
  };
}

// The proposed digest takes the raw declaration and trusted filing options, plus the exact worker bindings.
function filingInput(overrides = {}, optionOverrides = {}) {
  return {
    declaration: declaration(),
    options: planOptions(optionOverrides),
    scope: SCOPE,
    parentSessionId: PARENT_SESSION,
    originTurnId: ORIGIN_TURN,
    owner: OWNER,
    agent: AGENT,
    offerId: OFFER_ID,
    ...overrides,
  };
}

function filedDigest(input = filingInput()) {
  const result = planFilingDigest(input);
  assert.equal(result.ok, true, `digest refused: ${result.code}`);
  return result;
}

function legacyDigest(input = filingInput()) {
  const validated = validatePlanDeclaration(input.declaration, input.options);
  assert.equal(validated.ok, true, `fixture refused: ${validated.code}`);
  return planDeclarationDigest(validated);
}

function counts(db) {
  return {
    plans: db.prepare('SELECT count(*) AS c FROM task_plans').get().c,
    steps: db.prepare('SELECT count(*) AS c FROM task_plan_steps').get().c,
    tasks: db.prepare('SELECT count(*) AS c FROM task_ledger').get().c,
  };
}

function fileWithPlan(declarationValue, options) {
  const db = new DatabaseSync(':memory:');
  const store = openTaskStore(db);
  const filed = store.filePlan(SCOPE, declarationValue, options);
  return { db, store, filed };
}

test('the extracted declaration digest is the pre-extraction bytes and a real ledger receipt replays', () => {
  const validated = validatePlanDeclaration(declaration(), planOptions());
  assert.equal(validated.ok, true);
  assert.equal(planDeclarationDigest(validated), LEGACY_DECLARATION_DIGEST);
  assert.equal(legacyDigest(), LEGACY_DECLARATION_DIGEST);

  // A real ledger stores exactly those bytes, so a receipt written by the pre-extraction code and one written now are
  // the same receipt. The replay is the contract that has to keep working.
  const { db, store, filed } = fileWithPlan(declaration(), planOptions());
  assert.equal(filed.idempotentReplay, false);
  assert.equal(filed.steps.length, 3);
  const receipt = db.prepare('SELECT declaration_hash AS hash FROM task_plans WHERE plan_id=?').get(filed.planId);
  assert.equal(receipt.hash, LEGACY_DECLARATION_DIGEST);

  const replay = store.filePlan(SCOPE, declaration(), planOptions());
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.planId, filed.planId);
  assert.deepEqual(replay.steps.map(step => step.taskId), filed.steps.map(step => step.taskId));
  assert.deepEqual(counts(db), { plans: 1, steps: 3, tasks: 3 });

  // Snapshot resolution stays on the create path: this catalog cannot produce a sealed snapshot, but the receipt is known
  // and the replay answers before asking. The same catalog on a fresh key is still the existing 400 invalid_blueprint.
  const brokenCatalog = makeCatalog();
  brokenCatalog.blueprints.impl.instructions = '   ';
  assert.equal(store.filePlan(SCOPE, declaration(), planOptions({ catalog: brokenCatalog })).idempotentReplay, true);
  const broken = declaration();
  broken.idempotencyKey = 'plan-95-broken-blueprint';
  assert.throws(
    () => store.filePlan(SCOPE, broken, planOptions({ catalog: brokenCatalog })),
    err => err.statusCode === 400 && err.code === 'invalid_blueprint',
  );
  assert.deepEqual(counts(db), { plans: 1, steps: 3, tasks: 3 });

  const mutated = declaration();
  mutated.tasks[0].assignment = 'Mutated digest preparation';
  assert.throws(
    () => store.filePlan(SCOPE, mutated, planOptions()),
    err => err.statusCode === 409 && err.code === 'idempotency_payload_mismatch'
      && err.expectedDigest === LEGACY_DECLARATION_DIGEST,
  );
  assert.deepEqual(counts(db), { plans: 1, steps: 3, tasks: 3 });
});

test('the proposed digest is fixed, re-validates the raw declaration, and binds every worker input', () => {
  const result = filedDigest();
  assert.equal(result.digest, FILING_DIGEST);
  assert.match(result.digest, /^[0-9a-f]{64}$/);
  assert.equal(result.declarationDigest, LEGACY_DECLARATION_DIGEST);
  assert.notEqual(result.digest, LEGACY_DECLARATION_DIGEST);
  assert.equal(filedDigest().digest, result.digest);

  // It takes the raw declaration: a prevalidated object, an unknown field, or duplicate task keys is refused by the
  // validator it runs itself rather than hashed.
  const prevalidated = validatePlanDeclaration(declaration(), planOptions());
  assert.equal(planFilingDigest(filingInput({ declaration: prevalidated })).code, 'unknown_plan_field');
  assert.equal(planFilingDigest(filingInput({ declaration: { ...declaration(), extra: true } })).code, 'unknown_plan_field');
  const duplicate = declaration();
  duplicate.tasks.push({ key: 'impl-1', blueprint: 'impl', assignment: 'Duplicate key' });
  assert.equal(planFilingDigest(filingInput({ declaration: duplicate })).code, 'duplicate_task_key');

  // A missing or malformed binding refuses instead of hashing a default, and the scope/offer are pure bindings: a
  // changed value is simply a different filing.
  for (const field of ['scope', 'offerId']) {
    assert.notEqual(filedDigest(filingInput({ [field]: `${filingInput()[field]}-other` })).digest, FILING_DIGEST, field);
  }
  for (const field of ['scope', 'parentSessionId', 'originTurnId', 'owner', 'agent', 'offerId']) {
    const absent = filingInput();
    delete absent[field];
    assert.equal(planFilingDigest(absent).code, 'invalid_filing_binding', field);
    assert.equal(planFilingDigest(filingInput({ [field]: '' })).code, 'invalid_filing_binding', field);
    assert.equal(planFilingDigest(filingInput({ [field]: 4242 })).code, 'invalid_filing_binding', field);
  }
  // The session, turn, owner and agent must be the exact worker inputs, not merely well-formed: changing only the value
  // the digest is given is an inconsistency, and the options stay the authority.
  for (const field of ['parentSessionId', 'originTurnId']) {
    assert.equal(planFilingDigest(filingInput({ [field]: `${filingInput()[field]}-other` })).code,
      'invalid_filing_binding', field);
  }
  for (const field of ['owner', 'agent']) {
    assert.equal(planFilingDigest(filingInput({ [field]: `${filingInput()[field]}-other` })).code,
      'filing_identity_mismatch', field);
  }
  assert.equal(planFilingDigest(filingInput({}, { parentSessionId: '7777' })).code, 'invalid_filing_binding');
  assert.equal(planFilingDigest(filingInput({}, { parentSessionId: undefined })).code, 'invalid_filing_binding');
  assert.equal(planFilingDigest(filingInput({}, { originTurnId: 'turn-other' })).code, 'invalid_filing_binding');

  // Moving the worker input *and* the binding is a different filing for the owner, and for an agent whose whole identity
  // moved with it. The owner and agent the ledger would record are resolved from the options, never from the digest's
  // own arguments alone.
  assert.equal(planFilingDigest(filingInput({ owner: 'pilot:user:grace' })).code, 'filing_identity_mismatch');
  assert.notEqual(
    filedDigest(filingInput({ owner: 'pilot:user:grace' }, { owner: 'pilot:user:grace' })).digest,
    FILING_DIGEST,
  );
  const grace = 'pilot:user:grace';
  const graceDeclaration = declaration();
  for (const task of graceDeclaration.tasks) task.for = task.for.replace(AGENT, grace);
  const graceOptions = planOptions({
    owner: grace,
    agent: grace,
    access: { authorized: true, principal: grace, board: 'private/plan', canPost: true, canLabel: true },
    consent: { granted: true, grantedBy: grace, board: 'private/plan' },
    identities: { agents: [grace], actors: [`${grace}+impl`, `${grace}+review`, `${grace}+integrate`] },
  });
  assert.notEqual(
    filedDigest(filingInput({ declaration: graceDeclaration, owner: grace, agent: grace }, graceOptions)).digest,
    FILING_DIGEST,
  );
  // A declaration agent and an options agent that disagree pin one identity and file another: that is refused too.
  const conflictingOptions = planOptions({
    owner: grace,
    agent: AGENT,
    access: { authorized: true, principal: grace, board: 'private/plan', canPost: true, canLabel: true },
    consent: { granted: true, grantedBy: grace, board: 'private/plan' },
    identities: {
      agents: [grace, AGENT],
      actors: [`${grace}+impl`, `${grace}+review`, `${grace}+integrate`],
    },
  });
  const conflicting = filingInput(
    { declaration: { ...graceDeclaration, agent: grace }, owner: grace, agent: grace },
    conflictingOptions,
  );
  assert.equal(planFilingDigest(conflicting).code, 'filing_identity_mismatch');

  // A Task parent is refused exactly as the filing path refuses it.
  assert.equal(planFilingDigest(filingInput({}, { parentExecution: { taskId: 't', executionId: 'e' } })).code, 'plan_parent_not_root');
  assert.equal(planFilingDigest({ ...filingInput(), options: null }).code, 'invalid_filing_options');
});

test('the proposed digest binds the effective execution, not the caller’s claim about it', () => {
  // Finish policy is not in the declaration, and changes what the ledger will require.
  assert.notEqual(
    filedDigest(filingInput({}, { finishRequired: false })).digest,
    FILING_DIGEST,
  );

  // An expected review repository comes from the trusted catalog and is never in the declaration.
  const otherRepo = makeCatalog({ review: { repository: { remote: REPO_B, base: 'main' } } });
  const withOtherRepo = filedDigest(filingInput({}, { catalog: otherRepo }));
  assert.notEqual(withOtherRepo.digest, FILING_DIGEST);
  // The declaration hash is unchanged: the catalog revision is still the pinned one and the resolved revision does not
  // include the repository, so only the effective execution moved.
  assert.equal(legacyDigest(filingInput({}, { catalog: otherRepo })), LEGACY_DECLARATION_DIGEST);

  // The active global context revision is an option the snapshot pins, so it is bound even though it is not in the
  // declaration either. Absence (null) and two revisions are three different filings.
  const memoryInput = overrides => ({
    declaration: memoryDeclaration(),
    options: planOptions(overrides),
    scope: SCOPE,
    parentSessionId: PARENT_SESSION,
    originTurnId: ORIGIN_TURN,
    owner: OWNER,
    agent: AGENT,
    offerId: OFFER_ID,
  });
  const absent = filedDigest(memoryInput({ globalContextRevision: null }));
  const revisionA = filedDigest(memoryInput({ globalContextRevision: GLOBAL_CONTEXT_A }));
  const revisionB = filedDigest(memoryInput({ globalContextRevision: GLOBAL_CONTEXT_B }));
  assert.equal(new Set([absent.digest, revisionA.digest, revisionB.digest]).size, 3);
  assert.equal(legacyDigest(memoryInput({ globalContextRevision: GLOBAL_CONTEXT_A })), absent.declarationDigest);
  assert.equal(planFilingDigest(memoryInput({ globalContextRevision: 'not-a-revision' })).code, 'invalid_filing_binding');

  assert.equal(filedDigest().digest, FILING_DIGEST);
});

test('a real ledger proves the digest binds the stored sealed snapshot, profile, repository and finish policy', () => {
  // File once from the catalog.
  const plain = fileWithPlan(declaration(), planOptions());
  const plainSnapshots = plain.filed.steps.map(step => JSON.parse(plain.store.task(step.taskId).blueprint_snapshot));
  const plainProfiles = plain.filed.steps.map(step => JSON.parse(plain.store.task(step.taskId).profile_snapshot));
  assert.equal(plainSnapshots[0].instructions, 'Implement the slice cleanly.');
  assert.equal(plainProfiles[0].model, 'plan-model');

  // The sealed revision is not the catalog pin: both are stored and both are bound.
  const storedStep = plain.db.prepare('SELECT blueprint_revision, catalog_revision FROM task_plan_steps WHERE step_key=?')
    .get('impl-1');
  assert.notEqual(storedStep.blueprint_revision, storedStep.catalog_revision);
  assert.equal(storedStep.catalog_revision, CATALOG_REVISION_IMPL);

  // A caller-supplied snapshot with the same catalog pin but different instructions is exactly the substitution the
  // earlier digest missed. The real ledger stores it; the legacy declaration hash does not move; the proposed digest does.
  const substituted = { ...plainSnapshots[0], instructions: 'Substituted instructions from the caller.' };
  const overrideOptions = planOptions({ blueprintSnapshots: { impl: substituted } });
  const overridden = fileWithPlan(declaration(), overrideOptions);
  const overriddenSnapshots = overridden.filed.steps.map(step => JSON.parse(overridden.store.task(step.taskId).blueprint_snapshot));
  assert.equal(overriddenSnapshots[0].instructions, 'Substituted instructions from the caller.');
  assert.equal(overriddenSnapshots[0].catalogRevision, CATALOG_REVISION_IMPL);
  assert.notEqual(overriddenSnapshots[0].revision, plainSnapshots[0].revision);
  assert.equal(verifyBlueprintSnapshot(overriddenSnapshots[0]).revision, overriddenSnapshots[0].revision);
  assert.equal(
    overridden.db.prepare('SELECT declaration_hash AS hash FROM task_plans').get().hash,
    LEGACY_DECLARATION_DIGEST,
  );
  assert.equal(
    planDeclarationDigest(validatePlanDeclaration(declaration(), overrideOptions)),
    LEGACY_DECLARATION_DIGEST,
  );
  assert.notEqual(
    filedDigest(filingInput({}, { blueprintSnapshots: { impl: substituted } })).digest,
    FILING_DIGEST,
  );

  // The finish policy is stored per step and is bound by the digest, not defaulted silently.
  const unfinished = fileWithPlan(declaration(), planOptions({ finishRequired: false }));
  assert.equal(unfinished.store.task(unfinished.filed.steps[0].taskId).finish_required, 0);
  assert.equal(plain.store.task(plain.filed.steps[0].taskId).finish_required, 1);
  assert.notEqual(filedDigest(filingInput({}, { finishRequired: false })).digest, FILING_DIGEST);

  // The expected review repository is resolved from the catalog and stored on the review step; a different trusted
  // repository changes it and the digest while the legacy declaration hash stays put.
  const reviewRepoA = plain.db.prepare('SELECT expected_repository FROM task_plan_steps WHERE step_key=?').get('review-1');
  assert.match(reviewRepoA.expected_repository, new RegExp(REPO_A.replace('/', '\\/')));
  const otherRepoCatalog = makeCatalog({ review: { repository: { remote: REPO_B, base: 'main' } } });
  const reviewRepoB = fileWithPlan(declaration(), planOptions({ catalog: otherRepoCatalog }));
  const storedRepoB = reviewRepoB.db.prepare('SELECT expected_repository FROM task_plan_steps WHERE step_key=?')
    .get('review-1');
  assert.match(storedRepoB.expected_repository, new RegExp(REPO_B.replace('/', '\\/')));
  assert.equal(
    reviewRepoB.db.prepare('SELECT declaration_hash AS hash FROM task_plans').get().hash,
    LEGACY_DECLARATION_DIGEST,
  );
  assert.notEqual(filedDigest(filingInput({}, { catalog: otherRepoCatalog })).digest, FILING_DIGEST);
});

test('the proposed path refuses inconsistent pins, identities and lossy canonical values', () => {
  const prepared = preparePlanFiling(declaration(), planOptions());
  assert.equal(prepared.ok, true);
  const resolve = validated => resolvePlanFilingExecution(
    { ok: true, validated, pinAgent: AGENT, finishRequired: 1 },
    planOptions(),
  );

  // A pin whose sealed revision or catalog revision no longer matches its step is inconsistent, not another filing.
  const movedPin = structuredClone(prepared.validated);
  movedPin.pins['impl-1'].revision = '9'.repeat(64);
  assert.equal(resolve(movedPin).code, 'inconsistent_validated_plan');

  // An assignment block whose digest is recomputed over a moved actor still conflicts with the step it pins. This is the
  // case the earlier digest accepted: a valid hash over the wrong identities.
  const movedActor = structuredClone(prepared.validated);
  movedActor.pins['impl-1'].assignmentBlock.actor = 'pilot:user:ada+other';
  movedActor.pins['impl-1'].digest = digestOf(movedActor.pins['impl-1'].assignmentBlock);
  const actorRefusal = resolve(movedActor);
  assert.equal(actorRefusal.code, 'inconsistent_assignment_block');
  assert.equal(actorRefusal.field, 'actor');

  const movedAgent = structuredClone(prepared.validated);
  movedAgent.pins['impl-1'].assignmentBlock.agent = 'pilot:user:ada+other';
  movedAgent.pins['impl-1'].digest = digestOf(movedAgent.pins['impl-1'].assignmentBlock);
  const agentRefusal = resolve(movedAgent);
  assert.equal(agentRefusal.code, 'inconsistent_assignment_block');
  assert.equal(agentRefusal.field, 'agent');

  // A wrapped declaration that contradicts itself is refused by the legacy helper instead of hashing one answer.
  const contradiction = structuredClone(prepared.validated);
  contradiction.plan.board = 'private/other';
  assert.throws(() => planDeclarationDigest(contradiction), /board/);
  const duplicate = structuredClone(prepared.validated);
  duplicate.plan.tasks[1].key = duplicate.plan.tasks[0].key;
  assert.throws(() => planDeclarationDigest(duplicate), /plan\.tasks\[\]\.key/);
  const missingOrder = structuredClone(prepared.validated);
  missingOrder.order = missingOrder.order.slice(1);
  assert.throws(() => planDeclarationDigest(missingOrder), /order/);

  // Lossy values never become a digest: an explicit `undefined` or a non-finite number inside a caller-supplied snapshot
  // survives `verifyBlueprintSnapshot` and is dropped by the ledger's JSON, but the proposed path refuses it.
  const plain = fileWithPlan(declaration(), planOptions());
  const snapshot = JSON.parse(plain.store.task(plain.filed.steps[0].taskId).blueprint_snapshot);
  for (const lossy of [
    { extra: undefined }, { extra: Number.NaN }, { extra: Number.POSITIVE_INFINITY }, { extra: -0 }, { extra: new Date(0) },
  ]) {
    const result = planFilingDigest(filingInput({}, { blueprintSnapshots: { impl: { ...snapshot, ...lossy } } }));
    assert.equal(result.code, 'lossy_filing_value', String(lossy.extra));
  }
});

test('a real Ed25519 plan.file approval roundtrip refuses every changed binding', () => {
  const current = generateKeyPairSync('ed25519');
  const admission = createAdmission({
    privateKey: current.privateKey,
    publicKeys: [{ ...current.publicKey.export({ format: 'jwk' }), kid: 'k1' }],
    now: () => NOW,
  });
  const digest = filedDigest().digest;
  const token = admission.mintApproval({ owner: TOKEN_OWNER, agent: TOKEN_AGENT, action: PLAN_FILING_ACTION, digest });
  assert.deepEqual(
    admission.verifyApproval({ token, action: PLAN_FILING_ACTION, agent: TOKEN_AGENT, owner: TOKEN_OWNER, digest }),
    { owner: TOKEN_OWNER, kid: 'k1', exp: NOW + 5 * 60_000, action: PLAN_FILING_ACTION },
  );

  const refuses = (claim, reason) => assert.throws(
    () => admission.verifyApproval({ token, action: PLAN_FILING_ACTION, agent: TOKEN_AGENT, owner: TOKEN_OWNER, digest, ...claim }),
    err => {
      assert.equal(err.statusCode, 403);
      assert.equal(err.reason, reason);
      assert.equal(err.message, 'Admission refused');
      return true;
    },
  );

  // The action is signed in the claims, so this filing approval can never authorise another action.
  refuses({ action: 'runtime.enrol' }, 'action');
  // An approval minted for one identity is not another identity's, even over the identical filing digest.
  refuses({ owner: 'owner-b' }, 'owner');
  refuses({ agent: 'secondary' }, 'agent');

  const requiresDigestRefusal = digestFor => {
    const changedDigest = digestFor();
    assert.notEqual(changedDigest, digest);
    const changedToken = admission.mintApproval({
      owner: TOKEN_OWNER, agent: TOKEN_AGENT, action: PLAN_FILING_ACTION, digest: changedDigest,
    });
    assert.throws(
      () => admission.verifyApproval({
        token: changedToken, action: PLAN_FILING_ACTION, agent: TOKEN_AGENT, owner: TOKEN_OWNER, digest,
      }),
      err => {
        assert.equal(err.statusCode, 403);
        assert.equal(err.reason, 'digest');
        return true;
      },
    );
  };

  // Every effective-execution binding is inside the digest: the same token no longer verifies once any of them moves.
  requiresDigestRefusal(() => filedDigest(filingInput(
    { originTurnId: 'turn-plan-other' }, { originTurnId: 'turn-plan-other' },
  )).digest);
  requiresDigestRefusal(() => filedDigest(filingInput({ scope: `${SCOPE}-other` })).digest);
  requiresDigestRefusal(() => filedDigest(filingInput({ offerId: 'item-95-other' })).digest);
  requiresDigestRefusal(() => filedDigest(filingInput({}, { finishRequired: false })).digest);
  requiresDigestRefusal(() => filedDigest(filingInput({}, { catalog: makeCatalog({
    review: { repository: { remote: REPO_B, base: 'main' } },
  }) })).digest);
  const changedDeclaration = declaration();
  changedDeclaration.tasks[0].assignment = 'Implement a changed digest preparation';
  requiresDigestRefusal(() => filedDigest(filingInput({ declaration: changedDeclaration })).digest);
  const plain = fileWithPlan(declaration(), planOptions());
  const snapshot = JSON.parse(plain.store.task(plain.filed.steps[0].taskId).blueprint_snapshot);
  requiresDigestRefusal(() => filedDigest(filingInput({}, {
    blueprintSnapshots: { impl: { ...snapshot, instructions: 'Substituted instructions from the caller.' } },
  })).digest);
});

test('signing and verifying a filing approval writes no ledger row and the filing path takes no approval', () => {
  const db = new DatabaseSync(':memory:');
  const store = openTaskStore(db);
  assert.deepEqual(counts(db), { plans: 0, steps: 0, tasks: 0 });

  const current = generateKeyPairSync('ed25519');
  const admission = createAdmission({
    privateKey: current.privateKey,
    publicKeys: [{ ...current.publicKey.export({ format: 'jwk' }), kid: 'k1' }],
    now: () => NOW,
  });
  const digest = filedDigest().digest;
  const token = admission.mintApproval({ owner: TOKEN_OWNER, agent: TOKEN_AGENT, action: PLAN_FILING_ACTION, digest });
  admission.verifyApproval({ token, action: PLAN_FILING_ACTION, agent: TOKEN_AGENT, owner: TOKEN_OWNER, digest });
  assert.deepEqual(counts(db), { plans: 0, steps: 0, tasks: 0 });

  // `filePlan` takes no approval, no offer and no digest, and a filing still succeeds with none of the above. The digest
  // is preparation for a contract that does not exist yet - it grants nothing.
  const filed = store.filePlan(SCOPE, declaration(), planOptions());
  assert.equal(filed.idempotentReplay, false);
  assert.deepEqual(counts(db), { plans: 1, steps: 3, tasks: 3 });
});
