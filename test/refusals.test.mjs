import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createWorkerModels } from '../src/worker-runtime.mjs';
import { installTasks } from '../src/task-tools.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { MAX_PREVIEW_TASK_ASSETS } from '../src/preview-image.mjs';
import { pngBytes } from '../fixtures/preview-assets.mjs';
import { sealBlueprintSnapshot } from '../src/work-blueprints.mjs';
import { refusal, refusalError, refusalOf } from '../src/refusals.mjs';
import { createTaskPod } from '../fixtures/task-pod-harness.mjs';

// #91: a refusal is an answer the caller can act on. One contract at the model-visible boundaries converted in this slice -
// create_task's catalog, argument, cooldown, profile and fan-out refusals, post_inbox's argument, picture-budget and yield
// refusals, finish's yield and structural-evidence refusals, and the child-wait fences - with a stable code, the rule
// responsible, every safe-to-report fault, the measured or redacted shape of the input, what passed, typed available
// actions and the unchanged sentence. The cases below are the ones that can silently go wrong:
//
//   * the contract is closed and parseable, and its facts are primitives rather than a copy of the request;
//   * a real Pi harness reports every safe fault of one call at once, opens nothing, echoes nothing, and does not turn the
//     refusal into a success;
//   * two identical refused calls answer identical bytes, so a retry is comparable;
//   * a create refused for a cooling profile writes no Task and spends no operation key, while a replay of a committed
//     call still answers its receipt before any live check;
//   * fan-out and catalog refusals carry measured counts and only moves the caller already has;
//   * a malformed create_task argument is answered by this tool rather than by Pi's own refusal, which quotes the entire
//     call - a private brief included - into the tool result and the transcript;
//   * a park refused for the Task's picture budget is named as a resource bound rather than a malformed body, and each 409
//     names the ledger fact that refused it instead of merging two causes into one sentence;
//   * a ledger message at the park is redacted before it can carry a secret;
//   * finish's required-pull-request and workspace-evidence refusals keep their stable code and measured shape while the
//     URL, its owner, the configured destination and any worktree path stay out of every field.

const durable = name => import(pathToFileURL(join(import.meta.dirname, `../node_modules/@earendil-works/pi-durable/dist/${name}`)));
const { BACKGROUND_CONTEXT: context } = await import(pathToFileURL(join(import.meta.dirname, '../node_modules/@earendil-works/chord/dist/context/index.js')));
const { Harness, createRegistry, defineDocFamily } = await durable('index.js');
const { MemoryStorage } = await durable('storage/memory.js');

// The pod's own Task documents, read and arranged from here as read-only probes: a session-scoped family document is
// addressed by its kind and key, so the same kind names the records `src/task-tools.mjs` writes.
const TaskRunProbe = defineDocFamily({
  kind: 'manolo.task-run', scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true,
});
const TaskExecutionProbe = defineDocFamily({
  kind: 'manolo.task-execution', scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true,
});

const KEYS = ['code', 'rule', 'parameters', 'faults', 'observed', 'passes', 'actions', 'error'];
const MARK = 'K7REFUSALMARKER';
const TASK_TOOLS = ['report_progress', 'post_inbox', 'finish'];

const until = async (check, label) => {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(5);
  }
  assert.fail(`Timed out: ${label}`);
};

// --- the contract itself ------------------------------------------------------------------------------------

test('the refusal contract is closed, ordered and safe by construction', () => {
  const one = refusal({
    code: 'profile_cooling', rule: 'create_task.profile_availability', parameters: ['profile', 'notBefore', 'profile'],
    faults: [{ parameter: 'profile', code: 'cooling', error: 'The profile is cooling.' }],
    observed: { profile: 'review-profile', until: '2026-01-01T00:00:00.000Z', probe: false, profiles: ['other-profile'] },
    passes: ['profile'], actions: [{ type: 'retry_after', at: '2026-01-01T00:00:00.000Z' }],
    error: 'Model profile “review-profile” is cooling down.',
  });
  assert.deepEqual(Object.keys(one), KEYS);
  assert.deepEqual(one.parameters, ['profile', 'notBefore'], 'a repeated parameter is named once');
  // A refusal may publish what it measured, never a nested copy of what was sent.
  assert.throws(() => refusal({ code: 'x', rule: 'x.y', observed: { request: { title: MARK } }, error: 'no' }), TypeError);
  // A measure is one value, never prose: a string with whitespace in it is a sentence (which has its own field) or text the
  // caller sent, so publishing it as a measurement is a contract error rather than a leak.
  assert.throws(() => refusal({ code: 'x', rule: 'x.y', observed: { profile: `A ${MARK} sentence` }, error: 'no' }), TypeError);
  assert.throws(() => refusal({ code: 'x', rule: 'x.y', observed: { notes: ['ok', `A ${MARK} sentence`] }, error: 'no' }), TypeError);
  assert.equal(refusal({ code: 'x', rule: 'x.y', observed: { profile: 'review-profile', until: '2026-01-01T00:00:00.000Z' }, error: 'no' }).observed.profile, 'review-profile');
  // Actions are typed and closed: an unknown move, or a value the caller would have to supply, is a programming error here
  // and can never reach a model.
  assert.throws(() => refusal({ code: 'x', rule: 'x.y', actions: [{ type: 'grant_admin' }], error: 'no' }), TypeError);
  assert.throws(() => refusal({ code: 'x', rule: 'x.y', actions: [{ type: 'retry', value: MARK }], error: 'no' }), TypeError);
  assert.throws(() => refusal({ code: 'x', rule: 'x.y', actions: [{ type: 'use_offered' }], error: 'no' }), TypeError);
  assert.throws(() => refusal({ code: 'UPPER', rule: 'x.y', error: 'no' }), TypeError);
  // Invisible characters are stripped from every sentence, so the text is what a reader can see.
  assert.equal(refusal({ code: 'x', rule: 'x.y', error: 'a\u0000b\u202ec' }).error, 'abc');

  // The error and the body are the same facts, and an old sentence that is not a contract reads as no contract at all.
  const error = refusalError(one, 429);
  assert.equal(error.statusCode, 429);
  assert.equal(error.code, 'profile_cooling');
  assert.equal(JSON.stringify(refusalOf(error)), JSON.stringify(one));
  assert.equal(refusalOf(new Error('Model profile is cooling down.')), undefined);

  // Serialisation is stable: the same facts give the same bytes, which is what makes a retry comparable.
  const again = refusal({
    code: 'profile_cooling', rule: 'create_task.profile_availability', parameters: ['profile', 'notBefore'],
    faults: [{ parameter: 'profile', code: 'cooling', error: 'The profile is cooling.' }],
    observed: { profile: 'review-profile', until: '2026-01-01T00:00:00.000Z', probe: false, profiles: ['other-profile'] },
    passes: ['profile'], actions: [{ type: 'retry_after', at: '2026-01-01T00:00:00.000Z' }],
    error: 'Model profile “review-profile” is cooling down.',
  });
  assert.equal(JSON.stringify(again), JSON.stringify(one));
});

// --- post_inbox: every fault of one call, through the real harness -------------------------------------------

async function fixtureRuntime() {
  const cfg = { mode: 'fixture', agentId: 'agent', relay: 'http://in-process.invalid' };
  const { models, model } = await createWorkerModels(cfg, {});
  const seen = [];
  const fixture = models.getProvider('manolo-fixture');
  const streamSimple = fixture.streamSimple;
  models.setProvider({
    ...fixture,
    streamSimple: (...args) => {
      seen.push(structuredClone(args[1]?.messages ?? []));
      return streamSimple(...args);
    },
  });
  return { cfg, models, model, seen };
}

// `redact`, `workspaceRoot` and `park` are the seams the Inbox park cases need: the worker's own secret redaction, a Task
// workspace a body's picture is really read from, and a ledger whose park fails the way an injected fault does. Everything
// else is the real tool, the real ledger and a real Pi harness. `taskGit` replaces the fixture's read-only workspace with
// one a finish case can arrange: the fixture check always passes, and a structural failure or a handoff URL is what these
// cases decide per Task.
async function openHarnessPod(t, { blueprints, redact = text => text, workspaceRoot, park, taskGit } = {}) {
  const runtime = await fixtureRuntime();
  const registry = createRegistry();
  const opened = openTaskStore(new DatabaseSync(':memory:'));
  const store = park === undefined ? opened : {
    ...opened,
    park: (...args) => {
      const thrown = park(...args);
      if (thrown !== undefined) throw thrown;
      return opened.park(...args);
    },
  };
  const workspace = () => ({ kind: 'scratch', path: workspaceRoot?.() ?? '/tmp/task-workspace' });
  const git = taskGit ?? (workspaceRoot === undefined ? undefined : {
    workspaceRoot, prepareScratch: async () => workspace(), assertWorkspace: async () => workspace(),
    checkFinish: async () => ({ ok: true, commit: 'a'.repeat(40), base: 'b'.repeat(40) }),
    cleanup: async () => ({ removed: false }),
  });
  const tasks = installTasks(registry, {
    store, cfg: runtime.cfg, model: runtime.model, models: runtime.models, profiles: new Map(),
    redact, now: () => Date.now(),
    scopeOfTurn: () => ({ owner: 'owner', scope: 'scope' }), scopeOfOwner: owner => ({ owner, scope: 'scope' }),
    ...(blueprints !== undefined && { blueprints }),
    ...(git !== undefined && { taskGit: git }),
  });
  const harness = await Harness.open(new MemoryStorage(), {
    models: runtime.models, registry,
    settings: () => ({ extensions: [], followUpMode: 'one-at-a-time', afterFailedRun: 'continue' }),
  }, context);
  tasks.attach(harness);
  harness.resume();
  t.after(async () => { await harness.close(context); opened.db.close(); });
  return { store, tasks, harness, seen: runtime.seen, opened };
}

