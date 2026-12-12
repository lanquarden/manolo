import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createWorkerModels } from '../src/worker-runtime.mjs';
import { installTasks } from '../src/task-tools.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { sealBlueprintSnapshot } from '../src/work-blueprints.mjs';
import {
  MAX_REFUSAL_FACTS, MAX_REFUSAL_SOURCE, REFUSAL_DIAGNOSTIC, REFUSAL_PRODUCERS, refusal, refusalFacts, refusalResult,
  refusalRuleFor, refusalRuleSupported,
} from '../src/refusals.mjs';
import { REFUSED_PAYLOAD_DETAIL, toolTranscript } from '../src/tool-transcript.mjs';

// #91/#104: one retained refusal, read back where an owner opens it. A refused call's `src/refusals.mjs` contract is
// durable - Pi persists the tool error's text - and the Task detail's Execution pane is the authorized read that finds it
// again. This file proves the three claims that can silently go wrong:
//
//   * the projection is a whole contract or nothing: a legacy sentence, a hand-edited row, another build's JSON, an
//     untyped action or a sentence posing as a measured value is not a refusal this workspace may show, so the row keeps
//     the failed-call text it always had;
//   * a refused payload call still publishes nothing (a private body is exactly what a refusal is persisted beside), and a
//     row that does carry facts carries no copy of the result text or its `invalid_arguments` diagnostic;
//   * a real Pi harness over a real SQLite durable store writes one, the detail read projects it, and a restart of both the
//     store and the harness projects the same facts again - while another Task on the same pod shows none of them.

const durable = name => import(pathToFileURL(join(import.meta.dirname, `../node_modules/@earendil-works/pi-durable/dist/${name}`)));
const { BACKGROUND_CONTEXT: context } = await import(pathToFileURL(join(import.meta.dirname, '../node_modules/@earendil-works/chord/dist/context/index.js')));
const { Harness, createRegistry, defineDocFamily } = await durable('index.js');

// The pod's own Task documents, read and arranged from here as probes: a refused execution is made to yield before the tool
// runs, exactly as a real park would have left the record.
const TaskRunProbe = defineDocFamily({
  kind: 'manolo.task-run', scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true,
});
const TaskExecutionProbe = defineDocFamily({
  kind: 'manolo.task-execution', scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true,
});

const MARK = 'K7REFUSALREAD';

const until = async (check, label) => {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(5);
  }
  assert.fail(`Timed out: ${label}`);
};

// The contract this slice reads back, written by the same builder every tool uses.
const sample = () => refusal({
  code: 'invalid_arguments', rule: 'create_task.arguments', parameters: ['title', 'notBefore'],
  faults: [
    { parameter: 'title', code: 'not_text', error: 'title must be plain text.' },
    { parameter: 'notBefore', code: 'not_a_boolean', error: 'notBefore must be an ISO instant or a date.' },
  ],
  observed: { titleShape: 'object', notBeforeShape: 'string' },
  passes: ['task'], actions: [{ type: 'retry', parameters: ['title', 'notBefore'] }],
  error: 'title must be plain text. notBefore must be an ISO instant or a date.',
});

// How the harness persists a refusal: its own rendered diagnostics block as the message's text, and the same message alone
// in the structured diagnostics it stores beside it. A thrown refusal and one returned through `refusalResult` are the same
// bytes, because Pi renders a result's diagnostics into the model's text exactly as it renders a throw's.
const persisted = contract => `<harness>\n[error] ${JSON.stringify(contract)}\n</harness>`;

// The wait boundary's contract, as the tool writes it through `refusalResult`.
const waitSample = () => refusal({
  code: 'wait_round_shared', rule: 'wait_for_children.round', parameters: [],
  faults: [{ code: 'round_shared', error: 'wait_for_children must be the only tool call of this round for this Task.' }],
  observed: { roundCalls: 2 }, passes: [], actions: [{ type: 'retry' }],
  error: 'wait_for_children must be the only tool call of this round for this Task.',
});

const call = (name, arguments_) => ({
  kind: 'pi.assistant', id: 1,
  model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'call-1', name, arguments: arguments_ }] }],
});
// A refused call as Pi stores it from one contract, and a call that answered something else entirely.
const result = contract => answered(persisted(contract),
  [{ severity: 'error', code: 'invalid_arguments', message: JSON.stringify(contract) }]);
const answered = (text, diagnostics = [], resultName = 'create_task') => ({
  kind: 'pi.tool-result', id: 2,
  model: [{
    role: 'toolResult', toolCallId: 'call-1', toolName: resultName, isError: true, durationMs: 4,
    content: [{ type: 'text', text }],
  }],
  data: { diagnostics },
});

// --- the projection ------------------------------------------------------------------------------------------------

