import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcile, steer } from './plugin/constellation.ts';

const star = (serial) => ({
  id: `run${serial}`,
  serial,
  sent: true,
  session: `session${serial}`,
  state: 'running',
  answeredAt: 0,
  report: 0,
});
const sky = (...stars) => ({ total: stars.length, stars, cursor: Math.max(0, ...stars.map((s) => s.serial)) });
const kinds = (scene) => scene.flights.map((f) => f.kind);

test('silent baseline, simultaneous dispatch, reorder, bidirectional replies, no replay', () => {
  const a = star(1),
    b = star(2);
  const first = reconcile(undefined, sky(), 0);
  const pair = reconcile(first, sky(a, b), 100);
  assert.deepEqual(kinds(pair), ['dispatch', 'dispatch']);
  const answer = sky({ ...b, answeredAt: 120, report: 7 }, a);
  const next = steer(reconcile(pair, answer, 5000), a.id, 5000);
  assert.deepEqual(
    next.seats.map((s) => [s.id, s.slot]),
    pair.seats.map((s) => [s.id, s.slot]),
  );
  assert.deepEqual(kinds(next), ['report', 'reply', 'steer']);
  assert.deepEqual(kinds(reconcile(next, answer, 10000)), []);
  assert.deepEqual(kinds(reconcile(undefined, answer, 10000)), []);
  assert.deepEqual(kinds(reconcile(pair, answer, 20000)), []);
});

test('no dispatch on claim, status churn, or when an older task returns from overflow', () => {
  const pending = { ...star(3), sent: false, state: 'unknown' };
  const initial = reconcile(undefined, sky(star(2)), 0);
  const claim = reconcile(initial, sky(pending, { ...star(2), state: 'blocked' }), 5000);
  assert.deepEqual(kinds(claim), []);
  const sent = reconcile(claim, sky(star(3), { ...star(1), report: 3 }), 10000);
  assert.deepEqual(kinds(sent), ['dispatch']);
  assert.equal(sent.flights[0].id, pending.id);
});