const callDirective = args => `fixture-tool:${JSON.stringify({ name: 'post_inbox', args })}`;
const toolDirective = (name, args) => `fixture-tool:${JSON.stringify({ name, args })}`;

async function startTask(pod, {
  title, input, tools = TASK_TOOLS, orchestrator = false, prepare, finishRequired = true, requiresPr = false, repository,
}) {
  const snapshot = sealBlueprintSnapshot({
    id: 'general', role: 'task', description: 'probe', instructions: 'Probe.', tools, files: [],
    ...(orchestrator && { orchestrator: true }),
    ...(repository !== undefined && { repository }),
  });
  const assignment = pod.store.create({
    owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title, input: prepare ? 'prepare' : input,
    blueprint: { id: snapshot.id, revision: snapshot.revision }, blueprintSnapshot: snapshot, finishRequired, requiresPr,
  });
  // A case that has to arrange the ledger before the call runs does it here: after the row exists, before dispatch admits
  // this execution, exactly as the pod would have written it.
  if (prepare) pod.store.db.prepare('UPDATE task_ledger SET input=? WHERE id=?').run(prepare(assignment.id), assignment.id);
  const claimed = pod.store.claim(Date.now());
  assert.equal(claimed.id, assignment.id);
  const dispatched = await pod.tasks.dispatch(claimed);
  return { id: assignment.id, outcome: dispatched.outcome };
}

const terminal = (store, id) => until(() => {
  const task = store.get('scope', id);
  return ['done', 'failed', 'cancelled'].includes(task?.status) && task;
}, `terminal Task ${id}`);

// Every distinct tool result the model was handed, once each. A captured stream carries the whole conversation, so the same
// result is seen again on every later turn, and Pi's own call ids are the fixture's rather than this pod's: the result's own
// bytes are what make the list the answers rather than the captures.
const toolResultsFor = (seen, name) => {
  const results = new Map();
  for (const message of seen.flat()) {
    if (message?.role !== 'toolResult' || message.toolName !== name) continue;
    const text = (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n');
    const key = `${message.isError === true}:${text}`;
    if (results.has(key)) continue;
    results.set(key, { isError: Boolean(message.isError), text });
  }
  return [...results.values()];
};

test('a real harness reports every post_inbox fault at once, opens nothing, echoes nothing, and refuses twice identically', async t => {
  const pod = await openHarnessPod(t);
  // Four independent mistakes in one call. The refused key's value is a benign marker, so "nothing echoed" is a fact about
  // the text rather than about the sentence. Pi frames a thrown pre-validation refusal with its own `<harness>` line; the
  // contract follows it verbatim, which is why the assertions below read the object from the first brace.
  const args = { kind: 'reminder', title: '   ', body: '', preview: `A ${MARK} payload.` };
  const first = await startTask(pod, { title: 'multi fault', input: callDirective(args) });
  assert.equal(first.outcome, 'admitted');
  assert.equal((await terminal(pod.store, first.id)).status, 'done', 'a refused call does not fail the Task');
  assert.equal(pod.store.get('scope', first.id).items.length, 0, 'a refused call opens no Inbox item');

  const [refused] = toolResultsFor(pod.seen, 'post_inbox');
  assert.ok(refused, 'the model was handed the refusal');
  assert.equal(refused.isError, true, 'a refusal is not a success');
  assert.equal(refused.text.includes(MARK), false, 'the contract repeats no part of the call');
  const line = refused.text.split('\n').find(row => row.includes('{"code"'));
  const body = JSON.parse(line.slice(line.indexOf('{')).replace(/\n<\/harness>$/, ''));
  assert.deepEqual(Object.keys(body), KEYS);
  assert.equal(body.code, 'invalid_arguments');
  assert.equal(body.rule, 'post_inbox.arguments');
  // Every fault, not just the first: the extra argument, the kind, the blank title and the empty body.
  assert.deepEqual(body.faults.map(fault => fault.code), ['unknown_argument', 'invalid_kind', 'title_empty', 'invalid_body']);
  assert.deepEqual(body.parameters, ['kind', 'title', 'body']);
  assert.deepEqual(body.observed, { titleLength: 3 });
  assert.deepEqual(body.passes, []);
  assert.deepEqual(body.actions, [{ type: 'retry', parameters: ['kind', 'title', 'body'] }]);
  // The sentence a caller already knew is still there, joined with the other faults' own sentences.
  assert.match(body.error, /post_inbox has an unknown argument; allowed arguments are kind, title, body, choices, audience\./);
  assert.match(body.error, /kind must be one of question, report\./);
  assert.match(body.error, /title must not be empty\./);
  assert.match(body.error, /body must not be empty\./);

  // The same call again, in a fresh Task with the same state, answers the identical contract byte for byte: a retry is
  // comparable and a second attempt is not a different answer.
  const second = await startTask(pod, { title: 'multi fault again', input: callDirective(args) });
  assert.equal(second.outcome, 'admitted');
  assert.equal((await terminal(pod.store, second.id)).status, 'done');
  assert.equal(toolResultsFor(pod.seen, 'post_inbox').at(-1).text, refused.text);
  assert.equal(pod.store.get('scope', second.id).items.length, 0);
});

test('a post_inbox call after the yield is refused with no available action and opens no second item', async t => {
  const pod = await openHarnessPod(t);
  const parked = await startTask(pod, {
    title: 'park once',
    input: callDirective({ kind: 'question', title: 'Which day?', body: 'Two days are available; which should I use?' }),
  });
  assert.equal(parked.outcome, 'admitted');
  const waiting = await until(() => {
    const detail = pod.store.get('scope', parked.id);
    return detail.status === 'waiting' && detail.activeItem?.id && detail;
  }, 'the Task parked on its Inbox item');
  assert.equal(waiting.items.length, 1);

  // The woken call is the same submission's result and answers with the owner's response; the refusal shape is proved on
  // the argument boundary above, and the park itself is unchanged here. The item is answered so the Task can finish.
  pod.store.respond('scope', waiting.activeItem.id, 'Use Tuesday.');
  const delivered = await until(async () => {
    const claimed = pod.store.claim(Date.now());
    const dispatched = claimed && await pod.tasks.dispatch(claimed);
    return dispatched?.outcome === 'delivered';
  }, 'the answer delivered to the parked call');
  assert.equal(delivered, true);
  assert.equal((await terminal(pod.store, parked.id)).status, 'done');
  assert.equal(pod.store.get('scope', parked.id).items.length, 1, 'the resumed call opens no second item');
});

// The yield boundary is a fence in the run record, not a status on the tool. A model that puts a second Task call in the
// same round as `post_inbox`, or a recovery that continues before the park's signal resolves, reaches a tool of an
// execution that has already yielded. Every such call must be answered with the one contract - the stable
// `execution_yielded` code, the rule of the tool that was called, and no action, because the owner's answer is the only
// move - and must write nothing. These cases run the real Pi harness on the real ledger: the fixture holds its first
// generation at a gate file, so the marker is committed before any tool of the execution runs, and the model is handed the
// refusal as its tool result.
const postYieldPod = async (t, marker, directive = toolDirective('report_progress', { note: marker })) => {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-post-yield-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gate = join(dir, 'gate');
  const pod = await openHarnessPod(t);
  const task = await startTask(pod, {
    title: `post yield ${marker}`,
    input: `fixture:gate:${gate}\n${directive}`,
  });
  assert.equal(task.outcome, 'admitted');
  const execution = await until(() => pod.harness.snapshot(TaskExecutionProbe, task.id, context), 'the admitted execution');
  await pod.harness.commit(async tx => {
    const run = await tx.doc(TaskRunProbe, execution.conversationId, null);
    run.yielded = task.id;
  }, context);
  writeFileSync(gate, '');
  return { pod, task };
};

test('a Task tool called after this execution yielded is refused as a contract and writes nothing', async t => {
  const first = await postYieldPod(t, MARK);
  // Two calls of the refused execution: the progress note the fixture asked for, and the finish it then tried so the run
  // could end. The first keeps its old sentence, and both carry the same code and no available action.
  await until(() => toolResultsFor(first.pod.seen, 'finish')[0], 'the post-yield finish refusal');
  const progress = parseRefusal(toolResultsFor(first.pod.seen, 'report_progress')[0]);
  assert.deepEqual(Object.keys(progress), KEYS);
  assert.deepEqual(progress, {
    code: 'execution_yielded', rule: 'report_progress.yield', parameters: [],
    faults: [{ code: 'already_yielded', error: 'This execution already yielded; no progress was recorded.' }],
    observed: {}, passes: ['note'], actions: [],
    error: 'This execution already yielded; no progress was recorded.',
  });
  const finish = parseRefusal(toolResultsFor(first.pod.seen, 'finish')[0]);
  assert.deepEqual(finish, {
    code: 'execution_yielded', rule: 'finish.yield', parameters: [],
    faults: [{ code: 'already_yielded', error: 'This execution already yielded; finish is not available until the owner responds.' }],
    observed: {}, passes: ['summary'], actions: [],
    error: 'This execution already yielded; finish is not available until the owner responds.',
  });
  // Nothing was written by either refusal: no progress note, no accepted finish, and no rejected finish either - this
  // execution never got to call finish, so the Task's own record is exactly what the yield left it.
  assert.equal(first.pod.store.get('scope', first.task.id).progress.some(note => note.note === MARK), false,
    'a refused progress note is not recorded');
  assert.equal(first.pod.store.meta(first.task.id).finishAccepted, false, 'a refused finish is not recorded as accepted');
  const execution = await first.pod.harness.snapshot(TaskExecutionProbe, first.task.id, context);
  assert.equal(execution.finishRejected, undefined, 'a yield refusal is not a finish the execution attempted');
  // The execution's own way out of a yield is the owner's answer, which this case does not produce: the Task is stopped
  // here rather than left for a settlement that belongs to another path.
  first.pod.store.cancel('scope', first.task.id, Date.now());
  assert.equal((await terminal(first.pod.store, first.task.id)).status, 'cancelled');

  // The same execution state in a second Task answers byte-for-byte the same contracts: a retry is comparable.
  const second = await postYieldPod(t, MARK);
  await until(() => toolResultsFor(second.pod.seen, 'finish')[0], 'the second post-yield finish refusal');
  assert.equal(toolResultsFor(second.pod.seen, 'report_progress')[0].text, toolResultsFor(first.pod.seen, 'report_progress')[0].text);
  assert.equal(toolResultsFor(second.pod.seen, 'finish')[0].text, toolResultsFor(first.pod.seen, 'finish')[0].text);
  assert.equal(second.pod.store.get('scope', second.task.id).progress.some(note => note.note === MARK), false);
  assert.equal(second.pod.store.meta(second.task.id).finishAccepted, false);
  second.pod.store.cancel('scope', second.task.id, Date.now());
  assert.equal((await terminal(second.pod.store, second.task.id)).status, 'cancelled');

  // A summary that is only whitespace has not passed its own non-empty check at this fence, so the refusal must not report it
  // as having passed - the yield is the first thing checked, and the fields beside it stay honest about what already passed.
  const whitespace = await postYieldPod(t, MARK, toolDirective('finish', { summary: '   ' }));
  await until(() => toolResultsFor(whitespace.pod.seen, 'finish')[0], 'the whitespace-summary finish refusal');
  const blank = parseRefusal(toolResultsFor(whitespace.pod.seen, 'finish')[0]);
  assert.deepEqual([blank.code, blank.rule, blank.passes, blank.faults.map(fault => fault.code)],
    ['execution_yielded', 'finish.yield', [], ['already_yielded']]);
  assert.deepEqual(blank.actions, []);
  whitespace.pod.store.cancel('scope', whitespace.task.id, Date.now());
  assert.equal((await terminal(whitespace.pod.store, whitespace.task.id)).status, 'cancelled');
});

// The park's refusals, through the real ledger. The tool used to fold every non-400 status into one sentence and one code: a
// 429 from the Task's picture budget became `invalid_body` with a retry of the same body (a call that can never succeed, and
// a body that is perfectly valid Markdown), and both 409s - a finish already accepted, an item already open - collapsed into
// "This Task already has an open Inbox item or is no longer running." A caller reading that cannot tell which move it has,
// and in the finish case no move at all. These cases prove each cause is named from the ledger's own state.
const parseRefusal = result => {
  assert.ok(result, 'the model was handed the refusal');
  assert.equal(result.isError, true, 'a refusal is not a success');
  const line = result.text.split('\n').find(row => row.includes('{"code"'));
  return JSON.parse(line.slice(line.indexOf('{')).replace(/\n<\/harness>$/, ''));
};

// The picture budget, through the real ledger and the real reader. A Task's pictures are bound to the items that carried
// them, so the budget's own eviction never treats a posted picture as a spare capture: what was posted stays posted and the
// next insert is the one that crosses. Two facts matter here beyond the code and the measured count. The ledger's own 429
// sentence ("attach or discard one first") names tools a Task child has not got, and it states that the Task is already full
// - which a park refused for a body whose pictures do not fit cannot prove. And the move the refusal publishes has to be one
// that actually parks.
const pictureBudgetPod = async t => {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-refusal-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'charts'), { recursive: true });
  writeFileSync(join(dir, 'charts', 'latency.png'), pngBytes(6, 4, [20, 90, 200]));
  writeFileSync(join(dir, 'charts', 'second.png'), pngBytes(4, 3, [90, 20, 200]));
  const pod = await openHarnessPod(t, { workspaceRoot: () => dir });
  return {
    pod,
    // Pictures this Task already holds, as that many posted reports would have left them: each is bound to an item.
    seed: (taskId, count) => {
      const insert = pod.store.db.prepare(`INSERT INTO task_preview_assets(id,task_id,mime,width,height,bytes,data,created_at,attached_item_id)
        VALUES(?,?,?,?,?,?,?,?,?)`);
      for (let index = 0; index < count; index += 1) {
        insert.run(`asset-${taskId.slice(0, 8)}-${index}`, taskId, 'image/png', 1, 1, 1, Buffer.from([1]),
          new Date().toISOString(), 'item-bound');
      }
    },
    held: taskId => pod.store.db.prepare('SELECT COUNT(*) AS n FROM task_preview_assets WHERE task_id=?').get(taskId).n,
    items: taskId => pod.store.get('scope', taskId).items.length,
    report: (body, title = 'Latency report') => callDirective({ kind: 'report', title, body }),
  };
};