test('a retained contract is read back whole, and anything less is not a refusal', () => {
  const one = sample();
  assert.deepEqual(refusalFacts(JSON.stringify(one)), one, 'a bare contract yields the facts the tool wrote');
  assert.deepEqual(refusalFacts(one), one, 'an object that is already a contract is validated, not trusted');
  // The `<harness>` framing is Pi's message shape, unwrapped by the reader that knows it (`tool-transcript.mjs`), never here:
  // this module only ever answers a text that is the contract itself.
  assert.equal(refusalFacts(persisted(one)), undefined);

  // A contract is closed: a field this module does not know is dropped, and an untyped or unknown move means the whole
  // record is not one of ours.
  const extra = { ...JSON.parse(JSON.stringify(one)), refusedKey: `A ${MARK} payload` };
  assert.equal(Object.hasOwn(refusalFacts(JSON.stringify(extra)), 'refusedKey'), false);
  assert.equal(refusalFacts(JSON.stringify({ ...JSON.parse(JSON.stringify(one)), actions: [{ type: 'grant_admin' }] })), undefined);
  assert.equal(refusalFacts(JSON.stringify({ ...JSON.parse(JSON.stringify(one)), actions: [{ type: 'retry', value: MARK }] })), undefined);
  assert.equal(refusalFacts(JSON.stringify({ ...JSON.parse(JSON.stringify(one)), code: 'UPPER' })), undefined);

  // A measurement is one token: a sentence there is either prose or text the caller sent, and neither may be published as
  // a measured value. Nested objects are refused for the same reason.
  assert.equal(refusalFacts(JSON.stringify({ ...JSON.parse(JSON.stringify(one)), observed: { shape: `A ${MARK} sentence` } })), undefined);
  assert.equal(refusalFacts(JSON.stringify({ ...JSON.parse(JSON.stringify(one)), observed: { shape: { title: MARK } } })), undefined);
  assert.equal(refusalFacts(JSON.stringify({ ...JSON.parse(JSON.stringify(one)), observed: { note: ['ok', `A ${MARK} sentence`] } })), undefined);
  // A count above the contract's own item bound is refused rather than trimmed: a refusal may not report fewer faults than
  // it found.
  const many = Object.fromEntries(Array.from({ length: 13 }, (_, index) => [`k${index}`, 'v']));
  assert.equal(refusalFacts(JSON.stringify({ ...JSON.parse(JSON.stringify(one)), observed: many })), undefined);

  // A legacy sentence, a truncated or malformed record, an incomplete one, and a record too large to be this module's are
  // all simply not refusals. None of them throws, so a read never fails because one row is old.
  assert.equal(refusalFacts('Model profile “review-profile” is cooling down.'), undefined);
  assert.equal(refusalFacts(`<harness>\n[error] not json\n</harness>`), undefined);
  assert.equal(refusalFacts(JSON.stringify(sample()).slice(0, 40)), undefined);
  assert.equal(refusalFacts(JSON.stringify({ code: 'invalid_arguments', rule: 'create_task.arguments' })), undefined);
  assert.equal(refusalFacts('x'.repeat(MAX_REFUSAL_SOURCE + 1)), undefined);
  // A sentence beyond the contract's own field bound is clipped by the builder that wrote it, never by this reader: the
  // projection keeps the same field the writer would have put on the wire.
  const longError = refusalFacts(JSON.stringify({ ...JSON.parse(JSON.stringify(one)), error: `A ${'long '.repeat(2000)}` }));
  assert.ok(longError.error.length <= 1200 && longError.error.endsWith('…'));
  assert.equal(refusalFacts(null), undefined);
  assert.equal(refusalFacts(['code']), undefined);

  // Every string passes the worker's redactor before it leaves the process.
  const secret = 'sk-live-0123456789abcdef';
  const redact = text => text.replaceAll(secret, '[redacted]');
  const withheld = refusal({
    code: 'unknown_blueprint', rule: 'create_task.catalog', parameters: ['blueprint'],
    faults: [{ parameter: 'blueprint', code: 'not_in_catalog', error: `The catalog rejected ${secret}.` }],
    observed: { blueprint: 'review' }, passes: [], actions: [{ type: 'inspect', target: 'create_task' }],
    error: `The requested Blueprint is not in this worker’s catalog (${secret}).`,
  });
  const facts = refusalFacts(JSON.stringify(withheld), redact);
  assert.equal(JSON.stringify(facts).includes(secret), false);
  assert.match(facts.error, /\[redacted\]/);

  // A redactor that throws leaves no facts at all rather than unredacted ones.
  assert.equal(refusalFacts(JSON.stringify(one), () => { throw new Error('redactor failed'); }), undefined);
});

test('a returned refusal is one typed diagnostic, and Pi renders it into the model text exactly once', () => {
  const one = waitSample();
  const result = refusalResult(one);
  assert.deepEqual(Object.keys(result), ['output', 'isError', 'diagnostics'], 'the producer names only the two channels');
  assert.deepEqual(result.output, [], 'there is no second copy of the contract for the model to read');
  assert.equal(result.isError, true, 'a refusal is a failed call');
  assert.deepEqual(result.diagnostics, [{ severity: 'error', code: REFUSAL_DIAGNOSTIC, message: JSON.stringify(one) }]);
  assert.deepEqual(refusalFacts(result.diagnostics[0].message), one, 'the diagnostic carries the whole contract');

  // The render Pi builds from a result's diagnostics, reproduced from its own template: the one contract, once.
  const rendered = persisted(one);
  assert.equal(rendered, `<harness>\n[error] ${JSON.stringify(one)}\n</harness>`);
  assert.equal(rendered.split(JSON.stringify(one)).length - 1, 1, 'the contract appears exactly once, not as output beside it');

  // The helper is a producer, not a permissive parser: a spec the contract would reject never becomes a result.
  assert.throws(() => refusalResult({ ...one, rule: 'Wait Rule' }), TypeError);
  assert.throws(() => refusalResult({ ...one, observed: { note: `A ${MARK} sentence` } }), TypeError);
  assert.throws(() => refusalResult({ ...one, actions: [{ type: 'grant_admin' }] }), TypeError);
});

