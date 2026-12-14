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
  validatePlanDeclaration,
} from '../src/plan-declaration.mjs';
import { openTaskStore } from '../src/task-store.mjs';

// #95 preparation, proven against the bytes it has to preserve. `LEGACY_DECLARATION_DIGEST` was computed before the
// extraction by the exact expression that used to sit inside `filePlan`; `FILING_DIGEST` pins the canonical form of the
// new, domain-separated digest so an accidental field or ordering change is a test failure rather than a silent new
// contract. Neither constant is an approval.

const LEGACY_DECLARATION_DIGEST = '3d9f3fc7e44d9847ea0c5013530cc99ccaed5e7d7de974c4ec12049b903e91a5';
const FILING_DIGEST = 'ab794e4d0518101c60d8844c291a4873d2be81bd6ce78645726860508744a82d';

const CATALOG_REVISION_IMPL = 'a'.repeat(64);
const CATALOG_REVISION_REVIEW = 'b'.repeat(64);
const CATALOG_REVISION_INTEGRATE = 'c'.repeat(64);
const SCOPE = '5c9c2f1f5a5f4bd6b1c79fb7b7f0f3e2a8d1c9b7e6f5a4b3c2d1e0f9a8b7c6d5';
const PARENT_SESSION = '4242';
const ORIGIN_TURN = 'turn-plan-95';
const OWNER = 'pilot:user:ada';
const AGENT = 'pilot:user:ada';
// The admission identity in a token follows `src/authority.mjs` (a principal owner and a bare agent id), which is a
// different grammar from the plan filing's own owner/agent. The approval says who sanctioned the filing; the digest says
// which filing. Both are bound, and neither is proved by the other here.
const TOKEN_OWNER = 'owner-a';
const TOKEN_AGENT = 'primary';
const OFFER_ID = 'item-95-offer';
const NOW = 1_700_000_000_000;