test('a picture budget refusal names the bound this park would cross, not a state the Task is not in', { timeout: 45_000 }, async t => {
  const { pod, seed, held, items, report } = await pictureBudgetPod(t);
  // One free slot, and a body that names two pictures: the second insert is the one that crosses, so the Task was never full
  // and nothing was attached. This is the shape the ledger's own sentence gets wrong, and the one this refusal must not.
  const { id } = await startTask(pod, {
    title: 'one picture free',
    prepare: taskId => {
      seed(taskId, MAX_PREVIEW_TASK_ASSETS - 1);
      return report(`Peak latency fell.\n\n![Chart](./charts/latency.png)\n\n![Second](./charts/second.png)`);
    },
  });
  const body = parseRefusal(await until(() => toolResultsFor(pod.seen, 'post_inbox')[0], 'the park refusal'));
  assert.deepEqual(Object.keys(body), KEYS);
  assert.equal(body.code, 'preview_budget_exceeded');
  assert.equal(body.rule, 'post_inbox.picture_budget');
  assert.deepEqual(body.parameters, ['body']);
  assert.deepEqual(body.faults.map(fault => fault.code), ['resource_bound']);
  assert.deepEqual(body.observed, { status: 429, images: 2 }, 'the count is this call body, measured here');
  assert.deepEqual(body.passes, ['kind', 'title']);
  // The one move that can work is a corrected body; nothing here calls the body's text malformed.
  assert.deepEqual(body.actions, [{ type: 'retry', parameters: ['body'] }]);
  assert.match(body.error, /picture budget/i);
  assert.match(body.error, /without that picture|fewer pictures/);
  assert.doesNotMatch(body.error, /invalid|must be Markdown/i);
  // The fault is code-owned, because the ledger's sentence is not true for this caller: it has no attach and no discard tool,
  // and the park rolled back with a slot still free.
  const fault = body.faults[0].error;
  assert.doesNotMatch(fault, /attach|discard/i, 'a Task child has no attach and no discard tool');
  assert.doesNotMatch(fault, /already holds the maximum/i, 'this Task held one free slot');
  assert.match(fault, /picture budget/i);
  assert.equal(held(id), MAX_PREVIEW_TASK_ASSETS - 1, 'the park stored none of the body pictures');
  assert.equal(items(id), 0, 'a refused park opens no item');

  // The advice is the move that works: the same body with fewer pictures parks its one picture.
  const fewer = await startTask(pod, {
    title: 'fewer pictures',
    prepare: taskId => {
      seed(taskId, MAX_PREVIEW_TASK_ASSETS - 1);
      return report(`Peak latency fell.\n\n![Chart](./charts/latency.png)`);
    },
  });
  assert.equal(await until(() => items(fewer.id) === 1, 'the fewer-picture body to park'), true);
  assert.equal(held(fewer.id), MAX_PREVIEW_TASK_ASSETS);
});