test('a returned wait or post-yield refusal binds to its own producer, tool and rule', () => {
  const one = waitSample();
  const result = refusalResult(one);
  const returned = (name, contract = one, code = REFUSAL_DIAGNOSTIC) => toolTranscript(
    [call(name, {}), answered(persisted(contract), [{ severity: 'error', code, message: JSON.stringify(contract) }], name)],
    text => text, { refusals: true },
  )[0];

  // The producer's own result: the whole contract is published, and neither the model's text nor the diagnostic repeats it.
  const row = returned('wait_for_children');
  assert.equal(row.status, 'error');
  assert.deepEqual(row.refusal, one);
  assert.equal(row.output, undefined);
  assert.equal(row.diagnostics, undefined);
  assert.equal(JSON.stringify(row).split(JSON.stringify(one)).length - 1, 1, 'the owner reads one contract, not a copy beside it');

  // Another tool cannot borrow the wait producer's code or contract, and a wait cannot borrow another tool's rule.
  assert.equal(returned('read').refusal, undefined, 'a read call cannot retain a wait rule');
  assert.equal(returned('report_progress').refusal, undefined, 'a progress call cannot retain a wait rule');
  const foreignRule = refusal({ ...JSON.parse(JSON.stringify(one)), rule: 'finish.yield', code: 'execution_yielded' });
  assert.equal(returned('wait_for_children', foreignRule).refusal, undefined, 'a wait cannot retain a finish rule');
  const wrongCode = returned('wait_for_children', one, 'tool_error');
  assert.equal(wrongCode.refusal, undefined, 'the producer code is exact, not a hint');
  assert.equal(wrongCode.output, persisted(one), 'an unbound record keeps the text it had');

  // The two post-yield denials are bound, and post_inbox's yield stays out of the retained table with its private body.
  const progress = refusal({
    code: 'execution_yielded', rule: 'report_progress.yield', parameters: [],
    faults: [{ code: 'already_yielded', error: 'This execution already yielded; no progress was recorded.' }],
    observed: {}, passes: ['note'], actions: [], error: 'This execution already yielded; no progress was recorded.',
  });
  assert.equal(returned('report_progress', progress).refusal?.rule, 'report_progress.yield');
  assert.equal(refusalRuleFor('finish', REFUSAL_DIAGNOSTIC, 'finish.yield'), true);
  assert.equal(refusalRuleFor('finish', REFUSAL_DIAGNOSTIC, 'report_progress.yield'), false);
  assert.equal(refusalRuleFor('report_progress', REFUSAL_DIAGNOSTIC, 'finish.yield'), false);
  assert.equal(refusalRuleFor('wait_for_children', REFUSAL_DIAGNOSTIC, 'wait_for_children.children'), true);
  assert.equal(refusalRuleFor('wait_for_children', REFUSAL_DIAGNOSTIC, 'wait_for_children.admission'), true);
  assert.equal(refusalRuleSupported('post_inbox', 'post_inbox.yield'), false);
  assert.equal(refusalRuleFor('post_inbox', REFUSAL_DIAGNOSTIC, 'post_inbox.yield'), false);
});

test('a contract larger than the projection bound is not published in pieces', () => {
  const one = JSON.parse(JSON.stringify(sample()));
  const wide = refusal({
    code: one.code, rule: one.rule, parameters: Array.from({ length: 12 }, (_, index) => `p${index}`),
    faults: Array.from({ length: 12 }, (_, index) => ({ code: 'not_text', parameter: `p${index}`, error: 'x'.repeat(300) })),
    observed: Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`k${index}`, 'v'.repeat(240)])),
    passes: Array.from({ length: 12 }, (_, index) => `q${index}`),
    actions: Array.from({ length: 12 }, (_, index) => ({ type: 'retry', parameters: [`p${index}`] })),
    error: 'title must be plain text.',
  });
  assert.ok(JSON.stringify(wide).length > MAX_REFUSAL_FACTS && JSON.stringify(wide).length < MAX_REFUSAL_SOURCE);
  assert.equal(refusalFacts(JSON.stringify(wide)), undefined);
});

// --- the transcript projection -------------------------------------------------------------------------------------

test('the retained Task detail shows the facts instead of the text and the diagnostic that carried them', () => {
  const one = sample();
  const [row] = toolTranscript([call('create_task', { title: { a: 1 } }), result(one)], text => text, { refusals: true });
  assert.equal(row.status, 'error', 'a refusal is a failure, never a receipt');
  assert.deepEqual(row.refusal, one);
  assert.equal(row.output, undefined, 'the model’s JSON is not repeated in the owner’s row');
  assert.equal(row.diagnostics, undefined, 'the invalid_arguments diagnostic repeats the same bytes, so it is not shown');
  assert.equal(row.durationMs, 4, 'the call keeps its own timing');

  // Only the read that asks for them projects them: the live tool row and the Chat transcript keep the shape they had.
  const [live] = toolTranscript([call('create_task', {}), result(one)], text => text);
  assert.equal(live.refusal, undefined);
  assert.match(live.output, /^<harness>/);

  // A row that is not exactly one of our contracts keeps its own text and diagnostics - the honest fallback, not a
  // half-read refusal.
  const legacy = 'Model profile “review-profile” is cooling down.';
  const [plain] = toolTranscript([call('create_task', {}),
    answered(persisted(legacy), [{ severity: 'error', code: 'tool_error', message: legacy }])], text => text, { refusals: true });
  assert.equal(plain.refusal, undefined);
  assert.equal(plain.output, persisted(legacy));
  assert.deepEqual(plain.diagnostics, [{ severity: 'error', code: 'tool_error', message: legacy }]);
});

