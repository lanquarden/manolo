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

import { drawWireframe, inspection, wireframes, visualTier } from './plugin/satellites.ts';

test('visual tiers increase mesh complexity and leave unknown selections unranked', () => {
  assert.deepEqual(
    wireframes.map((s) => s.edges.length),
    [0, 6, 12, 30],
  );
  assert.deepEqual(
    ['gpt-6-luna', 'gpt-6.2-sol', 'gpt-6.3-astra', 'custom', 'other/gpt-6.3-astra'].map(visualTier),
    [1, 2, 3, 0, 0],
  );
});

test('simultaneous events take turns at the monocle, then settle silently', () => {
  const pair = reconcile(reconcile(undefined, sky(), 0), sky(star(1), star(2)), 100);
  const poses = (now) => pair.seats.map((s) => inspection(pair, s.id, now));
  assert.deepEqual(poses(450), [1, 0]);
  assert.deepEqual(poses(1550), [0, 1]);
  assert.deepEqual(poses(2400), [0, 0]);
  assert.deepEqual(poses(Infinity), [0, 0]);
});

import { pose } from './plugin/gloves.ts';

test('posture alone never lifts a task to the monocle', () => {
  const scene = (state) => reconcile(undefined, sky({ ...star(1), state }), 0);
  for (const state of ['running', 'waiting', 'idle', 'blocked', 'finished', 'unknown']) {
    assert.ok(pose(scene(state), 0).y >= 37);
    assert.equal(pose(scene(state), 1).y, 3);
  }
  assert.equal(pose(scene('waiting'), 0).open, 1);
  assert.equal(pose(scene('blocked'), 0).open, 0);
  assert.equal(pose(scene('running'), 0.62).y, 31);
});

test('the glove closes at shoulder height before lifting to the lens', () => {
  const scene = reconcile(undefined, sky(star(1)), 0);
  assert.equal(pose(scene, 0.5).pinch, 0);
  assert.equal(pose(scene, 0.62).reach, 1);
  const grip = pose(scene, 0.71);
  assert.equal(grip.pinch, 1);
  assert.ok(grip.y > 30);
  assert.equal(pose(scene, 1).pinch, 1);
});


test('rotating tasks draw each wire once with transparent interiors', () => {
  for (const tier of [1, 2, 3]) {
    let strokes = 0;
    const ctx = {
      globalAlpha: 1,
      beginPath() {}, moveTo() {}, lineTo() {},
      stroke() { strokes++; },
      fill() { assert.fail('task faces must stay transparent'); },
    };
    drawWireframe(ctx, tier, 0.7, 174, true);
    assert.equal(strokes, wireframes[tier].edges.length);
    assert.equal(ctx.globalAlpha, 1);
  }
});