test('a full picture budget refuses the picture and parks the body without it', { timeout: 45_000 }, async t => {
  const { pod, seed, held, items, report } = await pictureBudgetPod(t);
  const full = MAX_PREVIEW_TASK_ASSETS;
  const { id } = await startTask(pod, {
    title: 'every picture held',
    prepare: taskId => {
      seed(taskId, full);
      return report(`Peak latency fell.\n\n![Chart](./charts/latency.png)`);
    },
  });
  const body = parseRefusal(await until(() => toolResultsFor(pod.seen, 'post_inbox')[0], 'the park refusal'));
  assert.equal(body.code, 'preview_budget_exceeded');
  assert.deepEqual(body.observed, { status: 429, images: 1 });
  assert.doesNotMatch(body.faults[0].error, /attach|discard/i);
  assert.equal(held(id), full, 'nothing was stored by the refused park');
  assert.equal(items(id), 0);

  // The published move, in full: the body without its picture parks, and opens its item.
  const without = await startTask(pod, {
    title: 'no picture',
    prepare: taskId => {
      seed(taskId, full);
      return report('Peak latency fell; the chart is in the Task workspace.');
    },
  });
  assert.equal(await until(() => items(without.id) === 1, 'the body without the picture to park'), true);
});

// Each 409 has its own cause, arranged on the ledger's own row before the call runs: the tool has to name the fact that
// refused it rather than folding the two into one sentence.
const INBOX_ITEM_CALL = callDirective({ kind: 'question', title: 'Which day?', body: 'Two days are available; which should I use?' });

test('a park refused after the finish was accepted says exactly that, and offers no move it has not got', { timeout: 30_000 }, async t => {
  // A finish lands between this call and its park, which is the one window in which the ledger refuses the park for it: the
  // seam writes the same column an accepted finish writes, and the park that follows is the ledger's own.
  const pod = await openHarnessPod(t, {
    park: ({ taskId }) => {
      pod.opened.db.prepare('UPDATE task_ledger SET finish_accepted_at=? WHERE id=?').run(new Date().toISOString(), taskId);
    },
  });
  const { id } = await startTask(pod, { title: 'finish accepted', input: INBOX_ITEM_CALL });
  const body = parseRefusal(await until(() => toolResultsFor(pod.seen, 'post_inbox')[0], 'the park refusal'));
  assert.deepEqual(Object.keys(body), KEYS);
  assert.equal(body.code, 'inbox_conflict');
  assert.equal(body.rule, 'post_inbox.park');
  assert.deepEqual(body.parameters, []);
  assert.deepEqual(body.faults.map(fault => fault.code), ['finish_accepted']);
  assert.match(body.error, /[Ff]inish was already accepted/);
  assert.doesNotMatch(body.error, /open Inbox item|no longer running/);
  // No move exists: the Task is concluding, and suggesting a retry would send the caller back to the same refusal.
  assert.deepEqual(body.actions, []);
  assert.equal(body.observed.status, 409);
  assert.equal(pod.store.get('scope', id).items.length, 0, 'the refused park opened no item');
});

test('a park refused for an item already open names that item, and the answer that resumes the Task', { timeout: 30_000 }, async t => {
  const pod = await openHarnessPod(t);
  await startTask(pod, {
    title: 'item already open',
    prepare: taskId => {
      pod.store.db.prepare(`INSERT INTO task_inbox_items(id,task_id,kind,title,status,created_at,body)
        VALUES(?,?,?,?, 'open', ?,?)`).run('b'.repeat(32), taskId, 'question', 'Synthetic open item',
        new Date().toISOString(), JSON.stringify({ version: 1, markdown: 'Synthetic.', images: [] }));
      return INBOX_ITEM_CALL;
    },
  });
  const body = parseRefusal(await until(() => toolResultsFor(pod.seen, 'post_inbox')[0], 'the park refusal'));
  assert.equal(body.code, 'inbox_conflict');
  assert.equal(body.rule, 'post_inbox.park');
  assert.deepEqual(body.faults.map(fault => fault.code), ['already_open']);
  assert.match(body.error, /already has an open Inbox item/);
  assert.match(body.error, /answer to that item is what resumes this Task/);
  assert.deepEqual(body.actions, []);
});

test('a ledger failure at the park is redacted before it can reach the model', { timeout: 30_000 }, async t => {
  const secret = 'K7PARKSECRET';
  // A message this file did not write is the only thing at this boundary that could carry a secret. The worker's own
  // redactor is the one every other projection applies, and it has to apply here too.
  const pod = await openHarnessPod(t, {
    redact: text => text.split(secret).join('[redacted]'),
    park: () => Object.assign(new Error(`The item could not be stored: ${secret}`), { statusCode: 400 }),
  });
  await startTask(pod, { title: 'redacted park', input: callDirective({ kind: 'report', title: 'Report', body: 'Nothing of note.' }) });
  const result = await until(() => toolResultsFor(pod.seen, 'post_inbox')[0], 'the redacted refusal');
  assert.equal(result.text.includes(secret), false, 'the redactor is applied to a message this file did not write');
  assert.match(result.text, /\[redacted\]/);
  const body = parseRefusal(result);
  assert.equal(body.code, 'invalid_body');
  assert.equal(body.faults[0].error.includes(secret), false);
});

// --- create_task: cooldown, replay, fan-out, catalog ---------------------------------------------------------

const T0 = 1_700_000_000_000;
const PROFILE = { id: 'review-profile', description: 'review probe', model: 'fixture', provider: 'manolo-fixture' };
const OTHER = { id: 'other-profile', description: 'second probe', model: 'fixture', provider: 'manolo-fixture' };
const configured = profile => ({
  id: profile.id, description: profile.description, model: { modelId: profile.model, provider: profile.provider },
});
const PROFILES = new Map([[PROFILE.id, configured(PROFILE)], [OTHER.id, configured(OTHER)]]);
const models = { getModel: (provider, modelId) => ({ id: modelId, provider, reasoning: false, input: ['text'] }) };

const orchestratorPin = () => sealBlueprintSnapshot({
  id: 'orchestrator', role: 'task', description: 'Orchestrates', instructions: 'Delegate, then finish.',
  tools: ['create_task', 'finish'], files: [], orchestrator: true,
});
const toolApi = (pod, conversationId, taskId) => ({ conversationId, taskId, commit: pod.harness.commit, now: () => pod.clock.now });
const rows = store => store.db.prepare('SELECT count(*) AS n FROM task_ledger').get().n;

async function admittedOrchestrator(pod) {
  const pin = orchestratorPin();
  const taskId = pod.createTask({
    title: 'Parent', input: 'delegate', finishRequired: true,
    blueprintSnapshot: pin, blueprint: { id: pin.id, revision: pin.revision },
  });
  const claimed = pod.claim();
  assert.equal(claimed.id, taskId);
  assert.equal((await pod.dispatch(claimed)).outcome, 'admitted');
  return { taskId, conversationId: pod.document(taskId).conversationId };
}

const createTaskTool = pod => pod.tasks.orchestrator.tools.find(tool => tool.name === 'create_task');
const refused = async (call, label) => {
  try { await call(); }
  catch (error) {
    const body = refusalOf(error);
    assert.ok(body, `${label}: the refusal is a contract`);
    assert.deepEqual(Object.keys(JSON.parse(error.message)), KEYS);
    return { error, body };
  }
  assert.fail(`${label}: the create was expected to be refused`);
};