test('a contract binds to the call it belongs to: another tool, another code or another rule is not a refusal', () => {
  const one = sample();
  const withRule = rule => refusal({ ...JSON.parse(JSON.stringify(one)), rule });
  // The found defect: a tool records its own diagnostic whose message is a perfectly valid contract. The tool identity is
  // what decides first, so the row keeps the generic error it recorded and publishes no facts about a rule it never ran.
  const [readRow] = toolTranscript([call('read', { path: 'notes.json' }),
    answered('file notes.json is not readable.', [{ severity: 'error', code: 'file_unreadable', message: JSON.stringify(one) }], 'read')],
  text => text, { refusals: true });
  assert.equal(readRow.refusal, undefined, 'a read call cannot retain a create_task rule');
  assert.equal(readRow.output, 'file notes.json is not readable.', 'the generic error is preserved');
  assert.deepEqual(readRow.diagnostics.map(note => note.code), ['file_unreadable'], 'the tool’s own diagnostic is preserved as one');
  // The same from a call no tool was offered for: the harness answers it itself, and that answer is not this workspace's rule.
  const [unknownRow] = toolTranscript([call('no_such_tool', one),
    answered('unknown tool', [{ severity: 'error', code: 'invalid_arguments', message: JSON.stringify(one) }], 'no_such_tool')],
  text => text, { refusals: true });
  assert.equal(unknownRow.refusal, undefined);
  assert.equal(unknownRow.output, 'unknown tool');

  // A call the round never offered is answered by the harness itself (`tool_unavailable`), so even a result that names
  // `create_task` is not that tool's decision.
  const [unoffered] = toolTranscript([call('create_task', {}),
    answered('Tool create_task is not available', [{ severity: 'error', code: 'tool_unavailable', message: JSON.stringify(one) }])],
  text => text, { refusals: true });
  assert.equal(unoffered.refusal, undefined);

  // A name the two records disagree about is not evidence of either: Pi writes the result's name from the call, so a
  // mismatch means this result is not the answer to this call.
  const [mismatched] = toolTranscript([call('create_task', {}),
    answered(persisted(one), [{ severity: 'error', code: 'invalid_arguments', message: JSON.stringify(one) }], 'read')],
  text => text, { refusals: true });
  assert.equal(mismatched.refusal, undefined);
  assert.match(mismatched.output, /^<harness>/);

  // The harness code the raising path uses is part of the binding: `profile_availability` is raised inside `execute`
  // (`tool_error`), so the same rule recorded as a pre-validation `invalid_arguments` is not this call's refusal.
  const [wrongCode] = toolTranscript([call('create_task', {}),
    answered('not reached', [{ severity: 'error', code: 'invalid_arguments', message: JSON.stringify(withRule('create_task.profile_availability')) }])],
  text => text, { refusals: true });
  assert.equal(wrongCode.refusal, undefined);
  const [rightCode] = toolTranscript([call('create_task', {}),
    answered('not reached', [{ severity: 'error', code: 'tool_error', message: JSON.stringify(withRule('create_task.profile_availability')) }])],
  text => text, { refusals: true });
  assert.equal(rightCode.refusal?.rule, 'create_task.profile_availability');

  // A rule no producer writes is not accepted by prefix either: the table is exact, and a prototype key is not a tool.
  const [invented] = toolTranscript([call('create_task', {}),
    answered('not reached', [{ severity: 'error', code: 'tool_error', message: JSON.stringify(withRule('create_task.secret')) }])],
  text => text, { refusals: true });
  assert.equal(invented.refusal, undefined);
  assert.equal(refusalRuleFor('constructor', 'tool_error', 'create_task.arguments'), false);
  assert.equal(refusalRuleSupported('create_task', 'constructor'), false);
  assert.equal(refusalRuleSupported('read', 'create_task.arguments'), false);
});

test('every rule this worker raises is bound in the producer table, and the table holds no rule it does not raise', () => {
  const source = readFileSync(new URL('../src/task-tools.mjs', import.meta.url), 'utf8');
  const rules = new Set([...source.matchAll(/rule: '([a-z][a-z0-9_.]*)'/g)].map(match => match[1]));
  const declared = new Set(Object.values(REFUSAL_PRODUCERS).flatMap(byCode => Object.values(byCode).flat()));
  // post_inbox payloads are private, so its rules stay out of the evidence table even though they are real contracts.
  assert.deepEqual([...rules].filter(rule => !declared.has(rule) && !rule.startsWith('post_inbox.')), []);
  for (const rule of declared) assert.ok(rules.has(rule), `${rule} is bound but no tool in this checkout raises it`);
});

test('a contract a tool merely printed is not a decision this worker made', () => {
  const one = sample();
  // The same bytes, in the place a command's stderr or a file's contents reach: the result's own output, with no diagnostic
  // behind it. Nothing here decided anything, so nothing here is a refusal.
  const [printed] = toolTranscript([call('create_task', {}), answered(JSON.stringify(one))], text => text, { refusals: true });
  assert.equal(printed.refusal, undefined);
  assert.equal(printed.output, JSON.stringify(one));
  // A diagnostic that is not this worker's error - an informational one - is not one either.
  const [informational] = toolTranscript([call('create_task', {}),
    answered(JSON.stringify(one), [{ severity: 'info', code: 'note', message: JSON.stringify(one) }])], text => text, { refusals: true });
  assert.equal(informational.refusal, undefined);
});

test('a refused payload call publishes no contract, because its body is exactly what the refusal was written beside', () => {
  const one = sample();
  const post = call('post_inbox', { kind: 'report', title: 'Review', body: `A ${MARK} body.` });
  const contract = { ...JSON.parse(JSON.stringify(one)), error: `The ${MARK} body was refused.` };
  const refused = {
    kind: 'pi.tool-result', id: 2,
    model: [{
      role: 'toolResult', toolCallId: 'call-1', toolName: 'post_inbox', isError: true,
      content: [{ type: 'text', text: persisted(contract) }],
    }],
    data: { diagnostics: [{ severity: 'error', code: 'invalid_arguments', message: JSON.stringify(contract) }] },
  };
  const [row] = toolTranscript([post, refused], text => text, { refusals: true });
  assert.equal(row.output, REFUSED_PAYLOAD_DETAIL);
  assert.equal(row.refusal, undefined);
  assert.equal(JSON.stringify(row).includes(MARK), false);
});

