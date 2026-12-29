import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hints, summary, candidates, evidencePlan } from './plugin/route-plan.ts';
import { defaultPolicy as policy } from './plugin/route-policy.ts';

test('closed vocabulary excludes private context, identifiers, folder and repository contents', () => {
  assert.equal(summary('Fix browser for Alice alice@example.com secret:PRIVATE'), 'fix browser');
  const rows = candidates({ policy }, [
    {
      workspace: 'PRIVATE',
      machine: 'PRIVATE',
      folder: '/PRIVATE',
      name: 'PRIVATE',
      model: { provider: 'PRIVATE', model: 'PRIVATE' },
      probe: { head: 'PRIVATE', dirty: false, evidence: ['PRIVATE'] },
    },
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/);
});
test('explicit constraints stay separate from the summary and conflicting inputs stop', () => {
  assert.deepEqual(hints('Fix project="My project" model:chosen machine:local worktree:no'), {
    project: 'My project',
    model: 'chosen',
    machine: 'local',
    worktree: false,
  });
  assert.throws(() => hints('project:first project:second'));
  assert.throws(() => hints('worktree:unclear'));
});
test('steps use observed markers, worktree constraints and dirty-state caveats', () => {
  const probe = { head: '1234567890abcdef', dirty: true, evidence: ['Tracked: AGENTS.md', 'Tracked: Cargo.toml'] };
  const plan = evidencePlan(3, 'Fix connection handling', probe, true, 'test');
  assert.match(plan.steps.join(' '), /AGENTS.md.*connection handling.*1234567890ab/);
  assert.match(plan.checks.join(' '), /Cargo/);
  assert.match(plan.risk, /Local edits/);
  assert.throws(() => evidencePlan(3, 'Fix browser', { ...probe, head: '' }, true, 'test'));
});