// The same Pi boundary for create_task. `prepareCreateArguments` used to repair only `blueprintRevision`, so every other
// malformed argument - an object where a title belongs, an empty title, a misspelled key - reached the schema, and the
// harness answered with its own `Validation failed … Received arguments:` text: the whole call, a private task brief
// included, written into the tool result, the invalid-arguments diagnostic and the transcript an owner reads. This case
// proves the repair now answers every fault of one call itself, in the contract, and still admits a well-formed call.
test('a malformed create_task call is refused by this tool, never by the harness echo of the call', { timeout: 30_000 }, async t => {
  const general = sealBlueprintSnapshot({
    id: 'general', role: 'task', description: 'Generic Task', instructions: 'Do the work.',
    tools: ['report_progress', 'post_inbox', 'finish'], files: [],
  });
  const pod = await openHarnessPod(t, { blueprints: () => new Map([[general.id, general]]) });
  const orchestratorTools = ['create_task', 'report_progress', 'post_inbox', 'finish'];
  // One call with six independent mistakes, and a `task` that is perfectly valid: the marker in it is the private text an
  // echoed argument object would publish beside them.
  const malformed = {
    title: { marker: MARK },
    task: `A private ${MARK} brief.`,
    profile: `Not A Profile ${MARK}`,
    reviewOf: 'not-a-task-id',
    notBefore: { at: MARK },
    requiresPullRequest: 'yes',
    pullRequest: MARK,
  };
  const first = await startTask(pod, {
    title: 'malformed create', input: toolDirective('create_task', malformed),
    tools: orchestratorTools, orchestrator: true,
  });
  assert.equal(first.outcome, 'admitted');
  assert.equal((await terminal(pod.store, first.id)).status, 'done', 'a refused call does not fail the Task');
  assert.equal(rows(pod.store), 1, 'a refused create writes no child Task');

  const [result] = toolResultsFor(pod.seen, 'create_task');
  assert.ok(result, 'the model was handed the refusal');
  assert.equal(result.isError, true, 'a refusal is not a success');
  assert.equal(result.text.includes(MARK), false, 'neither the contract nor the harness echoes any part of the call');
  const line = result.text.split('\n').find(row => row.includes('{"code"'));
  const body = JSON.parse(line.slice(line.indexOf('{')).replace(/\n<\/harness>$/, ''));
  assert.deepEqual(Object.keys(body), KEYS);
  assert.equal(body.code, 'invalid_arguments');
  assert.equal(body.rule, 'create_task.arguments');
  // Every fault, not just the first: the unknown key, the object where a title belongs, the two malformed ids and the
  // scheduling value that is not text. The unknown key is not named - a key is the caller's text too.
  assert.deepEqual(body.faults.map(fault => fault.code),
    ['unknown_argument', 'not_text', 'not_an_id', 'not_an_id', 'not_a_boolean', 'not_text']);
  assert.deepEqual(body.parameters, ['title', 'profile', 'reviewOf', 'requiresPullRequest', 'notBefore']);
  assert.deepEqual(body.observed, {
    titleShape: 'object', profileShape: 'string', profileLength: malformed.profile.length,
    reviewOfShape: 'string', reviewOfLength: malformed.reviewOf.length,
    requiresPullRequestShape: 'string', requiresPullRequestLength: malformed.requiresPullRequest.length,
    notBeforeShape: 'object',
  });
  assert.deepEqual(body.passes, ['task']);
  assert.deepEqual(body.actions, [{ type: 'retry', parameters: ['title', 'profile', 'reviewOf', 'requiresPullRequest', 'notBefore'] }]);
  assert.match(body.error, /create_task has an unknown argument; allowed arguments are title, task, blueprint, blueprintRevision, profile, reviewOf, rereview, requiresPullRequest, notBefore\./);
  assert.match(body.error, /title must be plain text\./);

  // The identical call again answers the identical bytes, and still writes nothing.
  const second = await startTask(pod, {
    title: 'malformed create again', input: toolDirective('create_task', malformed),
    tools: orchestratorTools, orchestrator: true,
  });
  assert.equal((await terminal(pod.store, second.id)).status, 'done');
  assert.equal(toolResultsFor(pod.seen, 'create_task').at(-1).text, result.text);
  assert.equal(rows(pod.store), 2, 'the second Task is the only row either refused call wrote');

  // An empty title is the same leak in its smallest form: the schema's `minLength` refuses it, and its refusal quotes the
  // whole call, the private brief included. The repair answers it instead, and Pi's coercion of a primitive title is still
  // the schema's decision rather than this tool's.
  const emptyAt = toolResultsFor(pod.seen, 'create_task').length;
  const emptyTitle = await startTask(pod, {
    title: 'empty title', input: toolDirective('create_task', { title: '', task: `A private ${MARK} brief.` }),
    tools: orchestratorTools, orchestrator: true,
  });
  assert.equal((await terminal(pod.store, emptyTitle.id)).status, 'done');
  const empty = await until(() => toolResultsFor(pod.seen, 'create_task').at(emptyAt), 'the empty-title refusal');
  assert.equal(empty.text.includes(MARK), false);
  const emptyBody = parseRefusal(empty);
  assert.deepEqual(emptyBody.faults.map(fault => fault.code), ['empty']);
  assert.deepEqual(emptyBody.parameters, ['title']);
  assert.deepEqual(emptyBody.passes, ['task']);
  assert.equal(rows(pod.store), 3, 'the third Task is the only row any refused call wrote');

  // The same boundary for the one refusal with a code of its own: a wrong-shaped pin beside a wrong-shaped title keeps
  // `invalid_blueprint_revision`, reports both faults, and still echoes nothing. The harness is the real one, so this proves
  // Pi hands both through the repair rather than re-validating and quoting the call. It runs before the admitted case below,
  // because a queued child is what the scheduler claims next.
  const pinAt = toolResultsFor(pod.seen, 'create_task').length;
  await startTask(pod, {
    title: 'pin beside a bad title',
    input: toolDirective('create_task', { title: { marker: MARK }, task: `A private ${MARK} brief.`, blueprintRevision: null }),
    tools: orchestratorTools, orchestrator: true,
  });
  const pin = parseRefusal(await until(() => toolResultsFor(pod.seen, 'create_task').at(pinAt), 'the pin refusal'));
  assert.equal(pin.code, 'invalid_blueprint_revision');
  assert.deepEqual(pin.faults.map(fault => [fault.parameter, fault.code]), [
    ['title', 'not_text'], ['blueprintRevision', 'not_sha256_text'],
  ]);
  assert.deepEqual(pin.parameters, ['title', 'blueprintRevision']);
  assert.deepEqual(pin.passes, ['task']);
  assert.equal(pin.error.includes(MARK), false, 'the pin refusal repeats no part of the call either');
  assert.equal(rows(pod.store), 4, 'the refused pin wrote its outer Task and no child');

  // The repair refuses only what the schema would have refused: a well-formed call through the same boundary is admitted.
  const before = toolResultsFor(pod.seen, 'create_task').length;
  await startTask(pod, {
    title: 'well formed create', input: toolDirective('create_task', { title: 'Child', task: 'Do the work.', blueprint: 'general' }),
    tools: orchestratorTools, orchestrator: true,
  });
  const created = JSON.parse((await until(
    () => toolResultsFor(pod.seen, 'create_task').at(before),
    'the admitted create\u2019s own answer',
  )).text);
  assert.equal(created.status, 'queued');
  assert.equal(pod.store.task(created.id).blueprint_id, 'general');
  assert.equal(rows(pod.store), 6, 'a refused call creates nothing while an admitted one creates exactly its child');
});

// The pin refusal is the one refusal at this boundary with a code of its own, and it used to be answered before the rest of
// the call was read: `prepareCreateArguments({title: {}, blueprintRevision: null})` named the pin and dropped the title and
// the missing required field, so a caller fixed one fault only to be refused again for the next. The code stays stable - it
// is the one a caller already matches on - and every other fault of the same call travels beside it, once each.
test('a pin refusal keeps its stable code and reports every other fault of the same call', async t => {
  const pod = await createTaskPod(t, { profiles: PROFILES, models });
  const tool = createTaskTool(pod);

  // A null pin is Pi's "property absent" for an optional field, which would silently pin the revision in force; beside it,
  // the title is an object, the required `task` is missing, and one key is undeclared. Every one of those is reported.
  const { body, error } = await refused(
    () => tool.prepareArguments({ title: { marker: MARK }, blueprintRevision: null, pullRequest: MARK }),
    'a null pin beside three other faults',
  );
  assert.equal(body.code, 'invalid_blueprint_revision');
  assert.equal(body.rule, 'create_task.blueprint_revision');
  assert.deepEqual(body.faults.map(fault => [fault.parameter ?? null, fault.code]), [
    [null, 'unknown_argument'], ['title', 'not_text'], ['task', 'missing'], ['blueprintRevision', 'not_sha256_text'],
  ]);
  assert.deepEqual(body.parameters, ['title', 'task', 'blueprintRevision'], 'a parameter is named once');
  assert.deepEqual(body.observed, {
    titleShape: 'object', taskShape: 'undefined', blueprintRevisionShape: 'null',
  });
  assert.deepEqual(body.passes, [], 'nothing in this call already passed');
  assert.deepEqual(body.actions, [
    { type: 'retry', parameters: ['title', 'task', 'blueprintRevision'] },
    { type: 'ask_owner', about: ['blueprintRevision'] },
  ]);
  // The stable sentence is still the first one, so a reader that only knew the old prose keeps it; the rest follows it.
  assert.match(body.error, /^blueprintRevision must be one 64-character lowercase hexadecimal SHA-256 catalog revision;/);
  assert.match(body.error, /title must be plain text\./);
  assert.match(body.error, /task is required\./);
  assert.equal(error.message.includes(MARK), false, 'no part of the call is echoed');

  // The pin alone is exactly the refusal it always was: one parameter, the two moves, and what the call already got right.
  const pinOnly = await refused(
    () => tool.prepareArguments({ title: 'ok', task: 'work', blueprintRevision: null }),
    'a null pin alone',
  );
  assert.deepEqual(pinOnly.body.parameters, ['blueprintRevision']);
  assert.deepEqual(pinOnly.body.observed, { blueprintRevisionShape: 'null' });
  assert.deepEqual(pinOnly.body.passes, ['title', 'task']);
  assert.deepEqual(pinOnly.body.actions, [
    { type: 'retry', parameters: ['blueprintRevision'] }, { type: 'ask_owner', about: ['blueprintRevision'] },
  ]);

  // An oversized value is the one overlap: the generic text field refuses it on its own bound too. The pin's fault is the
  // one reported, its UTF-16 length is the measure published, and the revision is not also listed among the passes.
  const oversized = await refused(
    () => tool.prepareArguments({ title: 'ok', task: 'work', blueprintRevision: 'a'.repeat(140) }),
    'an oversized pin',
  );
  assert.deepEqual(oversized.body.faults.map(fault => [fault.parameter, fault.code]), [['blueprintRevision', 'not_sha256_text']]);
  assert.deepEqual(oversized.body.observed, { blueprintRevisionShape: 'string', blueprintRevisionLength: 140 });
  assert.deepEqual(oversized.body.passes, ['title', 'task']);

  // A number is refused as a pin even though Pi would coerce it as text, so it is a fault and never a pass.
  const numeric = await refused(
    () => tool.prepareArguments({ title: 'ok', task: 'work', blueprintRevision: 5 }),
    'a numeric pin',
  );
  assert.deepEqual(numeric.body.observed, { blueprintRevisionShape: 'number' });
  assert.deepEqual(numeric.body.passes, ['title', 'task']);
  assert.equal(rows(pod.store), 0, 'not one refused call wrote a Task');
});

