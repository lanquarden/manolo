import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  decisionCommitment,
  decisionFromItem,
  decisionOperationIdentity,
  holdReasonFor,
  openDecisionReceipts,
  reconcile,
  resumeOnce,
} from '../pilots/board/decision-receipts.mjs';

// The decision-receipt helper's own guard rails, proved without a Board, a ledger or a clock. The two
// failures this file exists for: the ledger projection must read `status` and `response` from the item
// (not from `item.decision`), and a reconcile must tell a receipt the ledger never issued
// (`decision-receipt-missing`) from one that disagrees with the receipt it did issue
// (`decision-receipt-mismatch`). Neither may take a publication reservation or send a write.

const BOARD = 'pilot-board:test';
const TASK = 'task-1';
const ITEM = 'item-1';
const RECEIPT = 'r'.repeat(32);
const OFFER = 'offer-1';
const RECONCILER = 'pilot:user:ada';
const EPOCH = 1;
const BOARD_TASK = 'board-task-1';

const decision = (overrides = {}) => ({
  taskId: TASK, itemId: ITEM, status: 'answered', actor: 'grace', actorKind: 'human',
  choiceId: 'canary_10', response: null, receiptId: RECEIPT, offerRevision: OFFER,
  ...overrides,
});
const boardTask = (overrides = {}) => ({
  id: BOARD_TASK, epoch: EPOCH,
  blocked: { kind: 'awaiting-decision', reason: holdReasonFor(ITEM, OFFER) },
  ...overrides,
});
const unblockEvent = (overrides = {}) => ({
  type: 'task.unblocked',
  payload: { id: BOARD_TASK, by: { actor: RECONCILER } },
  message: { task: { epoch: EPOCH } },
  createdAt: '2099-01-01T00:00:00.000Z',
  ...overrides,
});
const attempts = (receipts, operationId) => receipts.attempts(operationId).map((attempt) => `${attempt.kind}:${attempt.outcome}`);

/** One prepared operation on its own temporary receipt file. */
async function store(t) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-decision-test-'));
  const file = join(dir, 'decisions.sqlite');
  const receipts = openDecisionReceipts(file);
  t.after(async () => {
    receipts.close();
    await rm(dir, { recursive: true, force: true });
  });
  const prepared = receipts.prepare({
    board: BOARD, boardTaskId: BOARD_TASK, taskId: TASK, itemId: ITEM,
    decision: decision(), reconciler: RECONCILER, boardEpoch: EPOCH,
  });
  return { receipts, file, prepared, operationId: prepared.operationId };
}

test('the projection reads status and response from the item, never from the decision receipt', () => {
  const item = {
    id: ITEM,
    status: 'answered',
    response: 'blue/green',
    respondedAt: '2026-01-01T00:00:00.000Z',
    decision: {
      // The receipt view carries no `status`; if one ever appears there it still may not win.
      status: 'not-a-state',
      actor: 'grace',
      actorKind: 'human',
      choiceId: 'blue_green',
      receiptId: RECEIPT,
      offerRevision: OFFER,
    },
  };
  const projected = decisionFromItem(item, { taskId: TASK, itemId: ITEM });
  assert.equal(projected.status, 'answered');
  assert.equal(projected.response, 'blue/green');
  assert.equal(projected.actor, 'grace');
  assert.equal(projected.receiptId, RECEIPT);
  assert.equal(decisionCommitment(projected), decisionCommitment(decision({
    status: 'answered', choiceId: 'blue_green', response: 'blue/green',
  })));
  assert.equal(decisionFromItem({ id: ITEM, status: 'open' }, { taskId: TASK, itemId: ITEM }), null);
  assert.equal(decisionFromItem(undefined, { taskId: TASK, itemId: ITEM }), null);
});

