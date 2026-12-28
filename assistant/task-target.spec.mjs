import assert from 'node:assert/strict';
import { test } from 'node:test';
import { taskTarget } from './plugin/build-plan.ts';

test('only an empty hint defaults to General; a name or ID must match exactly one visible project', () => {
  const target = { name: 'manolo', workspace: 'target' };
  const general = { name: 'Manolo', workspace: 'general' };
  const resolve = (hint, ...extra) => taskTarget([general, target, ...extra], hint, general.workspace);
  assert.equal(resolve(''), 'general');
  assert.equal(resolve('manolo'), 'target');
  assert.equal(resolve('target'), 'target');
  assert.equal(resolve('removed'), '');
  assert.equal(resolve('manolo', { ...target, workspace: 'another' }), '');
  assert.equal(resolve('target', { name: 'target', workspace: 'another' }), '');
});

test('no sole-project fallback and no coordinator dispatch, even with misleading titles', () => {
  const main = { name: 'Manolo', workspace: 'conversation' };
  const code = { name: 'manolo', workspace: 'development' };
  const resolve = (hint) => taskTarget([main, code], hint, 'missing', main.workspace);
  assert.equal(taskTarget([code], '', ''), '');
  for (const hint of ['', 'Manolo', 'conversation']) assert.equal(resolve(hint), '');
  assert.equal(resolve('manolo'), code.workspace);
});