test('a notBefore this tool cannot read is refused by its own scheduling rule, not by the repair', async t => {
  const pod = await createTaskPod(t, { profiles: PROFILES, models });
  const parent = await admittedOrchestrator(pod);
  const tool = createTaskTool(pod);
  const created = rows(pod.store);

  // The repair reads `notBefore` as text, so text it cannot schedule is answered by `create_task.schedule` with its own code.
  // `Date.parse` is the reader: it rejects "tomorrow", and it accepts forms that are not ISO date-time text at all - a bare
  // date, `Jan 1 2030`, `2030/01/01` - so this is a compatibility validator, not an ISO one. The documentation says so, and
  // the accepted forms stay accepted rather than being narrowed here.
  const unreadable = await refused(
    () => tool.execute({ title: 'later', task: 'work', notBefore: 'tomorrow' }, toolApi(pod, parent.conversationId, 'when-1'), {}),
    'an unreadable instant',
  );
  assert.equal(unreadable.body.code, 'invalid_not_before');
  assert.equal(unreadable.body.rule, 'create_task.schedule');
  assert.deepEqual(unreadable.body.faults.map(fault => [fault.parameter, fault.code]), [['notBefore', 'not_iso8601']]);
  assert.deepEqual(unreadable.body.parameters, ['notBefore']);
  assert.deepEqual(unreadable.body.passes, ['title', 'task']);
  assert.deepEqual(unreadable.body.actions, [{ type: 'retry', parameters: ['notBefore'] }]);
  assert.equal(rows(pod.store), created, 'an unreadable instant writes nothing');

  // A form `Date.parse` accepts is admitted, and a past instant stays past - already due, not refused. A time beyond the
  // 366-day horizon is clamped to it rather than rejected.
  const loose = await tool.execute(
    { title: 'loose', task: 'work', notBefore: 'Jan 1 2030' }, toolApi(pod, parent.conversationId, 'when-2'), {},
  );
  const looseRow = pod.store.task(JSON.parse(loose.output[0].text).id);
  assert.equal(looseRow.not_before, T0 + 366 * 24 * 60 * 60_000, 'a form the reader accepts is scheduled, clamped to the horizon');
  const past = await tool.execute(
    { title: 'past', task: 'work', notBefore: '2020-01-01T00:00:00.000Z' }, toolApi(pod, parent.conversationId, 'when-3'), {},
  );
  const pastRow = pod.store.task(JSON.parse(past.output[0].text).id);
  assert.equal(pastRow.not_before, Date.parse('2020-01-01T00:00:00.000Z'), 'a past instant stays past');
  assert.equal(pastRow.status, 'queued', 'and is already due rather than refused');
});

test('a refused text argument publishes the length its own bound counts, not the UTF-16 units', async t => {
  const pod = await createTaskPod(t, { profiles: PROFILES, models });
  const tool = createTaskTool(pod);
  const emoji = '😀';
  // Pi's schema counts code points, so the bound admits exactly that many emoji and the next one is refused. The published
  // length has to be the number the rule refused on - not the UTF-16 units the string happens to occupy, which is what made
  // a 121-emoji title report 242 against a 120-character sentence.
  const { body } = await refused(
    () => tool.prepareArguments({ title: emoji.repeat(121), task: 'ok' }),
    'an over-long emoji title',
  );
  assert.deepEqual(body.faults.map(fault => fault.code), ['too_long']);
  assert.deepEqual(body.parameters, ['title']);
  assert.deepEqual(body.passes, ['task']);
  const limit = Number(body.error.match(/(\d+) characters or fewer/)[1]);
  assert.equal(body.observed.titleLength, limit + 1, 'the length is the number the rule refused on');
  assert.equal(body.observed.titleShape, 'string');
  // The admitted call proves the unit: `limit` code points is exactly the bound, and it occupies twice as many UTF-16 units.
  const admitted = tool.prepareArguments({ title: emoji.repeat(limit), task: 'ok' });
  assert.equal([...admitted.title].length, limit);
  assert.equal(admitted.title.length, limit * 2);
  // The same unit for the other bounded text field, so this is the rule's unit rather than a title's.
  const longTask = await refused(
    () => tool.prepareArguments({ title: 'ok', task: emoji.repeat(4001) }),
    'an over-long emoji assignment',
  );
  assert.deepEqual(longTask.body.faults.map(fault => fault.code), ['too_long']);
  const taskLimit = Number(longTask.body.error.match(/(\d+) characters or fewer/)[1]);
  assert.equal(longTask.body.observed.taskLength, taskLimit + 1);
});

test('create_task refuses a cooling profile with measured facts and only the moves it already has', async t => {
  const pod = await createTaskPod(t, { profiles: PROFILES, models });
  const parent = await admittedOrchestrator(pod);
  const tool = createTaskTool(pod);
  const call = 'cool-1';
  const created = rows(pod.store);
  const untilEpoch = T0 + 10 * 60_000;
  pod.store.profiles.cool({ profileId: PROFILE.id, until: untilEpoch, reason: 'probe', now: T0 });

  const first = await refused(
    () => tool.execute({ title: 'second', task: 'work', profile: PROFILE.id }, toolApi(pod, parent.conversationId, call), {}),
    'cooling profile',
  );
  assert.equal(first.body.code, 'profile_cooling');
  assert.equal(first.body.rule, 'create_task.profile_availability');
  assert.deepEqual(first.body.parameters, ['profile', 'notBefore']);
  assert.deepEqual(first.body.observed, {
    profile: PROFILE.id, until: new Date(untilEpoch).toISOString(), probe: false, profiles: [OTHER.id],
  });
  assert.deepEqual(first.body.passes, ['profile']);
  assert.deepEqual(first.body.actions, [
    { type: 'retry_after', at: new Date(untilEpoch).toISOString() },
    { type: 'use_offered', parameter: 'profile', values: [OTHER.id] },
  ]);
  assert.match(first.body.error, new RegExp(PROFILE.id));
  assert.match(first.body.error, new RegExp(new Date(untilEpoch).toISOString()));
  assert.match(first.body.error, /never swapped/);
  assert.equal(rows(pod.store), created, 'a refused create writes nothing');

  // The same refused call again answers the identical bytes; a refusal is stable, not a stream of new sentences.
  const second = await refused(
    () => tool.execute({ title: 'second', task: 'work', profile: PROFILE.id }, toolApi(pod, parent.conversationId, call), {}),
    'cooling profile again',
  );
  assert.equal(second.error.message, first.error.message);
  assert.equal(rows(pod.store), created);

  // A refused attempt spends no operation key: once the breaker clears, the same call is a new create rather than a
  // replay of something that never happened.
  pod.store.profiles.clear(PROFILE.id);
  const admitted = JSON.parse((await tool.execute(
    { title: 'second', task: 'work', profile: PROFILE.id }, toolApi(pod, parent.conversationId, call), {},
  )).output[0].text);
  assert.equal(admitted.status, 'queued');
  assert.equal(rows(pod.store), created + 1);
});

test('a cooldown refusal publishes catalog facts, never an id the catalog does not serve', async t => {
  const pod = await createTaskPod(t, { profiles: PROFILES, models });
  const parent = await admittedOrchestrator(pod);
  const tool = createTaskTool(pod);
  // A cooldown row can outlive the profile it names - a rename, a profile retired from the bundle - so the availability
  // check has to be answered from the catalog, not from a caller's string. The refusal is the catalog's own: unknown.
  pod.store.profiles.cool({ profileId: 'retired-profile', until: T0 + 10 * 60_000, reason: 'probe', now: T0 });
  const { body, error } = await refused(
    () => tool.execute({ title: 'retired', task: 'work', profile: 'retired-profile' }, toolApi(pod, parent.conversationId, 'retired-1'), {}),
    'a cooling profile the catalog no longer serves',
  );
  assert.equal(body.code, 'unknown_profile');
  assert.equal(body.observed.profile, undefined, 'no cooldown is published for a profile this worker cannot serve');
  assert.equal(error.message.includes('retired-profile'), false, 'the id the caller sent is not republished');
  assert.equal(rows(pod.store), 1, 'nothing was created');
});

