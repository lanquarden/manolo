import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openTaskStore } from '../src/task-store.mjs';
import { sealBlueprintSnapshot } from '../src/work-blueprints.mjs';
import { parseOutcome } from '../src/board-outcome.mjs';
import { finishTurn, preparePublicFinish } from '../pilots/board/public-finish.mjs';
import { openCancelFinishReceipts, reconcileOutcome } from '../pilots/board/cancel-finish-receipts.mjs';

const profile = { id: 'standard', description: 'private description', provider: 'fixture', model: 'pilot-model' };
const snapshot = sealBlueprintSnapshot({
  role: 'task', id: 'impl', description: 'private description', instructions: 'private instructions',
  profile, tools: ['finish'], files: [], catalogRevision: 'a'.repeat(64),
});

function setup(t) {
  const repo = mkdtempSync(join(tmpdir(), 'public-finish-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'worker@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '-qm', 'base', '--allow-empty');
  const base = git('rev-parse', 'HEAD');
  const grant = { instance: 'b'.repeat(64), board: 'team', channel: 'private/plan', id: '3', epoch: 2,
    assigned: 'pilot:user:ada+impl', actor: 'implementer', agent: 'ada', base, snapshot,
    publicPin: { blueprint: 'impl', profile: 'standard', model: 'pilot-model' } };
  const db = new DatabaseSync(':memory:');
  const store = openTaskStore(db);
  t.after(() => db.close());
  const file = join(repo, '.git', 'receipts.sqlite');
  const receipts = openCancelFinishReceipts(file);
  t.after(() => receipts.close());
  const { privateKey } = generateKeyPairSync('ed25519');
  const taskId = store.create({
    scope: 'personal', owner: 'ada', agent: 'ada', title: 'private title', input: 'private input', key: 'file',
    originTurnId: finishTurn(grant), blueprintSnapshot: snapshot, profile, finishRequired: true,
    blueprint: { id: snapshot.id, revision: snapshot.revision, catalogRevision: snapshot.catalogRevision },
  }).id;
  const executionId = store.claim(Date.now()).execution_id;
  const attempt = { taskId, executionId, submissionId: 'private-submission' };
  const issue = { db, grant, receipts, privateKey, repo, attempt };
  store.beginAdmission({ taskId, executionId });
  store.recordAdmission({ ...attempt, sessionId: '42' });
  git('commit', '-qm', 'finish', '--allow-empty');
  const evidence = { base, commit: git('rev-parse', 'HEAD') };
  store.acceptFinish({ ...attempt, summary: 'private summary', key: 'finish', evidence });
  assert.throws(() => preparePublicFinish(issue), /evidence unavailable/);
  store.settle({ ...attempt, outcome: 'done', key: 'done' });
  return { issue, evidence, file };
}

test('issuer binds the accepted finish to one authorized claim, submission, sealed snapshot and clean git handoff', t => {
  const { issue, evidence } = setup(t);
  const { grant, attempt, repo, db } = issue;
  for (const patch of [{ agent: 'grace' }, { actor: 'other' }, { assigned: 'other' }, { id: '4' },
    { board: 'other' }, { instance: 'c'.repeat(64) }, { channel: 'other' }, { epoch: 3 },
    { publicPin: null }, { publicPin: { ...grant.publicPin, model: 'different' } },
    { base: evidence.commit }, { snapshot: sealBlueprintSnapshot({ ...snapshot, instructions: 'changed' }) }]) {
    assert.throws(() => preparePublicFinish({ ...issue, grant: { ...grant, ...patch } }));
  }
  for (const patch of [{ submissionId: 'other' }, { taskId: 'other' }, { executionId: 'other' }]) {
    assert.throws(() => preparePublicFinish({ ...issue, attempt: { ...attempt, ...patch } }));
  }
  for (const [field, value] of [
    ['finish_accepted_at', null], ['admission_withdrawn', 1], ['owner', 'other'], ['agent', 'other'],
    ['blueprint_revision', 'b'.repeat(64)], ['blueprint_snapshot', JSON.stringify({ ...snapshot, tools: [] })],
    ['profile_snapshot', JSON.stringify({ ...profile, model: 'different' })],
    ['handoff_evidence', JSON.stringify({ ...evidence, commit: 'e'.repeat(40) })],
  ]) {
    db.exec('BEGIN');
    db.prepare(`UPDATE task_ledger SET ${field}=?`).run(value);
    assert.throws(() => preparePublicFinish(issue), field);
    db.exec('ROLLBACK');
  }
  writeFileSync(join(repo, 'dirty'), 'changed');
  assert.throws(() => preparePublicFinish(issue));
  assert.equal(issue.receipts.db.prepare('SELECT count(*) AS n FROM outcome_operations').get().n, 0);
});

test('public finish has a single durable winner; no raw identity, evidence, private links or credentials reach Board', t => {
  const { issue, evidence, file } = setup(t);
  const first = preparePublicFinish(issue);
  const { signedResult, operationId } = first;
  assert.ok(signedResult.length <= 1000);
  assert.deepEqual(parseOutcome(signedResult).facts, {
    agent: 'ada', actor: 'implementer', blueprint: 'impl', profile: 'standard', model: 'pilot-model',
    revision: snapshot.revision, catalogRevision: snapshot.catalogRevision, outcome: 'passed',
  });
  for (const value of [issue.repo, evidence.base, evidence.commit, operationId, issue.grant.assigned,
    ...Object.values(issue.attempt), 'private']) assert.ok(!signedResult.includes(value));
  assert.equal(preparePublicFinish(issue).signedResult, signedResult);
  assert.throws(() => preparePublicFinish({ ...issue, privateKey: generateKeyPairSync('ed25519').privateKey }),
    { statusCode: 409, code: 'outcome-conflict' });
  assert.throws(() => issue.receipts.prepare({ ...first, signedResult: null }), { statusCode: 409 });
  for (const patch of [{ submissionId: 'other' }, { board: 'other' }, { boardTaskId: '12' },
    { boardEpoch: 5 }, { reconciler: 'someone-else' }]) {
    assert.throws(() => issue.receipts.prepare({ ...first, ...patch }), /does not bind/);
  }
  const reader = openCancelFinishReceipts(file);
  try { assert.equal(reader.read(operationId).signedResult, signedResult); } finally { reader.close(); }
});

test('a damaged receipt during a Board read cannot downgrade a signed publication to legacy commit text', async t => {
  const { issue } = setup(t);
  const receipt = preparePublicFinish(issue);
  const { receipts } = issue;
  const { operationId, board, boardTaskId: id, boardEpoch: epoch, reconciler: actor } = receipt;
  let writes = 0;
  const result = await reconcileOutcome(receipts, operationId, {
    board, readLedgerOutcome: () => receipt,
    readTask() {
      receipts.db.exec('UPDATE outcome_operations SET signed_result=NULL');
      return { id, epoch, state: 'claimed', for: actor, claim: { actor, until: '2099-01-01' } };
    },
    publishOutcome: () => { writes++; },
  });
  assert.equal(writes, 0);
  assert.equal(result.reason, 'ledger-commitment-mismatch');
});

test('read-back cannot prove signed completion with a different assignment or an uncleared claim', async t => {
  const { issue } = setup(t);
  const receipt = preparePublicFinish(issue);
  const { operationId, board, boardTaskId: id, boardEpoch: epoch, reconciler: actor, signedResult: result } = receipt;
  for (const patch of [{ for: 'someone-else' }, { claim: { actor } }, { claim: undefined }]) {
    const replay = await reconcileOutcome(issue.receipts, operationId, {
      board, readLedgerOutcome: () => receipt,
      readTask: () => ({ id, epoch, state: 'completed', for: actor, claim: null, result, ...patch }),
      readEvents: () => [{ type: 'task.completed', createdAt: '2099-01-01', payload: { id, epoch, result, by: { actor } } }],
    });
    assert.equal(replay.reason, 'outcome-foreign');
  }
});

test('a reservation cannot switch to unsigned publication even if damaged while claiming', async t => {
  const { issue } = setup(t);
  const receipt = preparePublicFinish(issue);
  const { receipts } = issue;
  const { operationId, board, boardTaskId: id, boardEpoch: epoch, reconciler: actor } = receipt;
  receipts.db.exec(`CREATE TRIGGER damage AFTER UPDATE OF state ON outcome_operations
    WHEN NEW.state='publishing' BEGIN UPDATE outcome_operations SET signed_result=NULL; END`);
  let writes = 0;
  const replay = await reconcileOutcome(receipts, operationId, {
    board, readLedgerOutcome: () => receipt,
    readTask: () => ({ id, epoch, state: 'claimed', for: actor, claim: { actor, until: '2099-01-01' } }),
    publishOutcome: () => { writes++; },
  });
  assert.equal(replay.reason, 'ledger-commitment-mismatch');
  assert.equal(receipts.inFlight(operationId), false);
  assert.equal(writes, 0);
});

test('changed assignment or damaged signed receipt blocks publication, never falls back to legacy commit text', async t => {
  const { issue } = setup(t);
  const receipt = preparePublicFinish(issue);
  const { receipts } = issue;
  const { operationId, board, boardTaskId: id, boardEpoch: epoch, reconciler: actor } = receipt;
  let writes = 0;
  const run = () => reconcileOutcome(receipts, operationId, {
    board, readLedgerOutcome: () => receipt,
    readTask: () => ({ id, epoch, state: 'claimed', for: 'someone-else', claim: { actor, until: '2099-01-01' } }),
    publishOutcome: () => { writes++; },
  });
  assert.equal((await run()).reason, 'claim-lost');
  receipts.db.exec('UPDATE outcome_operations SET signed_result=NULL');
  assert.equal((await run()).reason, 'ledger-commitment-mismatch');
  assert.equal(writes, 0);
});
