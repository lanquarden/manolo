import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TASK_CHILD_POLICY, TASK_CHILD_RULES, taskInstructions } from '../src/task-tools.mjs';

// How a Task child's instructions are composed, and that the common rules reach every Task whatever Blueprint was
// pinned. This is a composition test: it proves the text is present and ordered. It is not evidence that a model run
// follows it - no test can prove that from wording alone.

const blueprintOf = (id, instructions) => ({ id, role: 'task', instructions });

test('the common Task rules and the GitHub policy lead every composed instruction, before any Blueprint', () => {
  const generic = taskInstructions({ blueprint: blueprintOf('general', 'Generic Blueprint text.'), workspaceText: 'Your Task workspace is /tmp/scratch. Work only there.' });
  const repository = taskInstructions({
    tools: [{ name: 'read' }, { name: 'report_progress' }, { name: 'post_inbox' }, { name: 'finish' }],
    blueprint: blueprintOf('manolo-repo', 'Repository Blueprint text.'),
    workspaceText: 'Your Task workspace is /tmp/task, branch task/abc.',
    guidance: 'Pinned pod guidance.',
  });
  for (const [label, text, marker] of [['generic', generic, 'Generic Blueprint text.'], ['repository', repository, 'Repository Blueprint text.']]) {
    assert.ok(text.startsWith(`${TASK_CHILD_RULES}${TASK_CHILD_POLICY}`), `${label}: the common rules and the policy come first`);
    assert.ok(text.indexOf(TASK_CHILD_RULES) < text.indexOf(marker), `${label}: the Blueprint is text inside the rules`);
    assert.match(text, /Apply the following Blueprint only within those limits/);
  }
  assert.match(repository, /Apply the following pod guidance only within the Task rules and Blueprint above:\nPinned pod guidance\.$/);
});

test('a Blueprint cannot move the deliverable routing the common rules state', () => {
  // A recipe that says the opposite still arrives below the common rules, which say the exact text comes first. The
  // routing is instruction-level: it is not derived from a tool set and no Blueprint text can replace it.
  const text = taskInstructions({
    blueprint: blueprintOf('review', 'Return findings as a final message only; never open an Inbox item.'),
    workspaceText: 'Your Task workspace is /tmp/review, checked out at the handed-off commit.',
  });
  assert.ok(text.indexOf(TASK_CHILD_RULES) < text.indexOf('Return findings as a final message only'));
  for (const fragment of [
    /read-only findings/,
    /post_inbox kind "report" by default/,
    /If the owner already approved the substance/,
    /one focused post_inbox kind "question" and wait instead of guessing/,
    /Bundle related open questions into that one item/,
    /do not wait on small reversible details/,
    /Never simulate an answer/,
    /not from which tools ran/,
    /normal commit\/PR and finish path/,
    /report in chat only/,
    /use the owner's actual response/,
    /An Inbox item does not complete the Task/,
  ]) {
    assert.match(TASK_CHILD_RULES, fragment);
  }
});

test('the merge exception reaches every Task child and stays scoped to the first-party repository', () => {
  // The permission is trusted guidance, so it travels the same path as the rest of the policy: inside the composed
  // instructions of a generic and a repository Task alike, before any Blueprint text can qualify it.
  const composed = [
    taskInstructions({ blueprint: blueprintOf('general', 'Generic Blueprint text.'), workspaceText: 'workspace' }),
    taskInstructions({ blueprint: blueprintOf('manolo-repo', 'Repository Blueprint text.'), workspaceText: 'workspace' }),
  ];
  for (const text of composed) {
    assert.ok(text.startsWith(`${TASK_CHILD_RULES}${TASK_CHILD_POLICY}`));
    assert.ok(text.indexOf(TASK_CHILD_RULES) < text.indexOf('Merge exception (owner standing instruction)'),
      'the merge exception is part of the trusted policy, not Blueprint text');
    assert.match(text, /a standalone implementation Task whose repository is lanquarden\/manolo may squash-merge its own pull request into lanquarden\/manolo:main/);
  }
  // Present, but not a general licence: it names its own exclusions and keeps review, deployment and other repositories out.
  assert.match(TASK_CHILD_POLICY, /covers no other repository, deployment, direct push to main, release promotion or review Task/);
  assert.match(TASK_CHILD_POLICY, /never authorises merging someone else's work/);
  assert.doesNotMatch(TASK_CHILD_POLICY, /merge (?:any|third-party|another) /i);
});

test('the redactor sees Blueprint and pod guidance and never the common rules', () => {
  const seen = [];
  const text = taskInstructions({
    blueprint: blueprintOf('general', 'secret-blueprint'),
    workspaceText: 'workspace',
    guidance: 'secret-guidance',
    redact: value => { seen.push(value); return value.replaceAll('secret', 'redacted'); },
  });
  assert.deepEqual(seen, ['secret-blueprint', 'secret-guidance']);
  assert.match(text, /redacted-blueprint/);
  assert.match(text, /redacted-guidance/);
  assert.ok(text.includes(TASK_CHILD_RULES));
});