test('a replayed create answers its committed receipt before the cooling check can refuse it', async t => {
  const pod = await createTaskPod(t, { profiles: PROFILES, models });
  const parent = await admittedOrchestrator(pod);
  const tool = createTaskTool(pod);
  const api = toolApi(pod, parent.conversationId, 'replay-1');
  const first = JSON.parse((await tool.execute({ title: 'first', task: 'work', profile: PROFILE.id }, api, {})).output[0].text);
  const created = rows(pod.store);

  pod.store.profiles.cool({ profileId: PROFILE.id, until: T0 + 10 * 60_000, reason: 'probe', now: T0 });
  const replay = JSON.parse((await tool.execute({ title: 'first', task: 'work', profile: PROFILE.id }, api, {})).output[0].text);
  assert.equal(replay.id, first.id, 'the receipt precedes the live availability check');
  assert.equal(rows(pod.store), created, 'and the replay creates nothing');
});

test('the fan-out refusal carries the measured counts and the two legal moves', async t => {
  const pod = await createTaskPod(t);
  const parent = await admittedOrchestrator(pod);
  const tool = createTaskTool(pod);
  await tool.execute({ title: 'First', task: 'work' }, toolApi(pod, parent.conversationId, 'fan-1'), {});
  await tool.execute({ title: 'Second', task: 'work' }, toolApi(pod, parent.conversationId, 'fan-2'), {});
  const children = rows(pod.store);
  const { body } = await refused(
    () => tool.execute({ title: 'Third', task: 'work' }, toolApi(pod, parent.conversationId, 'fan-3'), {}),
    'fan-out cap',
  );
  assert.equal(body.code, 'fan_out_cap');
  assert.equal(body.rule, 'create_task.fan_out');
  assert.deepEqual(body.parameters, []);
  assert.deepEqual(body.observed, { active: 2, limit: 2 });
  assert.deepEqual(body.actions, [{ type: 'wait_for_children' }, { type: 'do_in_this_task' }]);
  assert.deepEqual(body.actions.map(action => action.type), ['wait_for_children', 'do_in_this_task']);
  assert.match(body.error, /fan-out limit is 2/);
  assert.match(body.error, /wait_for_children/);
  assert.match(body.error, /in this Task yourself/);
  assert.equal(rows(pod.store), children, 'no third child is written');
});

test('catalog and profile refusals name a safe rule and never a private path or a substituted choice', async t => {
  const general = sealBlueprintSnapshot({
    id: 'general', role: 'task', description: 'Generic Task', instructions: 'Do the work.', tools: ['finish'], files: [],
  });
  const catalogMap = new Map([[general.id, general]]);
  const hidden = '/synthetic-private/blueprints/active.json';
  let fault;
  const pod = await createTaskPod(t, {
    blueprints: () => {
      if (fault) throw Object.assign(new Error(`EACCES: permission denied, open '${hidden}'`), { code: 'EACCES', path: hidden });
      return catalogMap;
    },
  });
  const parent = await admittedOrchestrator(pod);
  const tool = createTaskTool(pod);

  // A revision this worker does not serve is refused with the safe facts and no substitution.
  const mismatch = await refused(
    () => tool.execute({ title: 'pin', task: 'work', blueprint: 'general', blueprintRevision: 'a'.repeat(64) }, toolApi(pod, parent.conversationId, 'pin-1'), {}),
    'revision mismatch',
  );
  assert.equal(mismatch.body.code, 'blueprint_revision_mismatch');
  assert.deepEqual(mismatch.body.parameters, ['blueprintRevision']);
  assert.deepEqual(mismatch.body.observed, { blueprint: 'general', requestedRevision: 'a'.repeat(64), availableRevision: general.revision });
  assert.deepEqual(mismatch.body.passes, ['blueprint']);
  assert.deepEqual(mismatch.body.actions.map(action => action.type), ['retry', 'inspect', 'ask_owner']);
  assert.equal(mismatch.error.message.includes(hidden), false);

  // An unknown profile keeps its sentence and gains one move that already exists: read the catalog the tool advertises.
  const unknown = await refused(
    () => tool.execute({ title: 'profile', task: 'work', profile: 'missing-profile' }, toolApi(pod, parent.conversationId, 'profile-1'), {}),
    'unknown profile',
  );
  assert.equal(unknown.body.code, 'unknown_profile');
  assert.deepEqual(unknown.body.actions, [{ type: 'inspect', target: 'create_task' }]);
  assert.match(unknown.body.error, /Unknown model profile/);

  // A catalog read that fails is a worker fault whose own message names the volume. The model is shown a stable code, a
  // retry, and no path.
  fault = true;
  const broken = await refused(
    () => tool.execute({ title: 'catalog', task: 'work', blueprint: 'general' }, toolApi(pod, parent.conversationId, 'catalog-1'), {}),
    'catalog unavailable',
  );
  assert.equal(broken.body.code, 'blueprint_catalog_unavailable');
  assert.deepEqual(broken.body.actions, [{ type: 'retry' }]);
  assert.equal(broken.error.message.includes(hidden), false);
  assert.doesNotMatch(broken.error.message, /EACCES|permission denied/);
  fault = undefined;
});

// --- finish evidence: the pull-request requirement and the workspace check -------------------------------------------
//
// A finish refusal is a tool result, and the Git check's own sentence can name a worktree file, a handoff URL or a local
// operator path while the pull-request validator's sentence names the destination owner. Both used to travel verbatim into
// the model's result and the owner's Task detail. These cases hold the contract at the boundary: the stable code the ledger
// already recorded, a code-owned sentence, and a measured token instead of the URL, owner or path.

const HANDOFF_URL = 'https://github.com/lanquarden/manolo.git';
const WORKSPACE_SECRET = '/srv/manolo-private/worktrees/secret-checkout';
const REPOSITORY = { name: 'sample', remote: HANDOFF_URL, base: 'main', handoff: HANDOFF_URL };
const ACCEPTED_HEAD = 'a'.repeat(40);

// The fixture's read-only workspace, arranged per Task: `checkFinish` is whatever the case is proving, while the rest is the
// shape dispatch records and the finish path reads. The path and the remote are deliberately sensitive-looking: a refusal
// that repeats either is a failed assertion below, not a hidden detail.
const finishTaskGit = checkFinish => ({
  workspaceRoot: () => WORKSPACE_SECRET,
  prepare: async () => ({
    kind: 'worktree', path: WORKSPACE_SECRET, branch: 'task/0123456789abcdef0123456789abcdef',
    baseSha: 'b'.repeat(40), expectedHead: ACCEPTED_HEAD, handoff: HANDOFF_URL, remote: HANDOFF_URL,
  }),
  prepareScratch: async () => ({ kind: 'scratch', path: WORKSPACE_SECRET }),
  assertWorkspace: async () => ({ kind: 'worktree', path: WORKSPACE_SECRET }),
  checkFinish,
  cleanup: async () => ({ removed: false }),
});

const passingCheck = async () => ({ ok: true, commit: ACCEPTED_HEAD, base: 'b'.repeat(40) });
const finishRefusals = (seen, needle) => toolResultsFor(seen, 'finish').filter(result => result.isError && result.text.includes(needle));

