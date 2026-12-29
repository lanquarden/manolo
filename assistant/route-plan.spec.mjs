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
  assert.match(plan.steps.join(' '), /AGENTS.md.*expected versus observed.*1234567890ab/);
  assert.match(plan.checks.join(' '), /Cargo/);
  assert.match(plan.risk, /Local edits/);
  assert.throws(() => evidencePlan(3, 'Fix browser', { ...probe, head: '' }, true, 'test'));
});

test('a named machine must uniquely match the fixed destination, never a local fallback', async () => {
  const {matchesMachine} = await import('./plugin/route-plan.ts');
  const rows = [{machine:'remote',name:'beast'}, {machine:'local',name:'This device'}];
  const hint = hints('Use Beast and lanquarden/manolo.');
  assert.equal(hint.project,'manolo');
  assert.equal(hint.repository,'lanquarden/manolo');
  assert.ok(matchesMachine(rows,hint.machine,'remote'));
  assert.ok(!matchesMachine(rows,hint.machine,'local'));
  assert.ok(!matchesMachine([...rows,{machine:'second',name:'Beast'}],hint.machine,'remote'));
  assert.throws(()=>hints('project:general Use Beast and lanquarden/manolo.'));
});
test('bounded diagnostic plans specify checks without quoting the prompt', () => {
  const probe = {head:'1234567890abcdef',dirty:false,evidence:['tasks.tsx','orchestration-server.ts'].map(f=>'Tracked: assistant/plugin/'+f)};
  const route = evidencePlan(0,'Fix handoff PRIVATE',probe,false,'fixture');
  assert.match(route.steps.join(' '),/planHandoff/);
  assert.doesNotMatch(route.steps.join(' '),/PRIVATE/);
  const calendar = evidencePlan(0,'Investigate calendar access',probe,false,'fixture');
  assert.match(calendar.checks.join(' '),/denied read/);
});