test('the operation identity binds the board name, task, item, receipt and offer; the commitment binds the answer', () => {
  const base = { board: BOARD, boardTaskId: BOARD_TASK, taskId: TASK, itemId: ITEM, receiptId: RECEIPT, offerRevision: OFFER };
  assert.equal(decisionOperationIdentity(base), decisionOperationIdentity({ ...base }));
  assert.notEqual(decisionOperationIdentity(base), decisionOperationIdentity({ ...base, board: 'pilot-board:other' }));
  assert.notEqual(decisionOperationIdentity(base), decisionOperationIdentity({ ...base, boardTaskId: 'board-task-2' }));
  assert.notEqual(decisionOperationIdentity(base), decisionOperationIdentity({ ...base, receiptId: 's'.repeat(32) }));
  assert.throws(() => decisionOperationIdentity({ ...base, board: '' }), /stable board identifier/);
  const committed = decisionCommitment(decision());
  assert.equal(committed, decisionCommitment(decision()));
  assert.notEqual(committed, decisionCommitment(decision({ choiceId: 'blue_green' })));
  assert.notEqual(committed, decisionCommitment(decision({ status: 'declined' })));
  assert.notEqual(committed, decisionCommitment(decision({ actor: 'mallory' })));
  assert.notEqual(committed, decisionCommitment(decision({ receiptId: 's'.repeat(32) })));
  assert.notEqual(committed, decisionCommitment(decision({ offerRevision: 'offer-2' })));
});

test('a prepared operation is durable before any Board call, and a replay is the same operation', async (t) => {
  const { receipts, file, operationId } = await store(t);
  assert.equal(receipts.read(operationId).state, 'prepared');
  assert.equal(receipts.list().length, 1);
  assert.deepEqual(attempts(receipts, operationId), ['prepare:prepared']);

  const replay = receipts.prepare({
    board: BOARD, boardTaskId: BOARD_TASK, taskId: TASK, itemId: ITEM,
    decision: decision(), reconciler: RECONCILER, boardEpoch: EPOCH,
  });
  assert.equal(replay.operationId, operationId);
  assert.throws(() => receipts.prepare({
    board: BOARD, boardTaskId: BOARD_TASK, taskId: TASK, itemId: ITEM,
    decision: decision({ choiceId: 'blue_green' }), reconciler: RECONCILER, boardEpoch: EPOCH,
  }), (error) => error.statusCode === 409);

  receipts.close();
  const reopened = openDecisionReceipts(file);
  t.after(() => reopened.close());
  assert.equal(reopened.read(operationId).state, 'prepared');
  assert.equal(reopened.read(operationId).decisionCommitment, decisionCommitment(decision()));
  assert.equal(reopened.list().length, 1);
});

test('one reservation: a second claim is refused and only its own token may settle', async (t) => {
  const { receipts, operationId } = await store(t);
  const token = receipts.claim(operationId);
  assert.equal(typeof token, 'string');
  assert.equal(receipts.claim(operationId), null);
  assert.equal(receipts.inFlight(operationId), true);
  assert.throws(() => receipts.settle(operationId, 'not-the-token', { state: 'published', reason: 'proved-by-unblock' }), /reservation/);
  assert.equal(receipts.read(operationId).state, 'publishing');
  assert.equal(receipts.settle(operationId, token, { state: 'published', reason: 'proved-by-unblock' }).state, 'published');
  assert.equal(receipts.inFlight(operationId), false);
  assert.throws(() => receipts.settle(operationId, token, { state: 'unresolved', reason: 'board-refused' }), /cannot become/);
});

test('reconcile tells a receipt the ledger never issued from one that disagrees with the issued receipt', async (t) => {
  const { receipts, operationId } = await store(t);
  const readTask = async () => boardTask();
  const readEvents = async () => [];
  const unblock = async () => { throw new Error('neither refusal may reach the Board'); };

  const missing = await reconcile(receipts, operationId, {
    board: BOARD, readTask, readEvents, readDecision: async () => null, unblock,
  });
  assert.equal(missing.state, 'prepared');
  assert.equal(missing.reason, 'decision-receipt-missing');
  assert.equal(missing.posted, 0);
  assert.deepEqual(attempts(receipts, operationId), ['prepare:prepared']);

  for (const altered of [decision({ choiceId: 'blue_green' }), decision({ status: 'declined' })]) {
    const mismatched = await reconcile(receipts, operationId, {
      board: BOARD, readTask, readEvents, readDecision: async () => altered, unblock,
    });
    assert.equal(mismatched.state, 'prepared');
    assert.equal(mismatched.reason, 'decision-receipt-mismatch');
    assert.equal(mismatched.posted, 0);
  }
  assert.deepEqual(attempts(receipts, operationId), ['prepare:prepared']);
  assert.equal(receipts.read(operationId).state, 'prepared');
});

