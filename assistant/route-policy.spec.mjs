import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { defaultPolicy } from './plugin/route-policy.ts';
import { PolicyStore } from './plugin/route-store.ts';

const initial = [{ version: 0, policy: defaultPolicy }];
const custom = {
  enabled: true,
  prompt: 'Prefer local',
  worktree: 'Separate branches',
  projects: { alpha: 'Code' },
  machines: { desktop: 'Build' },
  models: { 'provider/model': 'Research' },
};

test('isolated owner history, stale editor rejection, durable rollback and reset as new versions', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'route-policy-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'policy.sqlite');
  const first = new PolicyStore(file);
  const second = new PolicyStore(file);
  t.after(() => second.close());
  assert.deepEqual(first.history('alice'), initial);
  first.history('alice')[0].policy.projects.alpha = 'mutation';
  assert.deepEqual(second.history('bob')[0].policy.projects, {});
  const v1 = first.save('alice', 0, custom);
  assert.deepEqual(v1, [{ version: 1, policy: custom }, ...initial]);
  first.close();
  assert.throws(() => second.save('alice', 0, defaultPolicy), /changed|stale/i);
  assert.deepEqual(second.history('alice'), v1);
  assert.deepEqual(second.history('bob'), initial);
  const reset = second.save('alice', 1, defaultPolicy);
  assert.deepEqual(reset, [{ version: 2, policy: defaultPolicy }, ...v1]);
  assert.deepEqual(second.save('alice', 2, reset[1].policy), [{ version: 3, policy: custom }, ...reset]);
});

test('invalid updates never advance the version', (t) => {
  const db = new PolicyStore(':memory:');
  t.after(() => db.close());
  for (const patch of [
    { enabled: 1 },
    { prompt: 'a'.repeat(4001) },
    { worktree: null },
    { projects: [] },
    { models: { unknown: 'test' } },
    { machines: { constructor: 'test' } },
    { projects: { x: 2 } },
    { machines: { x: 'x'.repeat(513) } },
    { owner: 'bob' },
  ]) {
    assert.throws(() => db.save('alice', 0, { ...custom, ...patch }));
  }
  for (const n of [-1, 0.1, NaN, 1]) assert.throws(() => db.save('alice', n, custom));
  assert.throws(() => db.save('', 0, custom));
  assert.deepEqual(db.history('alice'), initial);
});

test('decision field limits permit a full description and reject oversized maps', (t) => {
  const db = new PolicyStore(':memory:');
  t.after(() => db.close());
  const models = { 'provider/vendor/model': 'a'.repeat(512) };
  const policy = { ...custom, models, prompt: 'x'.repeat(4000) };
  assert.deepEqual(db.save('a', 0, policy)[0].policy, policy);
  const projects = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`p${i}`, 'Test']));
  assert.throws(() => db.save('a', 1, { ...policy, projects }));
  assert.throws(() => db.save('a', 1, { ...policy, prompt: '\ud800' }));
  assert.equal(db.history('a')[0].version, 1);
});