test('a required pull request is refused as structural evidence without echoing the URL or the destination', { timeout: 60_000 }, async t => {
  const pod = await openHarnessPod(t, { taskGit: finishTaskGit(passingCheck) });
  // The URL carries the configured owner but another repository: the refusal must not copy either the caller's text or
  // the destination's owner/repository, so one string contains all three values it must not echo.
  const url = 'https://github.com/lanquarden/elsewhere/pull/12';
  const { id } = await startTask(pod, {
    title: 'wrong destination',
    input: toolDirective('finish', { summary: 'The work is done.', pullRequestUrl: url }),
    requiresPr: true, repository: REPOSITORY,
  });

  const refused = parseRefusal(await until(
    () => finishRefusals(pod.seen, 'pull_request_destination_mismatch')[0],
    'the wrong-destination refusal',
  ));
  assert.deepEqual(Object.keys(refused), KEYS);
  assert.equal(refused.code, 'pull_request_required');
  assert.equal(refused.rule, 'finish.pull_request');
  assert.deepEqual(refused.parameters, ['pullRequestUrl']);
  assert.deepEqual(refused.faults.map(fault => [fault.parameter, fault.code]), [['pullRequestUrl', 'pull_request_destination_mismatch']]);
  assert.deepEqual(refused.observed, { pullRequestUrlShape: 'string', pullRequestUrlLength: url.length });
  assert.deepEqual(refused.passes, ['summary']);
  assert.deepEqual(refused.actions, [{ type: 'retry', parameters: ['pullRequestUrl'] }]);
  assert.match(refused.error, /^This Task requires the URL of an existing pull request bound to its handed-off commit\./);
  assert.match(refused.error, /Call finish again with that pull request's URL\.$/);
  // The refusal asks for evidence of an existing, permitted pull request. It never tells the child to create one or reopen
  // one, and its one move is a retry of this call.
  assert.doesNotMatch(refused.error, /\b(create|reopen|re-open|open)\b/i);
  assert.deepEqual(refused.actions, [{ type: 'retry', parameters: ['pullRequestUrl'] }]);
  // The caller's URL, the configured destination owner inside it, and the configured repository are in no field.
  for (const secret of [url, 'lanquarden', 'elsewhere', 'manolo']) {
    assert.equal(JSON.stringify(refused).includes(secret), false, `the refusal echoes ${secret}`);
  }

  assert.equal((await terminal(pod.store, id)).status, 'failed', 'a refused finish is not an accepted one');
  assert.equal(pod.store.meta(id).finishAccepted, false);
  const execution = await pod.harness.snapshot(TaskExecutionProbe, id, context);
  assert.equal(execution.finishRejected?.code, 'pull_request_required', 'the stable code is what the execution records');
  assert.equal(pod.store.meta(id).failureCode, 'finish_rejected', 'the corrective accounting is unchanged');
});

test('an invalid or absent pull-request URL is measured and never quoted', { timeout: 60_000 }, async t => {
  const pod = await openHarnessPod(t, { taskGit: finishTaskGit(passingCheck) });
  const malformed = 'https://github.com/./../pull/1';
  const first = await startTask(pod, {
    title: 'malformed url', input: toolDirective('finish', { summary: 'Done.', pullRequestUrl: malformed }),
    requiresPr: true, repository: REPOSITORY,
  });
  const shape = parseRefusal(await until(
    () => finishRefusals(pod.seen, 'pull_request_url_shape')[0],
    'the malformed-URL refusal',
  ));
  assert.equal(shape.code, 'pull_request_required');
  assert.deepEqual(shape.observed, { pullRequestUrlShape: 'string', pullRequestUrlLength: malformed.length });
  assert.deepEqual(shape.actions, [{ type: 'retry', parameters: ['pullRequestUrl'] }]);
  assert.deepEqual(shape.faults.map(fault => [fault.parameter, fault.code]), [['pullRequestUrl', 'pull_request_url_shape']]);
  assert.equal(JSON.stringify(shape).includes(malformed), false);
  await terminal(pod.store, first.id);

  // The call the schema admits without an argument is the fault the retry can fix: the requirement names the missing URL,
  // publishes its absent shape, and offers the parameter the caller has to supply.
  const second = await startTask(pod, {
    title: 'absent url', input: toolDirective('finish', { summary: 'Done.' }), requiresPr: true, repository: REPOSITORY,
  });
  const absent = parseRefusal(await until(
    () => finishRefusals(pod.seen, 'pull_request_url_required')[0],
    'the absent-URL refusal',
  ));
  assert.deepEqual(absent.observed, { pullRequestUrlShape: 'missing' });
  assert.deepEqual(absent.actions, [{ type: 'retry', parameters: ['pullRequestUrl'] }]);
  assert.equal(absent.faults[0].error, 'A pull-request URL is required.');
  await terminal(pod.store, second.id);
});

test('a pull request with no Task commit is refused with no action an unavailable commit could satisfy', { timeout: 60_000 }, async t => {
  // A read-only workspace: the check passes and names no commit, and the recorded binding has no expected head either, so
  // the requirement has nothing to bind a URL to.
  const git = finishTaskGit(async () => ({ ok: true, base: null }));
  git.prepare = async () => ({ kind: 'worktree', path: WORKSPACE_SECRET, remote: HANDOFF_URL });
  const pod = await openHarnessPod(t, { taskGit: git });
  const { id } = await startTask(pod, {
    title: 'no commit', input: toolDirective('finish', { summary: 'Done.', pullRequestUrl: 'https://github.com/lanquarden/manolo/pull/3' }),
    requiresPr: true, repository: REPOSITORY,
  });
  const refused = parseRefusal(await until(() => finishRefusals(pod.seen, 'commit_missing')[0], 'the missing-commit refusal'));
  assert.equal(refused.code, 'pull_request_required');
  assert.equal(refused.rule, 'finish.pull_request');
  assert.deepEqual(refused.faults, [{ code: 'commit_missing', error: 'A pull request must name this Task’s handed-off commit; no commit is available.' }]);
  assert.deepEqual(refused.observed, {});
  assert.deepEqual(refused.actions, [], 'no parameter of this call can supply the missing commit');
  assert.equal(JSON.stringify(refused).includes(WORKSPACE_SECRET), false);
  assert.equal((await terminal(pod.store, id)).status, 'failed');
  assert.equal(pod.store.meta(id).finishAccepted, false);
});

test('a failed workspace evidence check keeps its code and never echoes the handoff remote or a path', { timeout: 60_000 }, async t => {
  const handoff = `Branch task/0123456789abcdef0123456789abcdef is not on the handoff remote. Push ${ACCEPTED_HEAD} to ${WORKSPACE_SECRET}/handoff.git, then call finish again.`;
  const pod = await openHarnessPod(t, {
    taskGit: finishTaskGit(async () => ({ ok: false, code: 'handoff_missing', message: handoff })),
  });
  const { id } = await startTask(pod, {
    title: 'missing handoff', input: toolDirective('finish', { summary: 'Done.' }), repository: REPOSITORY,
  });
  const refused = parseRefusal(await until(() => finishRefusals(pod.seen, 'finish.evidence')[0], 'the handoff refusal'));
  assert.deepEqual(Object.keys(refused), KEYS);
  assert.equal(refused.code, 'handoff_missing', 'the check code the ledger already recorded is preserved');
  assert.equal(refused.rule, 'finish.evidence');
  assert.deepEqual(refused.parameters, []);
  assert.deepEqual(refused.faults.map(fault => fault.code), ['handoff_missing']);
  assert.deepEqual(refused.observed, { evidence: 'handoff_missing' });
  assert.deepEqual(refused.passes, ['summary']);
  assert.deepEqual(refused.actions, [{ type: 'retry' }]);
  for (const secret of [WORKSPACE_SECRET, 'handoff.git', 'lanquarden', 'manolo']) {
    assert.equal(JSON.stringify(refused).includes(secret), false, `the refusal echoes ${secret}`);
  }
  assert.equal((await terminal(pod.store, id)).status, 'failed');
  const execution = await pod.harness.snapshot(TaskExecutionProbe, id, context);
  assert.equal(execution.finishRejected?.code, 'handoff_missing');
});

test('a check that throws is a stable workspace code with a fixed sentence, never the failing error text', { timeout: 60_000 }, async t => {
  const pod = await openHarnessPod(t, {
    taskGit: finishTaskGit(async () => {
      throw Object.assign(new Error(`git ls-remote failed: ${WORKSPACE_SECRET} is not a git repository`), { code: 'git_failed' });
    }),
  });
  const { id } = await startTask(pod, {
    title: 'check threw', input: toolDirective('finish', { summary: 'Done.' }), repository: REPOSITORY,
  });
  const refused = parseRefusal(await until(() => finishRefusals(pod.seen, 'finish.evidence')[0], 'the thrown-check refusal'));
  assert.equal(refused.code, 'git_failed');
  assert.deepEqual(refused.faults.map(fault => [fault.code, fault.error]), [['git_failed', refused.error]]);
  assert.equal(JSON.stringify(refused).includes(WORKSPACE_SECRET), false);
  assert.doesNotMatch(refused.error, /git ls-remote failed|not a git repository/);
  assert.match(refused.error, /Resolve the workspace problem, then call finish again\./);
  assert.equal((await terminal(pod.store, id)).status, 'failed');
});

test('a correct pull-request URL bound to the accepted commit still finishes, and the same refusal is byte-identical', { timeout: 60_000 }, async t => {
  const pod = await openHarnessPod(t, { taskGit: finishTaskGit(passingCheck) });
  const url = 'https://github.com/lanquarden/manolo/pull/7';
  const run = input => startTask(pod, { title: 'valid evidence', input, requiresPr: true, repository: REPOSITORY });
  // Two Tasks that make the same wrong call answer the same bytes: a retry is comparable, and the accepted validator is
  // what decides the difference between them and the valid case below.
  const wrong = toolDirective('finish', { summary: 'Done.', pullRequestUrl: 'https://github.com/someone/elsewhere/pull/1' });
  const first = await run(wrong);
  const firstRefusals = await until(() => {
    const found = toolResultsFor(pod.seen, 'finish').filter(result => result.isError);
    return found.length > 0 && found;
  }, 'the first refusals');
  await terminal(pod.store, first.id);
  const second = await run(wrong);
  await terminal(pod.store, second.id);
  // `toolResultsFor` keeps one row per distinct byte string, so a changed answer would arrive as an extra row while the
  // same answer leaves exactly the rows the first Task already produced.
  assert.deepEqual(toolResultsFor(pod.seen, 'finish').filter(result => result.isError).map(result => result.text),
    firstRefusals.map(result => result.text));

  const valid = await run(toolDirective('finish', { summary: 'Done.', pullRequestUrl: url }));
  assert.equal((await terminal(pod.store, valid.id)).status, 'done');
  const meta = pod.store.meta(valid.id);
  assert.equal(meta.finishAccepted, true);
  assert.deepEqual(meta.handoff.pullRequest, { url, commit: ACCEPTED_HEAD });
});