function makeCatalog() {
  return {
    blueprints: {
      impl: {
        catalogRevision: CATALOG_REVISION_IMPL,
        description: 'Implement a scoped change',
        instructions: 'Implement the slice cleanly.',
        tools: ['read', 'write', 'edit', 'bash', 'finish'],
        repository: { remote: 'lanquarden/manolo', base: 'main' },
        profile: 'standard',
      },
      review: {
        catalogRevision: CATALOG_REVISION_REVIEW,
        description: 'Review an immutable commit handoff',
        instructions: 'Review the exact handed-off commit.',
        tools: ['read', 'bash', 'finish'],
        repository: { remote: 'lanquarden/manolo', base: 'main' },
        profile: 'deep',
      },
      integrate: {
        catalogRevision: CATALOG_REVISION_INTEGRATE,
        description: 'Integrate verified slices',
        instructions: 'Integrate verified slices.',
        tools: ['read', 'bash', 'finish'],
        profile: 'standard',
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

function planOptions(overrides = {}) {
  return {
    catalog: makeCatalog(),
    owner: OWNER,
    agent: AGENT,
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

function validatedDeclaration(overrides = {}) {
  const validated = validatePlanDeclaration(declaration(), planOptions(overrides));
  assert.equal(validated.ok, true, `fixture refused: ${validated.code}`);
  return validated;
}

function filing(validated = validatedDeclaration(), overrides = {}) {
  return {
    declaration: validated,
    scope: SCOPE,
    parentSessionId: PARENT_SESSION,
    originTurnId: ORIGIN_TURN,
    owner: OWNER,
    agent: AGENT,
    offerId: OFFER_ID,
    ...overrides,
  };
}

function counts(db) {
  return {
    plans: db.prepare('SELECT count(*) AS c FROM task_plans').get().c,
    steps: db.prepare('SELECT count(*) AS c FROM task_plan_steps').get().c,
    tasks: db.prepare('SELECT count(*) AS c FROM task_ledger').get().c,
  };
}

test('the extracted declaration digest is the pre-extraction bytes and a real ledger receipt replays', () => {
  const validated = validatedDeclaration();
  // Byte for byte the old inline expression: no domain prefix, no version wrapper, no pins.
  assert.equal(planDeclarationDigest(validated), LEGACY_DECLARATION_DIGEST);
  assert.equal(planDeclarationDigest(validatedDeclaration()), planDeclarationDigest(validated));

  // A real ledger stores exactly those bytes, so a receipt written by the pre-extraction code and one written now are
  // the same receipt. The replay is the contract that has to keep working.
  const db = new DatabaseSync(':memory:');
  const store = openTaskStore(db);
  const options = planOptions({ parentSessionId: PARENT_SESSION });
  const filed = store.filePlan(SCOPE, declaration(), options);
  assert.equal(filed.idempotentReplay, false);
  assert.equal(filed.steps.length, 3);
  const receipt = db.prepare('SELECT declaration_hash AS hash FROM task_plans WHERE plan_id=?').get(filed.planId);
  assert.equal(receipt.hash, LEGACY_DECLARATION_DIGEST);
  assert.equal(receipt.hash, planDeclarationDigest(validated));

  const replay = store.filePlan(SCOPE, declaration(), options);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.planId, filed.planId);
  assert.deepEqual(replay.steps.map(step => step.taskId), filed.steps.map(step => step.taskId));
  assert.deepEqual(counts(db), { plans: 1, steps: 3, tasks: 3 });

  const mutated = declaration();
  mutated.tasks[0].assignment = 'Mutated digest preparation';
  assert.throws(
    () => store.filePlan(SCOPE, mutated, options),
    err => err.statusCode === 409 && err.code === 'idempotency_payload_mismatch'
      && err.expectedDigest === LEGACY_DECLARATION_DIGEST,
  );
  assert.deepEqual(counts(db), { plans: 1, steps: 3, tasks: 3 });
});

test('the filing digest is fixed, domain-separated and binds every filing binding', () => {
  const validated = validatedDeclaration();
  assert.equal(planFilingDigest(filing(validated)), FILING_DIGEST);
  assert.equal(planFilingDigest(filing(validated)), planFilingDigest(filing(validated)));
  assert.match(FILING_DIGEST, /^[0-9a-f]{64}$/);
  assert.notEqual(FILING_DIGEST, LEGACY_DECLARATION_DIGEST);

  // Each binding is independently load-bearing: changing exactly one field changes the digest. The identity pair is
  // checked separately because an owner or agent change is an identity claim, not a payload edit.
  for (const field of ['scope', 'parentSessionId', 'originTurnId', 'offerId', 'owner', 'agent']) {
    assert.notEqual(planFilingDigest(filing(validated, { [field]: `${filing()[field]}-other` })), FILING_DIGEST, field);
  }

  // A changed declaration is a different filing even under the same idempotency key.
  const changedPlan = declaration();
  changedPlan.tasks[1].assignment = 'Review the changed preparation';
  const changed = validatePlanDeclaration(changedPlan, planOptions());
  assert.equal(changed.ok, true);
  assert.notEqual(planDeclarationDigest(changed), LEGACY_DECLARATION_DIGEST);
  assert.notEqual(planFilingDigest(filing(changed)), FILING_DIGEST);
  assert.notEqual(planDeclarationDigest(validated), planDeclarationDigest(changed));

  // `#98` pins reach the digest on their own. The assignment block is the part of a pin the legacy hash never covered:
  // the step still hashes identically, while the pinned agent/actor/assignment/model block changes the filing digest.
  const changedPins = structuredClone(validated);
  changedPins.pins['impl-1'].assignmentBlock.actor = 'pilot:user:ada+other';
  changedPins.pins['impl-1'].digest = digestOf(changedPins.pins['impl-1'].assignmentBlock);
  assert.equal(planDeclarationDigest(changedPins), LEGACY_DECLARATION_DIGEST);
  assert.notEqual(planFilingDigest(filing(changedPins)), FILING_DIGEST);
});

test('the filing digest fails closed on missing, malformed or inconsistent inputs', () => {
  const validated = validatedDeclaration();
  const requires = (run, field) => assert.throws(run, err => {
    assert.ok(err instanceof TypeError, `expected a TypeError for ${field}`);
    assert.match(err.message, new RegExp(field.replace(/[.[\]]/g, '\\$&')));
    return true;
  });

  // No filing at all, and each required binding missing or empty: a digest over `undefined` is not a filing.
  requires(() => planFilingDigest({ declaration: validated }), 'scope');
  for (const field of ['scope', 'parentSessionId', 'originTurnId', 'owner', 'agent', 'offerId']) {
    const absent = filing(validated);
    delete absent[field];
    requires(() => planFilingDigest(absent), field);
    requires(() => planFilingDigest(filing(validated, { [field]: '' })), field);
    requires(() => planFilingDigest(filing(validated, { [field]: 4242 })), field);
    requires(() => planFilingDigest(filing(validated, { [field]: 'line\nbreak' })), field);
    requires(() => planFilingDigest(filing(validated, { [field]: 'x'.repeat(513) })), field);
  }
  // A parent session is required, not optional: a plan is filed from a Conversation.
  requires(() => planFilingDigest(filing(validated, { parentSessionId: undefined })), 'parentSessionId');

  // The declaration must be validator output, not a lookalike.
  requires(() => planDeclarationDigest({}), 'plan');
  requires(() => planDeclarationDigest({ ...validated, version: 2 }), 'version');
  requires(() => planFilingDigest(filing({ ...validated, plan: { ...validated.plan, tasks: [] } })), 'plan.tasks');
  const missingPin = structuredClone(validated);
  delete missingPin.pins['review-1'];
  requires(() => planFilingDigest(filing(missingPin)), 'pins');
  const extraPin = structuredClone(validated);
  extraPin.pins['impl-2'] = structuredClone(validated.pins['impl-1']);
  requires(() => planFilingDigest(filing(extraPin)), 'pins');
  // A pin that disagrees with the step it pins, or an assignment block whose digest does not cover it, refuses instead of
  // hashing whatever it was handed.
  const movedModel = structuredClone(validated);
  movedModel.pins['impl-1'].model.thinkingLevel = 'high';
  requires(() => planFilingDigest(filing(movedModel)), 'pins.impl-1.model');
  const tornBlock = structuredClone(validated);
  tornBlock.pins['impl-1'].assignmentBlock.actor = 'pilot:user:ada+other';
  requires(() => planFilingDigest(filing(tornBlock)), 'pins.impl-1.digest');
});

test('a real Ed25519 plan.file approval roundtrip refuses every changed binding', () => {
  const current = generateKeyPairSync('ed25519');
  const admission = createAdmission({
    privateKey: current.privateKey,
    publicKeys: [{ ...current.publicKey.export({ format: 'jwk' }), kid: 'k1' }],
    now: () => NOW,
  });
  const validated = validatedDeclaration();
  const digest = planFilingDigest(filing(validated));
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

  // Every other binding is inside the digest: the same token no longer verifies once any of them moves.
  requiresDigestRefusal({
    originTurnId: 'turn-plan-other',
    parentSessionId: '7777',
    offerId: 'item-95-other',
    owner: 'pilot:user:grace',
    agent: 'pilot:user:grace',
    scope: `${SCOPE}-other`,
  }, (overrides) => planFilingDigest(filing(validated, overrides)));

  const changedDeclaration = declaration();
  changedDeclaration.tasks[0].assignment = 'Implement a changed digest preparation';
  const changedValidated = validatePlanDeclaration(changedDeclaration, planOptions());
  assert.equal(changedValidated.ok, true);
  requiresDigestRefusal({}, () => planFilingDigest(filing(changedValidated)));

  const changedPins = structuredClone(validated);
  changedPins.pins['impl-1'].assignmentBlock.actor = 'pilot:user:ada+other';
  changedPins.pins['impl-1'].digest = digestOf(changedPins.pins['impl-1'].assignmentBlock);
  requiresDigestRefusal({}, () => planFilingDigest(filing(changedPins)));

  function requiresDigestRefusal(overrides, digestFor) {
    const changedDigest = digestFor(overrides);
    assert.notEqual(changedDigest, digest, JSON.stringify(overrides));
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
  }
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
  const digest = planFilingDigest(filing());
  const token = admission.mintApproval({ owner: TOKEN_OWNER, agent: TOKEN_AGENT, action: PLAN_FILING_ACTION, digest });
  admission.verifyApproval({ token, action: PLAN_FILING_ACTION, agent: TOKEN_AGENT, owner: TOKEN_OWNER, digest });
  assert.deepEqual(counts(db), { plans: 0, steps: 0, tasks: 0 });

  // `filePlan` is unchanged: it takes no approval, no offer and no digest, and a filing still succeeds with none of the
  // above. The digest is preparation for a contract that does not exist yet - it grants nothing.
  const filed = store.filePlan(SCOPE, declaration(), planOptions({ parentSessionId: PARENT_SESSION }));
  assert.equal(filed.idempotentReplay, false);
  assert.deepEqual(counts(db), { plans: 1, steps: 3, tasks: 3 });
});