// --- a real harness, a real SQLite store, and a restart --------------------------------------------------------------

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

const toolDirective = (name, args) => `fixture-tool:${JSON.stringify({ name, args })}`;

// One pod on its own files: the ledger and Pi's durable store live on disk, so `close()` then `open()` is the restart a
// process restart performs - not a harness that merely forgot.
async function openPod(dir, { taskGit } = {}) {
  const runtime = await fixtureRuntime();
  const registry = createRegistry();
  const ledger = openTaskStore(new DatabaseSync(join(dir, 'tasks.sqlite')));
  const storage = await openNodeSqliteStorage(join(dir, 'pi.sqlite'));
  const tasks = installTasks(registry, {
    store: ledger, cfg: runtime.cfg, model: runtime.model, models: runtime.models, profiles: new Map(),
    redact: text => text, now: () => Date.now(),
    scopeOfTurn: () => ({ owner: 'owner', scope: 'scope' }), scopeOfOwner: owner => ({ owner, scope: 'scope' }),
    ...(taskGit !== undefined && { taskGit }),
  });
  const harness = await Harness.open(storage, {
    models: runtime.models, registry,
    settings: () => ({ extensions: [], followUpMode: 'one-at-a-time', afterFailedRun: 'continue' }),
  }, context);
  tasks.attach(harness);
  harness.resume();
  return {
    ledger, tasks, harness, seen: runtime.seen,
    close: async () => { await harness.close(context); ledger.db.close(); },
  };
}

const orchestrator = (id, tools = ['create_task', 'finish']) => sealBlueprintSnapshot({
  id, role: 'task', description: 'probe', instructions: 'Probe.', files: [], tools, orchestrator: true,
});

const workerSnapshot = (id, tools, repository) => sealBlueprintSnapshot({
  id, role: 'task', description: 'probe', instructions: 'Probe.', files: [], tools,
  ...(repository !== undefined && { repository }),
});

async function startTask(pod, { title, input, snapshot, requiresPr = false }) {
  const assignment = pod.ledger.create({
    owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title, input,
    blueprint: { id: snapshot.id, revision: snapshot.revision }, blueprintSnapshot: snapshot, finishRequired: true, requiresPr,
  });
  const claimed = pod.ledger.claim(Date.now());
  assert.equal(claimed.id, assignment.id);
  assert.equal((await pod.tasks.dispatch(claimed)).outcome, 'admitted');
  return assignment.id;
}

const terminal = (ledger, id) => until(() => {
  const task = ledger.get('scope', id);
  return ['done', 'failed', 'cancelled'].includes(task?.status) && task;
}, `terminal Task ${id}`);

// Every distinct result the fixture model was handed, keyed by its own bytes: a captured stream repeats the whole
// conversation on each later request, and this is the one render the model actually read.
const resultsFor = (seen, name) => {
  const unique = new Map();
  for (const messages of seen) {
    for (const message of messages) {
      if (message?.role !== 'toolResult' || message.toolName !== name) continue;
      const text = (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n');
      if (!unique.has(text)) unique.set(text, message);
    }
  }
  return [...unique.values()];
};

// The one contract in a rendered refusal, read from Pi's own block rather than from a structured field: this is what the
// model saw, and the whole point is that it is there once.
const renderedContract = message => {
  const texts = (message.content ?? []).filter(block => block.type === 'text');
  assert.equal(texts.length, 1, 'one rendered block, with no separate output text beside it');
  const line = texts[0].text.split('\n').find(row => row.startsWith('[error] '));
  assert.ok(line, 'the model was handed the refusal');
  const contract = JSON.parse(line.slice('[error] '.length));
  assert.equal(texts[0].text, `<harness>\n[error] ${JSON.stringify(contract)}\n</harness>`);
  return contract;
};

test('a real refusal survives the Task detail read and a restart, and another Task on the pod shows none of it', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-refusal-detail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const snapshot = orchestrator('general');
  let pod = await openPod(dir);
  t.after(async () => { await pod.close().catch(() => {}); });

  // One malformed create, into a real harness: the tool refuses it, and Pi persists the contract as the result's own
  // diagnostic (the message text it renders ends with the same bytes).
  const refusedId = await startTask(pod, {
    title: 'refused create',
    input: toolDirective('create_task', { title: { marker: MARK }, task: `A private ${MARK} brief.`, notBefore: { at: MARK } }),
    snapshot,
  });
  assert.equal((await terminal(pod.ledger, refusedId)).status, 'done', 'a refused call does not fail the Task');

  // A refusal raised inside the tool's own execution is recorded by the harness as `tool_error`, and that is the other
  // row of the binding: the same tool, a rule only `execute` raises. A catalog the pod does not hold is refused there.
  const emptyId = await startTask(pod, {
    title: 'unknown catalog blueprint',
    input: toolDirective('create_task', { title: 'Child', task: 'Do the work.', blueprint: 'no-such-blueprint' }),
    snapshot,
  });
  assert.equal((await terminal(pod.ledger, emptyId)).status, 'done', 'a refused call does not fail the Task');

  // A second Task on the same pod never made a refused call: its own detail must not carry one.
  const quietId = await startTask(pod, { title: 'quiet task', input: 'fixture:finish', snapshot });
  await terminal(pod.ledger, quietId);

  const read = async id => pod.tasks.detailedTranscript(id);
  const rows = detail => detail.entries.flatMap(entry => entry.tools ?? []);
  const refused = rows(await read(refusedId)).find(tool => tool.name === 'create_task');
  assert.ok(refused, 'the refused call is still shown');
  assert.equal(refused.status, 'error');
  assert.deepEqual(Object.keys(refused.refusal), ['code', 'rule', 'parameters', 'faults', 'observed', 'passes', 'actions', 'error']);
  assert.equal(refused.refusal.code, 'invalid_arguments');
  assert.equal(refused.refusal.rule, 'create_task.arguments');
  assert.deepEqual(refused.refusal.actions, [{ type: 'retry', parameters: refused.refusal.parameters }]);
  assert.ok(refused.refusal.observed.titleShape, 'the measured shape of the refused argument travels');
  assert.equal(refused.output, undefined, 'the model’s JSON is not repeated in the owner’s row');
  assert.equal(refused.diagnostics, undefined);
  assert.equal(JSON.stringify(refused.refusal).includes(MARK), false, 'the private brief is in none of the refusal’s facts');
  assert.equal(refused.output, undefined, 'the model’s JSON is not repeated in the owner’s row');
  assert.equal(refused.diagnostics, undefined);
  // The `tool_error` path, from the same real harness: a rule bound to the code that raised it, and no echo of the call.
  const empty = rows(await read(emptyId)).find(tool => tool.name === 'create_task');
  assert.equal(empty.status, 'error');
  assert.equal(empty.refusal?.code, 'unknown_blueprint');
  assert.equal(empty.refusal?.rule, 'create_task.catalog');
  assert.equal(empty.output, undefined);

  // The other Task on the same pod finished through its own `finish` call: no row of it carries a refusal.
  assert.deepEqual(rows(await read(quietId)).map(tool => tool.name), ['finish'], 'another Task on the same pod shows no refusal');
  assert.equal(rows(await read(quietId)).some(tool => tool.refusal !== undefined), false);

  // The restart: the same two files, a new harness and a new task module attached to them.
  const before = JSON.stringify(refused);
  await pod.close();
  pod = await openPod(dir);
  const after = rows(await read(refusedId)).find(tool => tool.name === 'create_task');
  const afterEmpty = rows(await read(emptyId)).find(tool => tool.name === 'create_task');
  assert.equal(JSON.stringify(after), before, 'the facts are the same rows after the restart, byte for byte');
  assert.equal(afterEmpty.refusal?.rule, 'create_task.catalog', 'the tool_error refusal survives the restart too');
  assert.equal(rows(await read(quietId)).some(tool => tool.refusal !== undefined), false);
});

