import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectTask } from './plugin/supervision.ts';
const facts = {
  review: 'open',
  status: 'sent',
  at: 10,
  answeredAt: 0,
  busy: 0,
  activity: 'idle',
  feedback: 'clear',
  lastReport: null,
};
const posture = (change) => projectTask({ ...facts, ...change }).posture;
test('supervision uses typed facts rather than claims, idle time or report wording', () => {
  assert.equal(posture({}), 'idle');
  assert.equal(posture({ activity: 'unknown' }), 'unknown');
  assert.equal(posture({ answeredAt: 8 }), 'idle');
  assert.equal(posture({ answeredAt: 15 }), 'review');
  assert.equal(posture({ lastReport: { kind: 'progress', summary: 'Finished!' } }), 'idle');
  assert.equal(posture({ lastReport: { kind: 'completed', summary: 'Blocked' } }), 'review');
  assert.equal(posture({ lastReport: { kind: 'blocked', summary: 'All done' } }), 'blocked');
});
test('explicit closure, open questions, dispatch uncertainty and live execution outrank completion claims', () => {
  const completed = { lastReport: { kind: 'completed' } };
  assert.equal(posture({ ...completed, busy: 1 }), 'working');
  assert.equal(posture({ ...completed, activity: 'failed' }), 'blocked');
  assert.equal(posture({ ...completed, status: 'bound' }), 'unknown');
  assert.equal(posture({ ...completed, status: 'failed' }), 'blocked');
  assert.equal(posture({ ...completed, activity: 'busy', feedback: 'pending' }), 'waiting');
  assert.equal(posture({ ...completed, review: 'closed' }), 'closed');
});