test('reconcile lifts the hold once, proves it from the Board event, and a settled receipt sends nothing more', async (t) => {
  const { receipts, operationId } = await store(t);
  const state = { task: boardTask(), events: [], unblocks: 0 };
  const readTask = async () => ({ ...state.task });
  const readEvents = async () => [...state.events];
  const unblock = async () => {
    state.unblocks += 1;
    state.task = boardTask({ blocked: null });
    state.events = [unblockEvent()];
    return { status: 200 };
  };

  const published = await reconcile(receipts, operationId, {
    board: BOARD, readTask, readEvents, readDecision: async () => decision(), unblock,
  });
  assert.equal(published.state, 'published');
  assert.equal(published.reason, 'proved-by-unblock');
  assert.equal(published.posted, 1);
  assert.equal(state.unblocks, 1);

  const again = await reconcile(receipts, operationId, {
    board: BOARD, readTask, readEvents, readDecision: async () => decision(),
    unblock: async () => { throw new Error('a settled receipt must not publish again'); },
  });
  assert.equal(again.reason, 'settled');
  assert.equal(again.posted, 0);
  assert.equal(state.unblocks, 1);
});

test('a lost acknowledgement stays unknown and is repaired by reading, never by a second write', async (t) => {
  const { receipts, operationId } = await store(t);
  const state = { task: boardTask(), events: [] };
  const lost = await reconcile(receipts, operationId, {
    board: BOARD,
    readTask: async () => ({ ...state.task }),
    readEvents: async () => [...state.events],
    readDecision: async () => decision(),
    unblock: async () => {
      state.task = boardTask({ blocked: null });
      state.events = [unblockEvent()];
      throw new Error('the reply was lost after the Board committed');
    },
  });
  assert.equal(lost.state, 'unresolved');
  assert.equal(lost.reason, 'unblock-outcome-unknown');
  assert.equal(lost.posted, 1);

  const repaired = await reconcile(receipts, operationId, {
    board: BOARD,
    readTask: async () => ({ ...state.task }),
    readEvents: async () => [...state.events],
    readDecision: async () => decision(),
    unblock: async () => { throw new Error('a committed unblock must not be written again'); },
  });
  assert.equal(repaired.state, 'published');
  assert.equal(repaired.reason, 'proved-by-read');
  assert.equal(repaired.posted, 0);
});

test('an unblock by another actor is not this decision effect', async (t) => {
  const { receipts, operationId } = await store(t);
  const foreign = await reconcile(receipts, operationId, {
    board: BOARD,
    readTask: async () => boardTask({ blocked: null }),
    readEvents: async () => [unblockEvent({ payload: { id: BOARD_TASK, by: { actor: 'pilot:user:grace' } } })],
    readDecision: async () => decision(),
    unblock: async () => { throw new Error('nothing may be written'); },
  });
  assert.equal(foreign.state, 'unresolved');
  assert.equal(foreign.reason, 'unblock-foreign');
  assert.equal(foreign.posted, 0);
});

test('the resume gate stays shut before publication, refuses another item, and admits exactly one resume', async (t) => {
  const { receipts, operationId } = await store(t);
  const state = { task: boardTask(), events: [] };
  const queue = { current: { status: 'queued', resumeItemId: ITEM } };
  const admissions = { count: 0 };
  const gate = () => resumeOnce(receipts, operationId, {
    board: BOARD,
    readTask: async () => ({ ...state.task }),
    readEvents: async () => [...state.events],
    readDecision: async () => decision(),
    readQueue: async () => queue.current,
    admit: async () => { admissions.count += 1; },
  });

  assert.equal((await gate()).reason, 'resume-before-reconcile');
  assert.equal(admissions.count, 0);

  await reconcile(receipts, operationId, {
    board: BOARD,
    readTask: async () => ({ ...state.task }),
    readEvents: async () => [...state.events],
    readDecision: async () => decision(),
    unblock: async () => {
      state.task = boardTask({ blocked: null });
      state.events = [unblockEvent()];
      return { status: 200 };
    },
  });
  queue.current = { status: 'queued', resumeItemId: 'another-item' };
  assert.equal((await gate()).reason, 'task-not-queued');
  assert.equal(admissions.count, 0);

  queue.current = { status: 'queued', resumeItemId: ITEM };
  assert.equal((await gate()).reason, 'resumed');
  assert.equal(admissions.count, 1);
  assert.equal((await gate()).reason, 'already-resumed');
  assert.equal(admissions.count, 1);
});

