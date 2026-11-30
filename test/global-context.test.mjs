import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openGlobalContext, validateGlobalFiles } from '../src/global-context.mjs';

const skill = '.agents/skills/focus/SKILL.md';

test('global revision directories contain ordinary files and publish a complete bundle', async t => {
  const root = await mkdtemp(join(tmpdir(), 'manolo-global-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = openGlobalContext(root);
  const one = store.save({ revision: null, files: { [skill]: 'one', 'AGENTS.md': 'Shared guidance.' } });
  assert.equal(store.activeRevision(), one.revision);
  const saved = store.read(one.revision);
  assert.equal(saved.agents, 'Shared guidance.');
  assert.equal(await readFile(join(saved.dir, skill), 'utf8'), 'one');
  const two = store.save({ revision: one.revision, files: { [skill]: 'two' } });
  assert.equal(store.read(two.revision).agents, '');
  assert.equal(await readFile(join(saved.dir, skill), 'utf8'), 'one');
  assert.throws(() => store.rollback({ revision: two.revision, target: one.previous }), { statusCode: 409 });
  store.rollback({ revision: two.revision, target: one.revision });
  assert.deepEqual(openGlobalContext(root).view(), { ...one, previous: two.revision });
  assert.deepEqual(store.save({ revision: one.revision, files: { 'AGENTS.md': 'Shared guidance.', [skill]: 'one' } }), store.view());
});

test('global context cannot write outside its layout or inject unbounded/non-text data', () => {
  for (const path of ['../AGENTS.md', '/AGENTS.md', '.agents/skills/a/../SKILL.md', '.agents/skills/a/foo\\bar', '.agents/skills/a/.git', 'files.json', '__proto__']) {
    assert.throws(() => validateGlobalFiles({ [path]: 'x' }), { statusCode: 400 });
  }
  assert.throws(() => validateGlobalFiles({ [skill]: 'x', [`${skill}/child`]: 'x' }), { statusCode: 400 });
  assert.throws(() => validateGlobalFiles({ [skill]: 'x\x00' }), { statusCode: 400 });
  assert.throws(() => validateGlobalFiles({ 'AGENTS.md': 'x'.repeat(4001) }), { statusCode: 400 });
  assert.throws(() => validateGlobalFiles({ [skill]: 'å'.repeat(32769) }), { statusCode: 413 });
});