test('a returned wait and post-yield refusal is retained once, read by the Task detail, and survives a restart', { timeout: 90_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-returned-refusal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  let pod = await openPod(dir);
  t.after(async () => { await pod.close().catch(() => {}); });
  const readRows = async id => (await pod.tasks.detailedTranscript(id)).entries.flatMap(entry => entry.tools ?? []);

  // A return, not a throw: an Orchestrator with the wait tool and no child work. The ledger's own fence answers, the run
  // keeps its turn, and the fixture then finishes the Task normally.
  const waitId = await startTask(pod, {
    title: 'refused wait', input: toolDirective('wait_for_children', {}),
    snapshot: orchestrator('wait-orchestrator', ['wait_for_children', 'finish']),
  });
  assert.equal((await terminal(pod.ledger, waitId)).status, 'done', 'a refused wait does not fail the Task');
  const waitSeen = resultsFor(pod.seen, 'wait_for_children');
  assert.equal(waitSeen.length, 1, 'the wait refusal is rendered once');
  assert.equal(waitSeen[0].isError, true);
  const waitContract = renderedContract(waitSeen[0]);
  assert.deepEqual([waitContract.code, waitContract.rule, waitContract.actions],
    ['wait_nothing_to_wait_for', 'wait_for_children.children', [{ type: 'do_in_this_task' }]]);

  // Two returns after a yield: hold the generation at a gate, commit the marker the Inbox park writes, then release it.
  // The fixture asks for a progress note and then a finish, and both are refused without writing anything.
  const gate = join(dir, 'gate');
  const yieldId = await startTask(pod, {
    title: 'post-yield denials',
    input: `fixture:gate:${gate}\n${toolDirective('report_progress', { note: 'a note that is never recorded' })}`,
    snapshot: workerSnapshot('yield-worker', ['report_progress', 'finish']),
  });
  const execution = await until(() => pod.harness.snapshot(TaskExecutionProbe, yieldId, context), 'the admitted execution');
  await pod.harness.commit(async tx => {
    const run = await tx.doc(TaskRunProbe, execution.conversationId, null);
    run.yielded = yieldId;
  }, context);
  writeFileSync(gate, '');
  await until(async () => {
    const names = (await readRows(yieldId)).filter(tool => tool.refusal).map(tool => tool.name);
    return names.includes('report_progress') && names.includes('finish');
  }, 'the two post-yield refusals');
  pod.ledger.cancel('scope', yieldId, Date.now());
  await terminal(pod.ledger, yieldId);

  const progressSeen = resultsFor(pod.seen, 'report_progress');
  // The wait Task's own finish succeeded; only the denied finish is the row under test.
  const finishSeen = resultsFor(pod.seen, 'finish').filter(message => message.isError);
  assert.equal(progressSeen.length, 1, 'the progress denial is rendered once');
  assert.equal(finishSeen.length, 1, 'the finish denial is rendered once');
  const progressContract = renderedContract(progressSeen[0]);
  const finishContract = renderedContract(finishSeen[0]);
  assert.deepEqual([progressContract.code, progressContract.rule, progressContract.actions],
    ['execution_yielded', 'report_progress.yield', []]);
  assert.deepEqual([finishContract.code, finishContract.rule, finishContract.actions],
    ['execution_yielded', 'finish.yield', []]);

  // The authorized read: the same facts, and no copy of the model's text or the diagnostic that carried it.
  const waitRow = (await readRows(waitId)).find(tool => tool.name === 'wait_for_children');
  assert.deepEqual(waitRow.refusal, waitContract);
  assert.equal(waitRow.output, undefined);
  assert.equal(waitRow.diagnostics, undefined);
  const yieldRows = await readRows(yieldId);
  const progressRow = yieldRows.find(tool => tool.name === 'report_progress');
  const finishRow = yieldRows.find(tool => tool.name === 'finish');
  assert.deepEqual(progressRow.refusal, progressContract);
  assert.deepEqual(finishRow.refusal, finishContract);
  assert.equal(progressRow.output, undefined);
  assert.equal(finishRow.output, undefined);
  assert.equal(progressRow.diagnostics, undefined);
  assert.equal(finishRow.diagnostics, undefined);

  // Another Task on the same pod made the same kind of call successfully: it has no refusal row.
  const quietId = await startTask(pod, {
    title: 'a successful note', input: toolDirective('report_progress', { note: 'recorded' }),
    snapshot: workerSnapshot('quiet-worker', ['report_progress', 'finish']),
  });
  await terminal(pod.ledger, quietId);
  const quiet = await readRows(quietId);
  assert.equal(quiet.some(tool => tool.refusal !== undefined), false, 'a successful producer call publishes no facts');

  // The restart: the same two files, a new harness and a new task module attached to them.
  const before = { wait: JSON.stringify(waitRow), progress: JSON.stringify(progressRow), finish: JSON.stringify(finishRow) };
  await pod.close();
  pod = await openPod(dir);
  const afterWait = (await readRows(waitId)).find(tool => tool.name === 'wait_for_children');
  const afterYieldRows = await readRows(yieldId);
  const afterProgress = afterYieldRows.find(tool => tool.name === 'report_progress');
  const afterFinish = afterYieldRows.find(tool => tool.name === 'finish');
  assert.equal(JSON.stringify(afterWait), before.wait, 'the wait refusal survives the restart byte for byte');
  assert.equal(JSON.stringify(afterProgress), before.progress, 'the progress refusal survives the restart byte for byte');
  assert.equal(JSON.stringify(afterFinish), before.finish, 'the finish refusal survives the restart byte for byte');
  assert.equal((await readRows(quietId)).some(tool => tool.refusal !== undefined), false);
});

