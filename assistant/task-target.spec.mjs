import assert from 'node:assert/strict';
import { test } from 'node:test';
import { taskTarget, taskTargetState, taskAccessProblem, targetReasonText } from './plugin/build-plan.ts';

test('only an empty hint defaults to General; a name or ID must match exactly one visible project', () => {
  const target = { name: 'manolo', workspace: 'target', task: 'ready' };
  const general = { name: 'Manolo', workspace: 'general', task: 'ready' };
  const resolve = (hint, ...extra) => taskTarget([general, target, ...extra], hint, general.workspace);
  assert.equal(resolve(''), 'general');
  assert.equal(resolve('manolo'), 'target');
  assert.equal(resolve('target'), 'target');
  assert.equal(resolve('removed'), '');
  assert.equal(resolve('manolo', { ...target, workspace: 'another' }), '');
  assert.equal(resolve('target', { name: 'target', workspace: 'another', task: 'ready' }), '');
});

test('task destinations explain reserved, shared, no-access, unavailable and ambiguous projects', () => {
  const general = { name: 'general', workspace: 'general', task: 'ready' };
  const main = { name: 'Manolo', workspace: 'main', task: 'ready' };
  const shared = { name: 'manolo', workspace: 'shared', task: 'shared' };
  const denied = { name: 'secret', workspace: 'denied', task: 'no-access' };
  const gone = { name: 'gone', workspace: 'gone', task: 'unavailable' };
  const projects = [general, main, shared, denied, gone];
  const state = (hint) => taskTargetState(projects, hint, general.workspace, main.workspace);
  assert.deepEqual(state(''), { workspace: 'general', reason: 'ok', project: general });
  assert.deepEqual(state('Manolo'), { workspace: '', reason: 'reserved', project: main });
  assert.deepEqual(state(main.workspace), { workspace: '', reason: 'reserved', project: main });
  assert.deepEqual(state('manolo'), { workspace: '', reason: 'shared', project: shared });
  assert.deepEqual(state('secret'), { workspace: '', reason: 'no-access', project: denied });
  assert.deepEqual(state('gone'), { workspace: '', reason: 'unavailable', project: gone });
  assert.equal(state('unknown').reason, 'missing');
  assert.equal(taskTargetState([...projects, { ...general, workspace: 'copy' }], 'general', general.workspace).reason, 'ambiguous');
  assert.match(taskAccessProblem('shared', 'manolo'), /^manolo is shared, not private/);
  assert.match(targetReasonText('reserved', 'Manolo'), /reserved for conversations/);
  assert.match(targetReasonText('no-access', 'secret'), /cannot create sessions/);
});