test('no untrusted thrown text reaches the receipt, its note or its attempt log', async (t) => {
  const { receipts, operationId } = await store(t);
  const secret = 'claim-token-super-secret';
  const failed = await reconcile(receipts, operationId, {
    board: BOARD,
    readTask: async () => boardTask(),
    readEvents: async () => [],
    readDecision: async () => decision(),
    unblock: async () => { throw new Error(secret); },
  });
  assert.equal(failed.state, 'unresolved');
  assert.equal(failed.reason, 'unblock-outcome-unknown');
  assert.ok(!JSON.stringify(failed).includes(secret));
  assert.ok(!JSON.stringify(receipts.read(operationId)).includes(secret));
  assert.ok(!JSON.stringify(receipts.attempts(operationId)).includes(secret));
  assert.ok(!JSON.stringify(receipts.list()).includes(secret));
});

test('a stale publishing crash marker with the hold still intact settles to unknown and recovers with one unblock', async (t) => {
  const { receipts, file, operationId } = await store(t);
  const token = receipts.claim(operationId);
  assert.equal(typeof token, 'string');
  assert.equal(receipts.read(operationId).state, 'publishing');
  // Simulate process crash before settle().
  receipts.close();

  const recovered = openDecisionReceipts(file);
  t.after(() => recovered.close());
  assert.equal(recovered.read(operationId).state, 'publishing');
  assert.equal(recovered.inFlight(operationId), false);

  const state = { task: boardTask(), events: [], unblocks: 0 };
  const result = await reconcile(recovered, operationId, {
    board: BOARD,
    readTask: async () => ({ ...state.task }),
    readEvents: async () => [...state.events],
    readDecision: async () => decision(),
    unblock: async () => {
      state.unblocks += 1;
      state.task = boardTask({ blocked: null });
      state.events = [unblockEvent()];
      return { status: 200 };
    },
  });
  assert.equal(result.state, 'published');
  assert.equal(result.reason, 'proved-by-unblock');
  assert.equal(result.posted, 1);
  assert.equal(state.unblocks, 1);
  assert.equal(recovered.read(operationId).state, 'published');
  assert.deepEqual(attempts(recovered, operationId), [
    'prepare:prepared',
    'publish:reserved',
    'settle:unresolved',
    'publish:reserved',
    'settle:published',
  ]);
  assert.equal(recovered.attempts(operationId)[2].reason, 'unblock-outcome-unknown');
});

test('closing a second handle preserves another handle live reservation until the owner settles and closes', async (t) => {
  const { receipts: handleA, file, operationId } = await store(t);
  const handleB = openDecisionReceipts(file);
  t.after(() => handleB.close());

  const token = handleA.claim(operationId);
  assert.equal(typeof token, 'string');
  assert.equal(handleA.inFlight(operationId), true);

  handleB.close();
  assert.equal(handleA.inFlight(operationId), true);

  const handleC = openDecisionReceipts(file);
  t.after(() => handleC.close());
  assert.equal(handleC.inFlight(operationId), true);

  const raced = await reconcile(handleC, operationId, {
    board: BOARD,
    readTask: async () => boardTask(),
    readEvents: async () => [],
    readDecision: async () => decision(),
    unblock: async () => { throw new Error('must not publish while another handle owns the reservation'); },
  });
  assert.equal(raced.state, 'publishing');
  assert.equal(raced.reason, 'publish-in-flight');
  assert.equal(raced.posted, 0);

  const settled = handleA.settle(operationId, token, { state: 'published', reason: 'proved-by-unblock' });
  assert.equal(settled.state, 'published');
  assert.equal(handleA.inFlight(operationId), false);
  assert.equal(handleC.inFlight(operationId), false);

  handleA.close();
  handleC.close();
});