test('a returned finish evidence refusal is retained once in its own Task detail and survives a restart', { timeout: 90_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-finish-refusal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const repository = {
    name: 'sample', remote: 'https://github.com/lanquarden/manolo.git', base: 'main',
    handoff: 'https://github.com/lanquarden/manolo.git',
  };
  const head = 'a'.repeat(40);
  const workspacePath = '/srv/manolo-private/worktrees/secret-checkout';
  const state = { failure: undefined };
  const taskGit = {
    workspaceRoot: () => workspacePath,
    prepare: async () => ({
      kind: 'worktree', path: workspacePath, branch: 'task/0123456789abcdef0123456789abcdef',
      baseSha: 'b'.repeat(40), expectedHead: head, handoff: repository.handoff, remote: repository.remote,
    }),
    prepareScratch: async () => ({ kind: 'scratch', path: workspacePath }),
    assertWorkspace: async () => ({ kind: 'worktree', path: workspacePath }),
    checkFinish: async () => (state.failure === undefined
      ? { ok: true, commit: head, base: 'b'.repeat(40) }
      : { ok: false, code: state.failure.code, message: state.failure.message }),
    cleanup: async () => ({ removed: false }),
  };
  let pod = await openPod(dir, { taskGit });
  t.after(async () => { await pod.close().catch(() => {}); });
  const readRows = async id => (await pod.tasks.detailedTranscript(id)).entries.flatMap(entry => entry.tools ?? []);
  const finishSnapshot = id => workerSnapshot(id, ['finish'], repository);

  // A structural pull-request denial, returned through `refusalResult`: one typed diagnostic, retained by the same Task.
  const prId = await startTask(pod, {
    title: 'refused pull request',
    input: toolDirective('finish', { summary: 'Done.', pullRequestUrl: 'https://github.com/lanquarden/elsewhere/pull/5' }),
    snapshot: finishSnapshot('finish-pr'), requiresPr: true,
  });
  assert.equal((await terminal(pod.ledger, prId)).status, 'failed');
  const prRow = (await readRows(prId)).find(tool => tool.name === 'finish'
    && tool.refusal?.faults?.some(fault => fault.code === 'pull_request_destination_mismatch'));
  assert.ok(prRow, 'the retained pull-request refusal is in its own Task detail');
  assert.equal(prRow.status, 'error');
  assert.equal(prRow.output, undefined, 'the model’s rendered block is not repeated in the owner’s row');
  assert.equal(prRow.diagnostics, undefined);
  assert.deepEqual([prRow.refusal.code, prRow.refusal.rule], ['pull_request_required', 'finish.pull_request']);
  // The refusal names evidence of an existing pull request and one move. It never asks the child to create or re-open one.
  assert.doesNotMatch(prRow.refusal.error, /\b(create|reopen|re-open|open)\b/i);
  assert.deepEqual(prRow.refusal.actions, [{ type: 'retry', parameters: ['pullRequestUrl'] }]);
  assert.equal(JSON.stringify(prRow.refusal).includes('lanquarden'), false);
  assert.equal(JSON.stringify(prRow.refusal).includes('elsewhere'), false);
  const prSeen = resultsFor(pod.seen, 'finish').filter(message => message.isError
    && (message.content ?? []).some(block => block.text?.includes('pull_request_destination_mismatch')));
  assert.equal(prSeen.length, 1, 'the refusal renders once');
  const prContract = renderedContract(prSeen[0]);
  assert.deepEqual(prRow.refusal, prContract, 'the owner reads exactly the contract the model read');
  assert.equal(pod.ledger.meta(prId).failureCode, 'finish_rejected', 'the refusal is still recorded as a rejected finish');
  assert.equal((await pod.harness.snapshot(TaskExecutionProbe, prId, context)).finishRejected?.code, 'pull_request_required');

  // A failed workspace check whose own sentence carries a private path: the retained refusal keeps the code and masks it.
  state.failure = { code: 'handoff_missing', message: `Push ${head} to ${workspacePath}/handoff.git, then call finish again.` };
  const evidenceId = await startTask(pod, {
    title: 'refused workspace evidence', input: toolDirective('finish', { summary: 'Done.' }),
    snapshot: finishSnapshot('finish-evidence'),
  });
  assert.equal((await terminal(pod.ledger, evidenceId)).status, 'failed');
  const evidenceRow = (await readRows(evidenceId)).find(tool => tool.refusal?.rule === 'finish.evidence');
  assert.ok(evidenceRow, 'the retained evidence refusal is in its own Task detail');
  assert.deepEqual([evidenceRow.refusal.code, evidenceRow.refusal.faults.map(fault => fault.code)],
    ['handoff_missing', ['handoff_missing']]);
  assert.deepEqual(evidenceRow.refusal.observed, { evidence: 'handoff_missing' });
  assert.equal(JSON.stringify(evidenceRow.refusal).includes(workspacePath), false);
  assert.equal(evidenceRow.output, undefined);
  assert.equal(evidenceRow.diagnostics, undefined);
  const evidenceSeen = resultsFor(pod.seen, 'finish').filter(message => message.isError
    && (message.content ?? []).some(block => block.text?.includes('finish.evidence')));
  assert.equal(evidenceSeen.length, 1, 'the evidence refusal renders once');
  assert.deepEqual(evidenceRow.refusal, renderedContract(evidenceSeen[0]));

  // An arbitrary regex-valid code a check invents is masked: it is not evidence that this boundary decided anything.
  state.failure = { code: 'secret_but_valid_code', message: `${workspacePath} is not a git repository` };
  const maskedId = await startTask(pod, {
    title: 'masked workspace code', input: toolDirective('finish', { summary: 'Done.' }),
    snapshot: finishSnapshot('finish-masked'),
  });
  assert.equal((await terminal(pod.ledger, maskedId)).status, 'failed');
  const maskedRow = (await readRows(maskedId)).find(tool => tool.refusal?.rule === 'finish.evidence');
  assert.ok(maskedRow, 'the masked refusal is retained');
  assert.equal(maskedRow.refusal.code, 'workspace_check_failed');
  assert.deepEqual(maskedRow.refusal.faults.map(fault => fault.code), ['workspace_check_failed']);
  assert.deepEqual(maskedRow.refusal.observed, { evidence: 'workspace_check_failed' });
  assert.equal(JSON.stringify(maskedRow.refusal).includes('secret_but_valid_code'), false, 'an unknown code is not echoed');
  assert.equal(JSON.stringify(maskedRow.refusal).includes(workspacePath), false);
  assert.equal((await pod.harness.snapshot(TaskExecutionProbe, maskedId, context)).finishRejected?.code, 'workspace_check_failed');

  // A successful finish on the same pod: its own detail carries no refusal row, so the facts stay scoped to the Task.
  state.failure = undefined;
  const quietId = await startTask(pod, {
    title: 'successful finish',
    input: toolDirective('finish', { summary: 'Done.', pullRequestUrl: 'https://github.com/lanquarden/manolo/pull/9' }),
    snapshot: finishSnapshot('finish-quiet'), requiresPr: true,
  });
  assert.equal((await terminal(pod.ledger, quietId)).status, 'done');
  assert.equal((await readRows(quietId)).some(tool => tool.refusal !== undefined), false);
  assert.equal((await readRows(prId)).some(tool => tool.refusal?.rule === 'finish.evidence'), false);
  assert.equal((await readRows(evidenceId)).some(tool => tool.refusal?.code === 'pull_request_required'), false);

  // The restart: the same files, a new harness and a new task module, and the same retained bytes.
  const before = { pr: JSON.stringify(prRow), evidence: JSON.stringify(evidenceRow), masked: JSON.stringify(maskedRow) };
  await pod.close();
  pod = await openPod(dir, { taskGit });
  const afterPr = (await readRows(prId)).find(tool => tool.name === 'finish'
    && tool.refusal?.faults?.some(fault => fault.code === 'pull_request_destination_mismatch'));
  const afterEvidence = (await readRows(evidenceId)).find(tool => tool.refusal?.rule === 'finish.evidence');
  const afterMasked = (await readRows(maskedId)).find(tool => tool.refusal?.rule === 'finish.evidence');
  assert.equal(JSON.stringify(afterPr), before.pr, 'the pull-request refusal survives the restart byte for byte');
  assert.equal(JSON.stringify(afterEvidence), before.evidence, 'the evidence refusal survives the restart byte for byte');
  assert.equal(JSON.stringify(afterMasked), before.masked, 'the masked refusal survives the restart byte for byte');
  assert.equal((await readRows(quietId)).some(tool => tool.refusal !== undefined), false);
});
