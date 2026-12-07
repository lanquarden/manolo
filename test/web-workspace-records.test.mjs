import assert from 'node:assert/strict';
import test from 'node:test';
import { deliveryCue, parseTaskItem } from '../web/features/tasks/model.ts';

// The three records a Task's answer leaves behind, in the wording the detail shows. The receipt says **recorded**; the
// ledger says **queued**; only its own `deliveredAt` says the answer reached the running child. Collapsing any two of them
// is what makes a Task look resumed while its answer is still waiting, so each is asserted by itself here.

const item = (overrides = {}) => ({
  id: 'a'.repeat(32), kind: 'question', title: 'Which bin day is it?', status: 'answered', ...overrides,
});

const task = (overrides = {}) => ({
  id: 'b'.repeat(32), title: 'Rake the leaves', status: 'queued', scheduled: false, input: '',
  items: [], progress: [], transcript: [], ...overrides,
});

test('deliveredAt is parsed, so the detail can tell an answer from a delivery', () => {
  const parsed = parseTaskItem(item({ deliveredAt: '2026-01-01T10:00:05.000Z', respondedAt: '2026-01-01T10:00:00.000Z' }));
  assert.equal(parsed.deliveredAt, '2026-01-01T10:00:05.000Z');
  assert.equal(parsed.respondedAt, '2026-01-01T10:00:00.000Z');
  // An item the ledger has not stamped carries nothing rather than a guess.
  assert.equal(parseTaskItem(item()).deliveredAt, undefined);
});

test('the detail names the stage the answer is really at', () => {
  // Recorded and queued: the receipt's effect, not a claim that anything started.
  assert.equal(deliveryCue(task({ items: [item()] })), 'Queued to resume once a worker claims it.');
  // Claimed but not delivered: the one state the old copy lied about.
  assert.equal(deliveryCue(task({ status: 'running', items: [item()] })), 'Resuming — delivery not confirmed.');
  // Delivered: the ledger's own stamp is the only proof.
  assert.equal(deliveryCue(task({ status: 'running', items: [item({ deliveredAt: '2026-01-01T10:00:05.000Z' })] })),
    'Resumed: the answer was delivered to the running Task.');
  // A newer open item is the state that matters; an older answer's delivery is history.
  assert.equal(deliveryCue(task({
    status: 'waiting',
    items: [item(), item({ id: 'c'.repeat(32), status: 'open' })],
    activeItem: item({ id: 'c'.repeat(32), status: 'open' }),
  })), undefined);
  // A terminal Task shows its outcome, not a resume in progress.
  assert.equal(deliveryCue(task({ status: 'done', items: [item()] })), undefined);
  // Nothing answered: nothing to say.
  assert.equal(deliveryCue(task({ status: 'running', items: [] })), undefined);
  // A block the owner has to read wins over the delivery line.
  assert.equal(deliveryCue(task({ status: 'running', blocked: 'The worktree is missing.', items: [item()] })), undefined);
});
