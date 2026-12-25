import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routePrompt } from './plugin/prompt.ts';
const now = new Date(2030, 0, 1, 13).getTime();
test('reminders preview in local time and handle relative timing on either side', () => {
  for (const text of ['Remind me tomorrow at 9 to call Sam', 'Remind me to call Sam tomorrow at 9 am']) {
    const { draft } = routePrompt(text, now);
    assert.equal(draft.title, 'call Sam');
    assert.equal(draft.due, new Date(2030, 0, 2, 9).getTime());
  }
  assert.equal(routePrompt('Remind me in 5 minutes to check the oven', now).draft.due, now + 300000);
  assert.equal(
    routePrompt('Remind me to leave at 4:30 pm', now).draft.due,
    new Date(2030, 0, 1, 16, 30).getTime(),
  );
});
test('explicit work and decisions produce drafts; unclear timing and ordinary chat go to Manolo', () => {
  assert.equal(routePrompt('Create a task to review the plan').brief, 'review the plan');
  assert.equal(routePrompt('Research flights to Oslo').kind, 'task');
  assert.deepEqual(routePrompt('Decision: Where? | Oslo | Paris').draft.choices, ['Oslo', 'Paris']);
  for (const p of [
    'Can you help me?',
    'Remind me at 25:00 to leave',
    'Remind me tomorrow',
    'Remind me at 9 to go',
    'Remind me every day to walk',
    'Compare the options?',
  ])
    assert.equal(routePrompt(p, now).kind, 'chat', p);
});

test('explicit multiline requests and build verbs route locally; ambiguous questions remain chat',()=>{
  assert.equal(routePrompt(' Task: fix this\nCan we test it? ').kind,'task');
  assert.equal(routePrompt('Please build a theme').kind,'task');
  assert.equal(routePrompt('Build a theme?').kind,'chat');
});
