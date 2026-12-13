import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { OWNER_HEADER } from '../src/authority.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { PROMPT_EVIDENCE_BOUNDS, requestBudget } from '../src/prompt-evidence.mjs';
import {
  PROMPT_EVIDENCE_READING, PROMPT_EVIDENCE_VIEW_LIMITS, PROMPT_EVIDENCE_VIEW_REASON, PROMPT_EVIDENCE_VIEW_VERSION,
  attachPromptEvaluation, boundedEvaluation, boundedPromptEvidence, promptEvidenceUnavailable, promptEvidenceView,
} from '../src/prompt-evidence-view.mjs';
import {
  EVAL_EVIDENCE_SCHEMA, MAX_EVAL_ENTRIES, createEvaluationLookup, matchEvaluation, readEvaluationStore,
  recordBehavioralEvaluation, recordHostReplayEvaluation, writeEvaluationEntries,
} from '../src/eval-evidence.mjs';
import { RELAY_ENV, turnHeaders, workerEnv } from '../fixtures/admission.mjs';
import { createTaskPod } from '../fixtures/task-pod-harness.mjs';

// #104's backend half: the authorized, redacted view of one execution's prompt evidence.
//
// Two halves, both about the same three promises - strictly the matching submission, an allowlisted and bounded document,
// and "unavailable" as an explicit reading rather than an empty result.
//
//   * The pure projection is driven with synthetic retained documents, because only a synthetic document can carry the
//     decoys the allowlist has to drop (prompt text, tool names, submission ids, Pi generation ids) and the shapes the
//     producer must never emit (a budget that does not add up, an attempt with no fact, a dangling record).
//   * The HTTP half runs the real worker in fixture mode on a real Pi Durable file with the real Task ledger: a Task that
//     really ran and a Conversation turn that really settled, read back through the deployed routes with the bearer token
//     and the relay's owner assertion. Nothing here restates the projection; the evidence in those answers is the durable
//     evidence the worker's own hook committed.

const HEX = /^[0-9a-f]{64}$/;
const hex = letter => letter.repeat(64);
const sha = text => createHash('sha256').update(text).digest('hex');

// One retained composition, as `src/prompt-evidence.mjs` stores it (the base layer is filed as `content`).
function record(id, { at = 1, prompt = 'Rendered prompt', base = 'Base layer', sections = ['Section'], tools = ['alpha'] } = {}) {
  return {
    id,
    at,
    prompt: {
      sha256: sha(prompt),
      bytes: Buffer.byteLength(prompt),
      content: { sha256: sha(base), bytes: Buffer.byteLength(base) },
      sections: sections.map(text => ({ sha256: sha(text), bytes: Buffer.byteLength(text) })),
      layers: { sha256: sha(`${base}\u0000${sections.join('\u0000')}`), count: 1 + sections.length },
    },
    tools: { sha256: sha(tools.join('\u0000')), count: tools.length, digests: tools.map(sha) },
  };
}

function link(recordId, inputs, { at = 10, provider = 'fixture-provider', modelId = 'fixture', extra = {} } = {}) {
  return { record: recordId, taskId: `generation-${at}`, inputs, model: { provider, modelId }, status: 'prepared', at, ...extra };
}

// Assertions every available document must satisfy, whichever execution produced it.
function assertAvailable(evidence, { compositions = 1 } = {}) {
  assert.equal(evidence.version, PROMPT_EVIDENCE_VIEW_VERSION);
  assert.equal(evidence.availability, 'available');
  assert.equal(evidence.reason, undefined);
  assert.equal(evidence.compositions.length, compositions);
  assert.ok(evidence.requests.length > 0);
  for (const composition of evidence.compositions) {
    assert.match(composition.id, HEX);
    assert.match(composition.prompt.sha256, HEX);
    assert.match(composition.prompt.base.sha256, HEX);
    assert.match(composition.prompt.layers.sha256, HEX);
    assert.match(composition.tools.sha256, HEX);
    assert.ok(Number.isSafeInteger(composition.prompt.bytes));
    assert.ok(Number.isSafeInteger(composition.tools.count));
    for (const section of composition.prompt.sections) assert.match(section.sha256, HEX);
    for (const digest of composition.tools.digests) assert.match(digest, HEX);
  }
  for (const request of evidence.requests) {
    assert.equal(request.status, 'prepared');
    assert.ok(evidence.compositions.some(composition => composition.id === request.composition));
    assert.ok(Object.values(PROMPT_EVIDENCE_READING).includes(request.reading));
    for (const attempt of request.attempts) {
      assert.ok(Number.isSafeInteger(attempt.attempt) && attempt.attempt >= 1);
      assert.ok(Object.values(PROMPT_EVIDENCE_READING).includes(attempt.reading));
    }
  }
}

test('the view projects only the model requests of the matching submission', () => {
  const first = record(hex('a'), { at: 1, prompt: 'first prompt' });
  const second = record(hex('b'), { at: 2, prompt: 'second prompt' });
  const doc = {
    records: [first, second],
    links: [
      // This execution's run: one composition, a tool round and a retry all name the same submission.
      link(first.id, ['submission-1'], { at: 10 }),
      link(first.id, ['submission-1'], { at: 11 }),
      link(first.id, ['submission-1'], { at: 12 }),
      // Another run of the same conversation, a steered update of it, and another conversation's request.
      link(second.id, ['submission-2'], { at: 20 }),
      link(second.id, ['submission-1', 'machine-update'], { at: 21 }),
      link(first.id, [], { at: 22 }),
      link(first.id, undefined, { at: 23 }),
    ],
  };
  const evidence = promptEvidenceView({ doc, submissions: ['submission-1'] });
  assertAvailable(evidence, { compositions: 2 });
  // The three requests of this execution's run, plus the mixed run: a run's placed inputs accumulate, so a request whose
  // run carried this submission is part of this execution even when a steered update rode along with it.
  assert.deepEqual(evidence.requests.map(request => request.at), [10, 11, 12, 21]);
  // The other submission's own run is excluded, and so are a link with no inputs and one with none at all.
  assert.equal(evidence.requests.some(request => request.at === 20 || request.at === 22 || request.at === 23), false);
  // Only the compositions those requests carried are shown; the other submission's composition is not.
  assert.deepEqual(evidence.compositions.map(composition => composition.id), [first.id, second.id]);
});

test('a document with no matching link is not_recorded, and legacy only once the execution is terminal', () => {
  const doc = { records: [record(hex('a'))], links: [link(hex('a'), ['another-run'])] };
  const live = promptEvidenceView({ doc, submissions: ['submission-1'] });
  assert.deepEqual(live, { version: 1, availability: 'unavailable', reason: 'not_recorded' });
  const settled = promptEvidenceView({ doc, submissions: ['submission-1'], legacy: true });
  assert.deepEqual(settled, { version: 1, availability: 'unavailable', reason: 'not_recorded', legacy: true });
  // No document at all is the same reading: an execution from before this evidence existed.
  assert.equal(promptEvidenceView({ doc: undefined, submissions: ['submission-1'], legacy: true }).legacy, true);
  // A submission set this execution does not have cannot widen the read.
  assert.equal(promptEvidenceView({ doc, submissions: undefined }).reason, 'not_recorded');
  assert.equal(promptEvidenceView({ doc, submissions: [] }).reason, 'not_recorded');
});

test('a link whose composition has rolled out is not shown, and cannot resurrect an empty document', () => {
  // The producer keeps a link and its record together; a hand-written document that dangles must not become a request with
  // no composition.
  const doc = { records: [], links: [link(hex('a'), ['submission-1'])] };
  assert.equal(promptEvidenceView({ doc, submissions: ['submission-1'] }).reason, 'not_recorded');
});

test('an unavailable reading is a closed vocabulary, and legacy only qualifies not_recorded', () => {
  assert.deepEqual(promptEvidenceUnavailable(PROMPT_EVIDENCE_VIEW_REASON.noExecution),
    { version: 1, availability: 'unavailable', reason: 'no_execution' });
  assert.deepEqual(promptEvidenceUnavailable(PROMPT_EVIDENCE_VIEW_REASON.unreadable),
    { version: 1, availability: 'unavailable', reason: 'unreadable' });
  // `legacy` says nothing about an unreadable read: this process cannot claim the execution is old.
  assert.equal(promptEvidenceUnavailable('unreadable', { legacy: true }).legacy, undefined);
  // An unknown reason is this module's own failure, never a caller's arbitrary string.
  assert.equal(promptEvidenceUnavailable('something else').reason, 'invalid');
});

test('each attempt reads unknown, refused or dispatched, and unknown is never a pass', () => {
  const doc = {
    records: [record(hex('a'))],
    links: [link(hex('a'), ['submission-1'], {
      at: 10,
      extra: {
        attempts: [
          // No fact at all: the attempt is retained nowhere, so the reading is absence.
          { attempt: 1 },
          { attempt: 2, refused: { at: 100 } },
          { attempt: 3, dispatched: { at: 200 } },
          { attempt: 4, refused: { at: 300 }, dispatched: { at: 400 } },
          { attempt: 0, dispatched: { at: 500 } },
          { attempt: 'two', dispatched: { at: 600 } },
        ],
      },
    })],
  };
  const [request] = promptEvidenceView({ doc, submissions: ['submission-1'] }).requests;
  // An attempt slot with no fact is retained as `unknown`, which is the reading the UI has to draw as absence; the two
  // malformed attempt numbers are dropped rather than named.
  assert.deepEqual(request.attempts.map(attempt => [attempt.attempt, attempt.reading]), [
    [1, 'unknown'], [2, 'refused'], [3, 'dispatched'], [4, 'refused+dispatched'],
  ]);
  assert.equal(request.attempts[1].refusedAt, 100);
  assert.equal(request.attempts[1].dispatchedAt, undefined);
  // A request with no attempt fact is prepared and unobserved, which is not a provider that was never asked.
  assert.equal(request.reading, 'dispatched');
  const unobserved = promptEvidenceView({ doc, submissions: ['submission-1'] });
  const silent = { records: doc.records, links: [link(hex('a'), ['submission-1'], { at: 10 })] };
  assert.equal(promptEvidenceView({ doc: silent, submissions: ['submission-1'] }).requests[0].reading, 'unknown');
  assert.equal(unobserved.requests[0].reading, 'dispatched');
  // A refused-only request says a provider was not asked, which is the only reading that claims that.
  const refusedOnly = { records: doc.records, links: [link(hex('a'), ['submission-1'], { extra: { attempts: [{ attempt: 1, refused: { at: 1 } }] } })] };
  assert.equal(promptEvidenceView({ doc: refusedOnly, submissions: ['submission-1'] }).requests[0].reading, 'refused');
});

test('each request carries the diff from the request before it, including a return to an earlier composition', () => {
  const before = record(hex('a'), { at: 1, prompt: 'PROMPT-ONE', base: 'BASE-TEXT', sections: ['SECTION-A', 'SECTION-B'], tools: ['tool-alpha', 'tool-beta'] });
  const after = record(hex('b'), { at: 2, prompt: 'PROMPT-TWO', base: 'BASE-TEXT', sections: ['SECTION-A', 'SECTION-C'], tools: ['tool-alpha'] });
  // A real sequence is A -> B -> A: the durable record order is most-recently-used, so a diff attached to deduplicated
  // compositions could not represent the return.
  const doc = {
    records: [before, after],
    links: [
      link(before.id, ['submission-1'], { at: 10 }),
      link(after.id, ['submission-1'], { at: 20 }),
      link(before.id, ['submission-1'], { at: 30 }),
    ],
  };
  const evidence = promptEvidenceView({ doc, submissions: ['submission-1'] });
  assertAvailable(evidence, { compositions: 2 });
  const [one, two, three] = evidence.requests;
  assert.equal(one.diff, undefined, 'the first request of an execution is its own baseline');
  assert.deepEqual(two.diff, {
    from: before.id,
    prompt: 'changed',
    base: 'same',
    layers: 'changed',
    sections: { changed: [1], added: 0, removed: 0 },
    tools: { changed: [], added: 0, removed: 1 },
    overflow: 'same',
  });
  // The return is a transition too, and it is named the other way round.
  assert.deepEqual(three.diff, {
    from: after.id,
    prompt: 'changed',
    base: 'same',
    layers: 'changed',
    sections: { changed: [1], added: 0, removed: 0 },
    tools: { changed: [], added: 1, removed: 0 },
    overflow: 'same',
  });
  // Two requests of the same composition are not a transition, so they carry no diff at all.
  const unchanged = promptEvidenceView({
    doc: { records: [before], links: [link(before.id, ['submission-1'], { at: 10 }), link(before.id, ['submission-1'], { at: 20 })] },
    submissions: ['submission-1'],
  });
  assert.deepEqual(unchanged.requests.map(request => request.diff), [undefined, undefined]);
  // The diff carries indices and counts only: no section text and no tool name, only the vocabulary words it declares.
  const stored = JSON.stringify(evidence);
  for (const secret of ['SECTION-A', 'SECTION-B', 'SECTION-C', 'tool-alpha', 'tool-beta', 'BASE-TEXT', 'PROMPT-ONE', 'PROMPT-TWO']) {
    assert.equal(stored.includes(secret), false, `${secret} must not be stored`);
  }
  // A composition carries no conversation-wide timestamp: the request's own prepared time is the only clock on the wire.
  for (const composition of evidence.compositions) assert.deepEqual(Object.keys(composition).sort(), ['id', 'prompt', 'tools']);
});

test('the projection is an allowlist: text, ids and internal fields never cross it', () => {
  const retained = record(hex('a'), { at: 1, prompt: 'PROMPT TEXT', base: 'BASE TEXT', sections: ['SECTION TEXT'], tools: ['tool_name'] });
  // Decoys the durable document could carry in a future version, or a hostile one could add now.
  retained.prompt.text = 'PROMPT TEXT';
  retained.prompt.sections[0].text = 'SECTION TEXT';
  retained.workspace = '/home/owner/private';
  const doc = {
    records: [retained],
    links: [link(hex('a'), ['submission-1'], {
      at: 10,
      extra: {
        first: 'entry-42',
        taskId: 'pi-generation-id',
        budget: undefined,
        error: 'provider payload',
        credential: 'sk-secret',
      },
    })],
  };
  const evidence = promptEvidenceView({ doc, submissions: ['submission-1'] });
  assertAvailable(evidence);
  assert.deepEqual(Object.keys(evidence).sort(), ['availability', 'compositions', 'requests', 'version']);
  const stored = JSON.stringify(evidence);
  for (const secret of ['PROMPT TEXT', 'BASE TEXT', 'SECTION TEXT', 'tool_name', '/home/owner/private',
    'submission-1', 'entry-42', 'pi-generation-id', 'provider payload', 'sk-secret', 'generation-10']) {
    assert.equal(stored.includes(secret), false, `${secret} must not cross the boundary`);
  }
  // A model pin is display metadata: clipped to its cap, and refused outright when it carries control characters, bidi
  // overrides or an unpaired surrogate - a value that renders differently from what it says is worse than no value.
  const pinOf = model => promptEvidenceView({
    doc: { records: [retained], links: [link(hex('a'), ['submission-1'], model)] }, submissions: ['submission-1'],
  }).requests[0].model;
  assert.equal(pinOf({ provider: 'p'.repeat(500), modelId: 'm'.repeat(500) }).provider.length, PROMPT_EVIDENCE_VIEW_LIMITS.provider);
  assert.equal(pinOf({ provider: 'p'.repeat(500), modelId: 'm'.repeat(500) }).modelId.length, PROMPT_EVIDENCE_VIEW_LIMITS.modelId);
  assert.equal(pinOf({ provider: 'ani\u202emal', modelId: 'm' }), undefined, 'a bidi override is refused, not clipped');
  assert.equal(pinOf({ provider: 'ani\u0007mal', modelId: 'm' }), undefined, 'a control character is refused');
  assert.equal(pinOf({ provider: 'ani\ud800mal', modelId: 'm' }), undefined, 'an unpaired surrogate is refused');
});

test('the budget is projected per request through its own allowlist', () => {
  const cut = {
    estimated: true, window: 500_000, reserve: 16_384, usable: 483_616,
    instructions: 1_234, tools: 11_890, fixed: 13_124, history: 470_492,
    trim: { policy: 'context-cut', high: 241_808, low: 48_361 },
  };
  const compaction = {
    estimated: true, window: 400_000, reserve: 8_192, usable: 391_808,
    instructions: 900, tools: 100, fixed: 1_000, history: 390_808,
    trim: { policy: 'pi-compaction', at: 391_808, background: 350_000, keepRecent: 20_000 },
  };
  // An overrun: the fixed layers alone exceed the input budget, and the negative history is carried as one.
  const overrun = { ...cut, instructions: 483_000, tools: 1_000, fixed: 484_000, history: -384 };
  const broken = { ...cut, fixed: cut.instructions + cut.tools + 1 };
  const unknownPolicy = { ...cut, trim: { policy: 'something-else', at: 1 } };
  const doc = {
    records: [record(hex('a'))],
    links: [
      link(hex('a'), ['submission-1'], { at: 10, extra: { budget: cut } }),
      link(hex('a'), ['submission-1'], { at: 20, extra: { budget: compaction } }),
      link(hex('a'), ['submission-1'], { at: 30, extra: { budget: overrun } }),
      // Unmeasured, and three shapes a reader must never be asked to believe.
      link(hex('a'), ['submission-1'], { at: 40 }),
      link(hex('a'), ['submission-1'], { at: 50, extra: { budget: broken } }),
      link(hex('a'), ['submission-1'], { at: 60, extra: { budget: unknownPolicy } }),
      link(hex('a'), ['submission-1'], { at: 70, extra: { budget: { ...cut, estimated: false } } }),
    ],
  };
  const { requests } = promptEvidenceView({ doc, submissions: ['submission-1'] });
  assert.deepEqual(requests[0].budget, cut, 'the context-cut budget crosses unchanged');
  assert.deepEqual(requests[1].budget, compaction, 'the pi-compaction budget crosses unchanged');
  assert.equal(requests[2].budget.history, -384, 'an overrun is forwarded, never clamped');
  // Absence is unmeasured, never a zero budget.
  for (const request of requests.slice(3)) {
    assert.equal(request.budget, undefined);
  }
  // The budget is per request: one execution can carry several, and the document is not one budget.
  assert.equal(new Set(requests.map(request => request.budget?.trim?.policy).filter(Boolean)).size, 2);
});

test('a malformed document is rejected rather than half-forwarded', () => {
  for (const value of [null, undefined, 'evidence', 42, [], {}, { availability: 'available' },
    { availability: 'available', compositions: [], requests: [] },
    { availability: 'available', compositions: [record(hex('a'))], requests: [{ composition: hex('z') }] },
    { availability: 'unavailable' }, { availability: 'nope', reason: 'not_recorded' }]) {
    assert.equal(boundedPromptEvidence(value), undefined, JSON.stringify(value));
  }
  // A request that names a composition the document does not hold is dropped, so a reader is never told a request carried
  // a composition this document cannot show. The fixture is the *view* shape (this is the validator's input), which the
  // projector produces and the relay forwards.
  const projected = promptEvidenceView({
    doc: { records: [record(hex('a'))], links: [link(hex('a'), ['submission-1'])] }, submissions: ['submission-1'],
  });
  assert.equal(boundedPromptEvidence({ ...projected, version: 2 }), undefined);
  assert.equal(boundedPromptEvidence({ ...projected, version: undefined }), undefined);
  const bounded = boundedPromptEvidence({
    version: 1, availability: 'available',
    compositions: projected.compositions,
    requests: [{ composition: hex('a'), status: 'prepared' }, { composition: hex('b') }],
  });
  assert.equal(bounded.requests.length, 1);
});

test('a narrow model retains Pi’s negative background threshold on its request', () => {
  const budget = requestBudget([], { model: { contextWindow: 32_768 } });
  assert.equal(budget.trim.background, -16_384);
  const doc = { records: [record(hex('a'))], links: [link(hex('a'), ['s'], { extra: { budget } })] };
  const evidence = promptEvidenceView({ doc, submissions: ['s'] });
  assert.deepEqual(boundedPromptEvidence(evidence).requests[0].budget, budget);
});

test('dropping oversized diffs never drops dispatch readings', () => {
  const layers = i => Array.from({ length: 32 }, (_, j) => String(i * 32 + j));
  const records = Array.from({ length: 8 }, (_, i) =>
    record(sha(String(i)), { sections: layers(i), tools: layers(i) }));
  const links = Array.from({ length: 32 }, (_, i) =>
    link(records[i % 8].id, ['s'], { at: i, extra: {
      attempts: Array.from({ length: 4 }, (_, j) => ({ attempt: j + 1, dispatched: { at: i * 4 + j } })),
    } }));
  const evidence = promptEvidenceView({ doc: { records, links }, submissions: ['s'] });
  assert.equal(evidence.requests.length, 32);
  assert.ok(evidence.requests.every(request => request.diff === undefined));
  assert.ok(evidence.requests.every(request => request.reading === 'dispatched'));
});

test('a document past the serialized cap is not forwarded at all', () => {
  // Every field is bounded on its own, so the cap is a formality for a document this module produced - but a worker from
  // another build, or a damaged one, can offer a longer list, and re-projecting that is work nobody asked for. A maximal
  // legitimate document is under the cap; an oversize input is refused rather than truncated into a document nobody vetted.
  const sections = Array.from({ length: 32 }, (_, index) => ({ sha256: sha(`section ${index}`), bytes: 10 }));
  const digests = Array.from({ length: 32 }, (_, index) => sha(`tool ${index}`));
  const compositions = Array.from({ length: PROMPT_EVIDENCE_BOUNDS.records }, (_, index) => ({
    id: sha(`composition ${index}`),
    prompt: { sha256: sha(`prompt ${index}`), bytes: 10, base: { sha256: sha(`base ${index}`), bytes: 5 },
      layers: { sha256: sha(`layers ${index}`), count: 33 }, sections },
    tools: { sha256: sha(`tools ${index}`), count: 32, digests },
  }));
  const requests = compositions.map(composition => ({ composition: composition.id, at: 1 }));
  const maximal = boundedPromptEvidence({ version: 1, availability: 'available', compositions, requests });
  assert.ok(maximal !== undefined, 'a maximal bounded document is still forwarded');
  assert.ok(Buffer.byteLength(JSON.stringify(maximal)) < PROMPT_EVIDENCE_VIEW_LIMITS.bytes);
  // An input past the cap is refused outright, which is what keeps a hostile or newer-build document from being projected
  // at all rather than half-truncated.
  const bloated = boundedPromptEvidence({
    version: 1, availability: 'available', requests,
    compositions: compositions.map(composition => ({
      ...composition,
      prompt: { ...composition.prompt, sections: Array.from({ length: 4_000 }, (_, index) => ({ sha256: sha(`s${index}`), bytes: 1 })) },
    })),
  });
  assert.equal(bloated, undefined);
});

test('the relay-side rebuild enforces the same version and bounds', () => {
  // The projector keeps at most the retention bound of distinct compositions and of requests.
  const records = Array.from({ length: PROMPT_EVIDENCE_BOUNDS.records + 4 }, (_, index) => record(sha(`composition ${index}`), { at: index, prompt: `prompt ${index}` }));
  const doc = {
    records,
    links: records.map((entry, index) => link(entry.id, ['submission-1'], { at: index })),
  };
  const projected = promptEvidenceView({ doc, submissions: ['submission-1'] });
  assertAvailable(projected, { compositions: PROMPT_EVIDENCE_BOUNDS.records });
  assert.equal(projected.requests.length, PROMPT_EVIDENCE_BOUNDS.records);
  // A document from the wire is rebuilt to the same shape, and an attempt list is bounded at its own number, keeping the
  // highest attempts.
  const bounded = boundedPromptEvidence(projected);
  assert.deepEqual(bounded, projected);
  assert.equal(bounded.version, PROMPT_EVIDENCE_VIEW_VERSION);
  const attempts = Array.from({ length: PROMPT_EVIDENCE_BOUNDS.attempts + 4 }, (_, index) => ({ attempt: index + 1, dispatchedAt: index }));
  const capped = boundedPromptEvidence({ ...projected, requests: [{ ...projected.requests[0], attempts }] });
  assert.equal(capped.requests[0].attempts.length, PROMPT_EVIDENCE_BOUNDS.attempts);
  assert.equal(capped.requests[0].attempts.at(-1).attempt, PROMPT_EVIDENCE_BOUNDS.attempts + 4);
});

// ---------------------------------------------------------------------------------------------------------------
// Within one execution: the submissions a corrective, a continuation or a wake replaces. This half runs the real Task
// module on the real ledger with Pi faked (`fixtures/task-pod-harness.mjs`), because the continuity is written by the same
// commits that replace the execution's own identity - a projection-only test could not prove the write.
// ---------------------------------------------------------------------------------------------------------------

const evidenceKey = conversationId => `manolo.prompt-evidence:${conversationId}`;

// An execution the pod admitted, with the composition its first run was prepared with.
async function runningExecution(t, { finishRequired = true, title = 'continuity' } = {}) {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title, finishRequired });
  const claimed = pod.claim();
  const executionId = claimed.execution_id;
  assert.equal((await pod.dispatch(claimed)).outcome, 'admitted');
  const submission = pod.row(taskId).admitted_submission_id;
  const conversationId = pod.document(taskId).conversationId;
  const composition = record(hex('a'), { at: 1, prompt: 'the assignment' });
  pod.docs.set(evidenceKey(conversationId), { records: [composition], links: [link(composition.id, [submission], { at: 10 })] });
  return { pod, taskId, executionId, submission, conversationId, composition };
}

test('a corrective turn keeps the requests the execution was corrected on, and a restart keeps them too', async t => {
  const { pod, taskId, executionId, submission, conversationId, composition } = await runningExecution(t);
  const at = async () => (await pod.tasks.promptEvidence(taskId)).requests?.map(request => request.at);

  // Before any replacement the answer is the one submission the execution runs under.
  assert.deepEqual(await at(), [10]);

  // A bare final on a finish-required Task spends the one corrective turn: the same execution continues under a new
  // submission, and the run that was corrected is proven to be the same execution's.
  pod.pi.settle(submission, { status: 'done' });
  const corrected = await until(() => {
    const current = pod.document(taskId);
    return current.submissionId !== submission ? current : undefined;
  }, 'the corrective submission');
  assert.equal(pod.row(taskId).admitted_submission_id, corrected.submissionId);
  assert.equal(pod.row(taskId).execution_id, executionId, 'the corrective did not start a second execution');
  assert.deepEqual(corrected.evidenceSubmissions, { executionId, submissions: [submission] });

  const correction = record(hex('b'), { at: 2, prompt: 'the correction' });
  const doc = pod.docs.get(evidenceKey(conversationId));
  doc.records.push(correction);
  doc.links.push(link(correction.id, [corrected.submissionId], { at: 20 }));
  // The corrected execution's detail is the whole execution: what it was asked, then what it was asked instead.
  assert.deepEqual(await at(), [10, 20]);
  assert.deepEqual((await pod.tasks.promptEvidence(taskId)).compositions.map(entry => entry.id), [composition.id, correction.id]);

  // A restart rebuilds the Task module on the same ledger file; Pi's document and the ledger row both survive, so the
  // retained identity is durable rather than a process-local memory.
  pod.die();
  pod.restart();
  assert.equal(pod.row(taskId).admitted_submission_id, corrected.submissionId);
  assert.deepEqual(await at(), [10, 20]);

  // A cleared fence (the window `beginAdmission` opens before a replacement is placed) is not a lost history: the execution's
  // own record still names the run it is driving, and the retained identity still names the one it replaced.
  assert.deepEqual(pod.store.beginAdmission({ taskId, executionId, now: pod.clock.now }), { allowed: true });
  assert.equal(pod.row(taskId).admitted_submission_id, null);
  assert.deepEqual(await at(), [10, 20]);
});

test('a continuation keeps the requests of the execution it continues, bounded by the link capacity, and admits nothing else', async t => {
  const { pod, taskId, executionId, submission, conversationId } = await runningExecution(t, { finishRequired: false, title: 'continued' });
  const at = async () => (await pod.tasks.promptEvidence(taskId)).requests?.map(request => request.at);

  // The workspace goes away while the run is live: the submission is retired and the execution is blocked, not ended.
  pod.controls.workspaceLost = true;
  pod.pi.settle(submission, { status: 'unanswered' });
  await until(() => pod.document(taskId).state === 'blocked', 'the block');
  pod.controls.workspaceLost = false;
  // The retained slots are seeded at the write bound, so the continuation itself proves the cap: one more superseded identity
  // drops the oldest rather than growing the record.
  const seeded = Array.from({ length: PROMPT_EVIDENCE_BOUNDS.links }, (_, index) => `prior-${index}`);
  pod.document(taskId).evidenceSubmissions = { executionId, submissions: seeded };

  assert.equal((await pod.dispatch({ ...pod.row(taskId) })).outcome, 'continued');
  const continued = pod.document(taskId);
  const second = pod.row(taskId).admitted_submission_id;
  assert.notEqual(second, submission, 'the continuation is a replacement admission of the same execution');
  assert.equal(pod.row(taskId).execution_id, executionId);
  assert.equal(continued.evidenceSubmissions.executionId, executionId);
  assert.equal(continued.evidenceSubmissions.submissions.length, PROMPT_EVIDENCE_BOUNDS.links);
  assert.equal(continued.evidenceSubmissions.submissions.at(-1), submission);
  assert.equal(continued.evidenceSubmissions.submissions.includes('prior-0'), false, 'the oldest slot is the one dropped');

  const continuation = record(hex('b'), { at: 2, prompt: 'the continuation' });
  const doc = pod.docs.get(evidenceKey(conversationId));
  doc.records.push(continuation);
  doc.links.push(link(continuation.id, [second], { at: 20 }));
  assert.deepEqual(await at(), [10, 20]);

  // Negative controls. A request of a run this execution never admitted is not unlocked by a retained list, and a retained
  // list that names another execution is a previous execution's proof rather than this one's.
  doc.records.push(record(hex('c'), { at: 3, prompt: 'somebody else’s run' }));
  doc.links.push(link(hex('c'), ['submission-other'], { at: 30 }));
  assert.deepEqual(await at(), [10, 20], 'another run’s submission is not this execution’s evidence');
  continued.evidenceSubmissions = { executionId: 'f'.repeat(32), submissions: [submission, 'submission-other'] };
  assert.deepEqual(await at(), [20], 'a foreign retained list is not carried forward');

  // The current admission still authorizes on its own: an empty retained list is this execution's run, not no evidence.
  continued.evidenceSubmissions = { executionId, submissions: [] };
  assert.deepEqual(await at(), [20]);
  assert.deepEqual((await pod.tasks.promptEvidence(taskId)).compositions.map(entry => entry.id), [continuation.id]);
});

// ---------------------------------------------------------------------------------------------------------------
// Over the deployed worker: real bearer auth, real owner scope, a real Task execution and a real Conversation turn.
// ---------------------------------------------------------------------------------------------------------------

const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));
const token = 'fixture-prompt-evidence-view-token';
const agentId = 'evidence-worker';
const owner = 'owner';
const stranger = 'other';
const derive = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const sessionKey = derive('web-session', owner, agentId);
const turnKey = id => derive('web', owner, agentId, id);

async function until(check, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(20);
  }
  assert.fail(`Timed out: ${label}`);
}

function launch(t, dir) {
  const child = spawn(process.execPath, [workerPath], {
    env: {
      MANOLO_DATA_DIR: dir, MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId, MANOLO_AGENT_TOKEN: token,
      MANOLO_CODING_TOOLS: '0', PORT: '0', MANOLO_TASK_TICK_MS: '25',
      ...workerEnv([owner, stranger]),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return {
    logs: () => log,
    async base() {
      const port = await until(() => {
        assert.equal(child.exitCode, null, log);
        return /Manolo worker listening on (\d+)/.exec(log)?.[1];
      }, 'worker listener');
      return `http://127.0.0.1:${port}`;
    },
  };
}

function call(base, path, { method = 'GET', as = owner, body, headers = {}, auth = true } = {}) {
  return fetch(`${base}${path}`, {
    method, signal: AbortSignal.timeout(10_000),
    headers: {
      ...(auth && { authorization: `Bearer ${token}` }),
      ...(as !== undefined && { [OWNER_HEADER]: as }),
      ...(body !== undefined && { 'content-type': 'application/json' }), ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const json = async response => [response.status, await response.json()];

// One Conversation turn, admitted exactly as the relay admits it.
async function converse(base, id, text) {
  const scoped = turnKey(id);
  const response = await fetch(`${base}/v1/turns/${scoped}`, {
    method: 'PUT', signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json',
      ...turnHeaders({ turn: scoped, owner, agent: agentId, input: text }) },
    body: JSON.stringify({ sessionId: sessionKey, text, clientId: id }),
  });
  assert.equal(response.status, 202, await response.clone().text());
  return until(async () => {
    const [status, body] = await json(await call(base, `/v1/turns/${id}?evidence=1`));
    assert.equal(status, 200, JSON.stringify(body));
    return body.status !== 'pending' && body;
  }, `terminal turn ${id}`);
}

test('the deployed worker answers the authorized evidence for a Task and a Conversation turn', { timeout: 120_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-prompt-evidence-view-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const taskInput = 'Finish the fixture work.\nfixture:finish';
  const filedAt = Date.now() - 60_000;

  // Two Tasks, filed whole before the worker starts: one that really runs, and one that never will, so the same detail has
  // a measured answer and a legacy/queued answer on the same worker.
  const setup = openTaskStore(new DatabaseSync(join(dir, 'harness.sqlite')));
  let ran; let never;
  try {
    ran = setup.create({
      key: 'evidence-ran', owner, agent: agentId, scope: sessionKey, originTurnId: 'origin-turn',
      title: 'Evidence task', input: taskInput, finishRequired: true, now: filedAt, notBefore: filedAt,
    }).id;
    never = setup.create({
      key: 'evidence-never', owner, agent: agentId, scope: sessionKey, originTurnId: 'origin-turn',
      title: 'Queued task', input: 'Not yet.', now: filedAt + 1, notBefore: Date.now() + 3_600_000,
    }).id;
  } finally { setup.db.close(); }

  const worker = launch(t, dir);
  const base = await worker.base();
  const db = new DatabaseSync(join(dir, 'harness.sqlite'), { readOnly: true });
  t.after(() => db.close());
  await until(() => db.prepare('SELECT status FROM task_ledger WHERE id=?').get(ran).status === 'done',
    'the Task finished', 60_000);

  await t.test('authentication and owner isolation come before any evidence', async () => {
    for (const path of [`/v1/tasks/${ran}?details=1`, `/v1/tasks/${ran}`, '/v1/turns/anything']) {
      assert.equal((await call(base, path, { auth: false })).status, 401, `${path} needs the bearer token`);
    }
    // A token that is not this worker's is refused before the route is even resolved.
    assert.equal((await call(base, `/v1/tasks/${ran}?details=1`, { headers: { authorization: 'Bearer wrong-token' }, as: undefined })).status, 401);
    // Another owner's read of the same Task is the same 404 as a Task that does not exist: no evidence leaks through an
    // error body, and the caller cannot probe for one.
    assert.equal((await call(base, `/v1/tasks/${ran}?details=1`, { as: stranger })).status, 404);
    assert.equal((await call(base, `/v1/tasks/${ran}`, { as: stranger })).status, 404);
  });

  await t.test('the Task execution detail carries its own composition and attempt facts', async () => {
    const [status, body] = await json(await call(base, `/v1/tasks/${ran}?details=1`));
    assert.equal(status, 200);
    assert.ok(Array.isArray(body.entries), 'the execution transcript is still the answer');
    assertAvailable(body.evidence);
    // The evidence is the durable evidence: the composition the child was actually sent, and a real dispatched attempt.
    assert.ok(body.evidence.requests.some(request => request.attempts.some(attempt => attempt.reading === 'dispatched')),
      'a provider object was entered for this execution');
    assert.equal(body.evidence.requests.every(request => request.status === 'prepared'), true);
    // The plain detail carries the same execution's evidence, so the page and the execution view cannot disagree.
    const [, detail] = await json(await call(base, `/v1/tasks/${ran}`));
    assert.deepEqual(detail.evidence, body.evidence);
    // Redaction on a real record: no Task text, no submission id and no Pi generation id crosses the boundary.
    const submission = db.prepare('SELECT admitted_submission_id FROM task_ledger WHERE id=?').get(ran).admitted_submission_id;
    const stored = JSON.stringify(body.evidence);
    for (const secret of ['Finish the fixture work', 'fixture:finish', dir, 'Evidence task']) {
      assert.equal(stored.includes(secret), false, `${secret} must not cross the boundary`);
    }
    // Pi's submission ids are opaque and a storage may hand one back as a number, so only a long text form is a leak test.
    if (typeof submission === 'string' && submission.length >= 32) {
      assert.equal(stored.includes(submission), false, 'the submission id must not cross');
    }
    for (const composition of body.evidence.compositions) assert.equal(stored.includes(composition.id), true);
  });

  await t.test('a Task with no execution reads as unavailable, not as an empty result', async () => {
    const [status, body] = await json(await call(base, `/v1/tasks/${never}?details=1`));
    assert.equal(status, 200);
    assert.deepEqual(body.evidence, { version: 1, availability: 'unavailable', reason: 'no_execution' });
    const [, detail] = await json(await call(base, `/v1/tasks/${never}`));
    assert.equal(detail.evidence.reason, 'no_execution');
  });

  await t.test('a Conversation turn carries its own execution evidence, and nothing from another turn', async () => {
    const first = await converse(base, 'evidence-turn-1', 'Answer the first fixture question.');
    assert.equal(first.status, 'done');
    assertAvailable(first.evidence);
    assert.equal(first.evidence.requests.every(request => request.reading !== 'unknown'), true,
      'a settled turn names what happened to its request');
    const second = await converse(base, 'evidence-turn-2', 'Answer the second fixture question.');
    assert.equal(second.status, 'done');
    assertAvailable(second.evidence);
    // The turn's own read is authorized like every other turn read, and another owner gets the same 404.
    assert.equal((await call(base, '/v1/turns/evidence-turn-1', { as: stranger })).status, 404);
    // A turn this owner does not have is a 404, not an evidence document about nothing.
    assert.equal((await call(base, '/v1/turns/turn-that-never-was')).status, 404);
    // Neither turn claims to be a quick branch: #102 has not shipped, so this is a turn's own execution.
    assert.equal(JSON.stringify(first.evidence).includes('quick'), false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Across the deployed relay: the evidence rides routes the relay already serves, so its projection has to pass it on
// without trusting it - and has to keep answering the execution when the evidence is not this shape.
// ---------------------------------------------------------------------------------------------------------------

const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const relayPassword = 'p'.repeat(32);
const relayToken = 't'.repeat(32);
const basicAuth = { authorization: `Basic ${Buffer.from(`owner:${relayPassword}`).toString('base64')}` };
const relayTaskId = 'a'.repeat(32);

// A pod that answers the three execution reads with an evidence document the worker could have produced; `mode` is read per
// request so one relay can watch the same route answer well, answer badly and go away.
function evidencePod() {
  const state = { mode: 'ok' };
  const evidence = {
    version: 1,
    availability: 'available',
    compositions: [{
      id: hex('a'),
      prompt: { sha256: hex('b'), bytes: 10, base: { sha256: hex('c'), bytes: 4 },
        layers: { sha256: hex('d'), count: 2 }, sections: [] },
      tools: { sha256: hex('e'), count: 0, digests: [] },
    }],
    requests: [{ composition: hex('a'), at: 2, status: 'prepared', reading: 'dispatched', attempts: [{ attempt: 1, reading: 'dispatched', dispatchedAt: 3 }] }],
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (payload, code = 200) => {
      const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
      res.end(text);
    };
    if (url.pathname === '/healthz') return send({ status: 'ok', component: 'worker', protocol: 2 });
    if (state.mode === 'down') return send({ error: 'boom' }, 500);
    if (url.pathname === `/v1/tasks/${relayTaskId}`) {
      const task = { id: relayTaskId, title: 'Evidence', status: 'done', createdAt: '2026-01-01T00:00:00.000Z',
        executionId: 'b'.repeat(32) };
      if (url.searchParams.get('details') === '1') {
        // The transcript alone can use most of the relay's 1 MiB cap; the evidence has to fit beside the maximum.
        if (state.mode === 'large') {
          return send({ entries: Array.from({ length: 100 }, (_, index) => ({ role: 'assistant', text: 'x'.repeat(7_000).concat(String(index)) })),
            truncated: true, evidence });
        }
        return send({ entries: [{ role: 'user', text: 'the ask' }], truncated: false,
          ...(state.mode === 'no-evidence' ? {} : { evidence: state.mode === 'bad-evidence' ? { availability: 'available' } : evidence }) });
      }
      return send({ task, ...(state.mode === 'no-evidence' ? {} : { evidence: state.mode === 'bad-evidence' ? { availability: 'available' } : evidence }) });
    }
    if (url.pathname === '/v1/turns/turn-1') {
      if (!url.searchParams.has('evidence')) return send({ status: 'done', text: 'the answer' });
      return send({ status: 'done', text: 'the answer',
        ...(state.mode === 'no-evidence' ? {} : { evidence: state.mode === 'bad-evidence' ? { availability: 'nope' } : evidence }) });
    }
    return send({ error: 'not_found' }, 404);
  });
  return { server, state, evidence };
}

async function startEvidenceRelay(t) {
  const pod = evidencePod();
  pod.server.listen(0, '127.0.0.1');
  await once(pod.server, 'listening');
  t.after(() => { pod.server.closeAllConnections(); pod.server.close(); });
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-prompt-evidence-relay-'));
  const config = join(dataDir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: `http://127.0.0.1:${pod.server.address().port}`, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  const child = spawn(process.execPath, [relayPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0', MANOLO_WORK_SESSION_AGENT: 'primary',
      PRIMARY_TOKEN: relayToken, OWNER_PASSWORD: relayPassword, PORT: '0', MANOLO_INTERNAL_PORT: '0',
    },
  });
  t.after(async () => {
    child.kill('SIGKILL');
    await once(child, 'close');
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  for (let attempt = 0; attempt < 400; attempt += 1) {
    assert.equal(child.exitCode, null, logs);
    const port = /web listening on .*:(\d+)/.exec(logs)?.[1];
    if (port) return { base: `http://127.0.0.1:${port}`, pod, logs: () => logs };
    await sleep(25);
  }
  assert.fail(`Relay did not listen: ${logs}`);
}

const relayRead = async (base, path) => {
  const answer = await fetch(new URL(path, base), { headers: basicAuth, signal: AbortSignal.timeout(10_000) });
  return [answer.status, await answer.json()];
};

test('the relay passes the evidence through its existing details and drops only what it cannot validate', { timeout: 60_000 }, async t => {
  const { base, pod } = await startEvidenceRelay(t);

  // Both Task reads the workspace already makes carry the execution's evidence, rebuilt by the same allowlist.
  const [executionStatus, execution] = await relayRead(base, `/api/tasks/${relayTaskId}?details=1`);
  assert.equal(executionStatus, 200);
  assert.deepEqual(execution.evidence, pod.evidence, 'the worker’s own document survives the relay projection');
  const [detailStatus, detail] = await relayRead(base, `/api/tasks/${relayTaskId}`);
  assert.equal(detailStatus, 200);
  assert.deepEqual(detail.evidence, pod.evidence);
  // A Conversation turn's own read carries it too.
  const [pollStatus, poll] = await relayRead(base, '/api/turns/turn-1');
  assert.equal(pollStatus, 200);
  assert.equal(poll.evidence, undefined);
  const [turnStatus, turn] = await relayRead(base, '/api/turns/turn-1?evidence=1');
  assert.equal(turnStatus, 200);
  assert.equal(turn.status, 'done');
  assert.deepEqual(turn.evidence, pod.evidence);

  // A shape this build cannot validate is dropped and the execution still answers: evidence is additive detail, and a
  // version skew must never take the Task off the screen.
  pod.state.mode = 'bad-evidence';
  const [badStatus, bad] = await relayRead(base, `/api/tasks/${relayTaskId}?details=1`);
  assert.equal(badStatus, 200);
  assert.equal(bad.evidence, undefined);
  assert.equal(bad.entries.length, 1);
  const [badTurnStatus, badTurn] = await relayRead(base, '/api/turns/turn-1?evidence=1');
  assert.equal(badTurnStatus, 200);
  assert.equal(badTurn.evidence, undefined);
  assert.equal(badTurn.text, 'the answer');

  // The largest transcript this detail can carry still fits beside the evidence in one relay answer: 100 rows of 7 KB is
  // 700 KiB, comfortably over what the worker's own transcript reader allows, and the evidence is not what breaks it.
  pod.state.mode = 'large';
  const [largeStatus, large] = await relayRead(base, `/api/tasks/${relayTaskId}?details=1`);
  assert.equal(largeStatus, 200);
  assert.equal(large.entries.length, 100);
  assert.deepEqual(large.evidence, pod.evidence, 'the evidence survives beside a maximal transcript');
  assert.ok(Buffer.byteLength(JSON.stringify(large)) < 1_048_576);
  pod.state.mode = 'ok';

  // A worker that sends none at all is the same: no field, never an invented one.
  pod.state.mode = 'no-evidence';
  const [noneStatus, none] = await relayRead(base, `/api/tasks/${relayTaskId}`);
  assert.equal(noneStatus, 200);
  assert.equal(none.evidence, undefined);

  // An unreachable worker is the relay's 503, not an evidence document claiming nothing ran.
  pod.state.mode = 'down';
  assert.equal((await relayRead(base, `/api/tasks/${relayTaskId}?details=1`))[0], 503);
  assert.equal((await relayRead(base, '/api/turns/turn-1'))[0], 503);
});

test('boundedEvaluation enforces a closed type/status allowlist, strips host-replay models, and rejects unsafe text', () => {
  const iso = '2026-01-15T12:00:00.000Z';
  const expectedEpoch = Date.parse(iso);
  const behavioral = boundedEvaluation({
    type: 'behavioral',
    status: 'pass',
    scenarios: 5,
    model: ` ${'m'.repeat(300)} `,
    baseline: ` ${'b'.repeat(300)} `,
    at: iso,
    detail: ` ${'d'.repeat(300)} `,
    prompt: 'RAW PROMPT MUST BE DROPPED',
  });
  assert.deepEqual(behavioral, {
    type: 'behavioral',
    status: 'pass',
    scenarios: 5,
    model: 'm'.repeat(PROMPT_EVIDENCE_VIEW_LIMITS.evaluationModel),
    baseline: 'b'.repeat(PROMPT_EVIDENCE_VIEW_LIMITS.evaluationBaseline),
    at: expectedEpoch,
    detail: 'd'.repeat(PROMPT_EVIDENCE_VIEW_LIMITS.evaluationDetail),
  });
  assert.equal(Object.hasOwn(behavioral, 'prompt'), false);

  const replay = boundedEvaluation({
    type: 'host-replay',
    status: 'fail',
    scenarios: 3,
    model: 'should-never-appear',
    baseline: 'completion',
    at: expectedEpoch,
    detail: '2 pass, 1 fail (3 scenarios)',
  });
  assert.equal(replay.type, 'host-replay');
  assert.equal(replay.status, 'fail');
  assert.equal(replay.model, undefined, 'host-replay never carries a model evaluation claim');

  // Unknown type, invalid status, non-object, and unavailable documents fail closed.
  assert.equal(boundedEvaluation({ type: 'llm-judge', status: 'pass' }), undefined);
  assert.equal(boundedEvaluation({ type: 'behavioral', status: 'approved' }), undefined);
  assert.equal(boundedEvaluation({ type: 'behavioral' }), undefined);
  assert.equal(boundedEvaluation(null), undefined);

  // Control characters, bidi overrides, and unpaired surrogates are dropped rather than forwarded.
  const unsafe = boundedEvaluation({
    type: 'behavioral',
    status: 'unmeasured',
    scenarios: 0,
    model: 'bad\u202emodel',
    baseline: 'line1\nline2',
    detail: 'ok\u0007',
    at: -5,
  });
  assert.deepEqual(unsafe, { type: 'behavioral', status: 'unmeasured' });

  // boundedPromptEvidence forwards a valid evaluation on available views and drops it on unavailable views.
  const baseView = promptEvidenceView({
    doc: { records: [record(hex('a'))], links: [link(hex('a'), ['submission-1'])] },
    submissions: ['submission-1'],
  });
  const withEval = attachPromptEvaluation(baseView, behavioral);
  assert.deepEqual(withEval.evaluation, behavioral);
  assert.deepEqual(boundedPromptEvidence(withEval), withEval);
  const droppedBadEval = boundedPromptEvidence({ ...baseView, evaluation: { type: 'invented', status: 'pass' } });
  assert.equal(droppedBadEval.evaluation, undefined);
  const unavailableWithEval = boundedPromptEvidence({
    ...promptEvidenceUnavailable('not_recorded'),
    evaluation: behavioral,
  });
  assert.equal(unavailableWithEval.evaluation, undefined);
});

test('eval-evidence store matches strictly by surface, digests, and behavioral model pin, and fails closed on drift or corruption', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-eval-evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storePath = join(dir, 'eval-evidence.json');

  const comp = record(hex('a'), { prompt: 'PROMPT-BODY', tools: ['read', 'finish'] });
  const doc = {
    records: [comp],
    links: [link(comp.id, ['sub-1'], {
      provider: 'opencode-go',
      modelId: 'deepseek-v4.1-flash',
      extra: { model: { provider: 'opencode-go', modelId: 'deepseek-v4.1-flash', thinking: 'high' } },
    })],
  };
  const taskView = promptEvidenceView({ doc, submissions: ['sub-1'] });
  const lookup = createEvaluationLookup({ path: storePath });

  // Missing file fails closed cleanly.
  assert.equal(readEvaluationStore({ path: storePath }), undefined);
  assert.equal(lookup({ view: taskView, surface: 'task' }), undefined);

  // Record a host-replay reading for task surface.
  await recordHostReplayEvaluation({
    path: storePath,
    at: 1_737_000_000_000,
    report: {
      scenario: 'completion',
      networkCalls: 0,
      unrecordedRequests: [],
      unconsumedOutputs: [],
      unaccountedResults: [],
      toolFailures: [],
      counts: { unexpectedFailures: 0 },
      compositions: {
        task: { promptSha256: comp.prompt.sha256, toolsSha256: comp.tools.sha256 },
      },
    },
  });
  const replayMatch = lookup({ view: taskView, surface: 'task' });
  assert.equal(replayMatch?.type, 'host-replay');
  assert.equal(replayMatch?.status, 'pass');
  assert.equal(replayMatch?.model, undefined);
  // Conversation surface does not match a task-only evaluation.
  assert.equal(lookup({ view: taskView, surface: 'conversation' }), undefined);

  // Record a behavioral reading on a DIFFERENT model: must not match and must NOT relabel host-replay as behavioral!
  await recordBehavioralEvaluation({
    path: storePath,
    at: 1_737_000_001_000,
    report: {
      schema: 'manolo.behavioral-eval/report/v1',
      status: 'pass',
      evaluatedAt: '2026-01-15T12:00:00.000Z',
      model: { provider: 'opencode-go', modelId: 'other-model', thinkingLevel: 'high' },
      profile: 'default',
      baseline: { schema: 'manolo.behavioral-eval/baseline/v1' },
      counts: { pass: 5, fail: 0, unmeasured: 0 },
      scenariosTotal: 5,
      compositions: {
        task: { instructionsSha256: comp.prompt.sha256, toolsSha256: comp.tools.sha256 },
      },
    },
  });
  assert.equal(lookup({ view: taskView, surface: 'task' })?.type, 'host-replay');

  // Now record a behavioral reading matching the exact composition AND pinned model/thinking: behavioral is preferred!
  await recordBehavioralEvaluation({
    path: storePath,
    at: 1_737_000_002_000,
    report: {
      schema: 'manolo.behavioral-eval/report/v1',
      status: 'pass',
      evaluatedAt: '2026-01-15T12:05:00.000Z',
      model: { provider: 'opencode-go', modelId: 'deepseek-v4.1-flash', thinkingLevel: 'high' },
      profile: 'default',
      baseline: { schema: 'manolo.behavioral-eval/baseline/v1' },
      counts: { pass: 5, fail: 0, unmeasured: 0 },
      scenariosTotal: 5,
      compositions: {
        task: { instructionsSha256: comp.prompt.sha256, toolsSha256: comp.tools.sha256 },
      },
    },
  });
  const behavioralMatch = lookup({ view: taskView, surface: 'task' });
  assert.equal(behavioralMatch?.type, 'behavioral');
  assert.equal(behavioralMatch?.status, 'pass');
  assert.equal(behavioralMatch?.scenarios, 5);
  assert.equal(behavioralMatch?.model, 'opencode-go/deepseek-v4.1-flash (thinking high)');
  assert.equal(behavioralMatch?.at, 1_737_000_002_000);

  // Thinking level drift rejects behavioral match (falls back to host-replay).
  const lowThinkingView = promptEvidenceView({
    doc: {
      records: [comp],
      links: [link(comp.id, ['sub-1'], {
        extra: { model: { provider: 'opencode-go', modelId: 'deepseek-v4.1-flash', thinking: 'low' } },
      })],
    },
    submissions: ['sub-1'],
  });
  assert.equal(lookup({ view: lowThinkingView, surface: 'task' })?.type, 'host-replay');

  // Default thinking='off' on Pi Durable matches omitted or 'off' thinkingLevel, and never matches 'high'.
  const offThinkingView = promptEvidenceView({
    doc: {
      records: [comp],
      links: [link(comp.id, ['sub-1'], {
        extra: { model: { provider: 'opencode-go', modelId: 'deepseek-v4.1-flash', thinking: 'off' } },
      })],
    },
    submissions: ['sub-1'],
  });
  assert.equal(lookup({ view: offThinkingView, surface: 'task' })?.type, 'host-replay');
  await recordBehavioralEvaluation({
    path: storePath,
    at: 1_737_000_003_000,
    report: {
      schema: 'manolo.behavioral-eval/report/v1',
      status: 'pass',
      model: { provider: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      profile: 'default',
      baseline: { schema: 'manolo.behavioral-eval/baseline/v1' },
      counts: { pass: 5, fail: 0, unmeasured: 0 },
      scenariosTotal: 5,
      compositions: {
        task: { promptSha256: comp.prompt.sha256, toolsSha256: comp.tools.sha256 },
      },
    },
  });
  assert.equal(lookup({ view: offThinkingView, surface: 'task' })?.type, 'behavioral');

  // Prompt or tools digest drift returns undefined (Unmeasured).
  const driftedPrompt = record(hex('b'), { prompt: 'DRIFTED', tools: ['read', 'finish'] });
  const driftedPromptView = promptEvidenceView({
    doc: { records: [driftedPrompt], links: [link(driftedPrompt.id, ['sub-1'], { provider: 'opencode-go', modelId: 'deepseek-v4.1-flash' })] },
    submissions: ['sub-1'],
  });
  assert.equal(lookup({ view: driftedPromptView, surface: 'task' }), undefined);

  // A failed host replay is never recorded as pass.
  const failedPath = join(dir, 'failed-replay.json');
  await recordHostReplayEvaluation({
    path: failedPath,
    report: {
      scenario: 'broken',
      networkCalls: 1,
      unrecordedRequests: [],
      unconsumedOutputs: [],
      unaccountedResults: [],
      toolFailures: [],
      counts: { unexpectedFailures: 0 },
      compositions: { task: { promptSha256: comp.prompt.sha256, toolsSha256: comp.tools.sha256 } },
    },
  });
  assert.equal(createEvaluationLookup({ path: failedPath })({ view: taskView, surface: 'task' })?.status, 'fail');

  // Corrupt JSON, wrong schema, and oversized files fail closed.
  const corruptPath = join(dir, 'corrupt.json');
  await writeFile(corruptPath, '{not-json', 'utf8');
  assert.equal(readEvaluationStore({ path: corruptPath }), undefined);
  await writeFile(corruptPath, JSON.stringify({ schema: 'wrong/v0', entries: [] }), 'utf8');
  assert.equal(readEvaluationStore({ path: corruptPath }), undefined);
  await writeFile(corruptPath, ' '.repeat(300 * 1024), 'utf8');
  assert.equal(readEvaluationStore({ path: corruptPath }), undefined);

  // Retention bound caps entries at MAX_EVAL_ENTRIES.
  const boundedPath = join(dir, 'bounded.json');
  const bulk = Array.from({ length: MAX_EVAL_ENTRIES + 10 }, (_, index) => ({
    type: 'host-replay',
    surface: 'task',
    promptSha256: sha(`p-${index}`),
    toolsSha256: sha(`t-${index}`),
    status: 'pass',
    at: 1_737_000_000_000 + index,
  }));
  const written = await writeEvaluationEntries({ path: boundedPath, entries: bulk });
  assert.equal(written.entries.length, MAX_EVAL_ENTRIES);
  assert.equal(readEvaluationStore({ path: boundedPath }).schema, EVAL_EVIDENCE_SCHEMA);
  assert.equal(matchEvaluation({ store: readEvaluationStore({ path: boundedPath }), view: taskView, surface: 'task' }), undefined);
});

test('the deployed worker reads MANOLO_DATA_DIR/eval-evidence.json for Task and Conversation turn evidence and fails closed on drift', { timeout: 120_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-eval-worker-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const taskInput = 'SECRET-EVAL-PROMPT\nfixture:finish';
  const filedAt = Date.now() - 60_000;

  const setup = openTaskStore(new DatabaseSync(join(dir, 'harness.sqlite')));
  let taskId;
  try {
    taskId = setup.create({
      key: 'eval-worker-task', owner, agent: agentId, scope: sessionKey, originTurnId: 'origin-turn',
      title: 'Eval task', input: taskInput, finishRequired: true, now: filedAt, notBefore: filedAt,
    }).id;
  } finally { setup.db.close(); }

  const worker = launch(t, dir);
  const base = await worker.base();
  const db = new DatabaseSync(join(dir, 'harness.sqlite'), { readOnly: true });
  t.after(() => db.close());
  await until(() => db.prepare('SELECT status FROM task_ledger WHERE id=?').get(taskId).status === 'done',
    'the Task finished', 60_000);

  const turn = await converse(base, 'eval-turn-1', 'SECRET-TURN-PROMPT');
  assert.equal(turn.status, 'done');
  assert.equal(turn.evidence.evaluation, undefined, 'unrecorded evaluation starts unmeasured');

  const [, taskDetail] = await json(await call(base, `/v1/tasks/${taskId}?details=1`));
  assert.equal(taskDetail.evidence.evaluation, undefined);

  const taskReq = taskDetail.evidence.requests.at(-1);
  const taskComp = taskDetail.evidence.compositions.find(c => c.id === taskReq.composition);
  const turnReq = turn.evidence.requests.at(-1);
  const turnComp = turn.evidence.compositions.find(c => c.id === turnReq.composition);

  // Record a behavioral evaluation matching the Task's exact composition & model, and a host-replay matching the Turn.
  await recordBehavioralEvaluation({
    dataDir: dir,
    at: 1_737_000_010_000,
    report: {
      schema: 'manolo.behavioral-eval/report/v1',
      status: 'pass',
      model: { provider: taskReq.model.provider, modelId: taskReq.model.modelId, ...(taskReq.model.thinking && { thinkingLevel: taskReq.model.thinking }) },
      profile: 'default',
      baseline: { schema: 'manolo.behavioral-eval/baseline/v1' },
      counts: { pass: 5, fail: 0, unmeasured: 0 },
      scenariosTotal: 5,
      compositions: {
        task: { instructionsSha256: taskComp.prompt.sha256, toolsSha256: taskComp.tools.sha256 },
      },
    },
  });
  await recordHostReplayEvaluation({
    dataDir: dir,
    at: 1_737_000_020_000,
    report: {
      scenario: 'turn-replay',
      networkCalls: 0,
      unrecordedRequests: [],
      unconsumedOutputs: [],
      unaccountedResults: [],
      toolFailures: [],
      counts: { unexpectedFailures: 0 },
      compositions: {
        conversation: { promptSha256: turnComp.prompt.sha256, toolsSha256: turnComp.tools.sha256 },
      },
    },
  });

  const [, taskAfter] = await json(await call(base, `/v1/tasks/${taskId}?details=1`));
  assert.equal(taskAfter.evidence.evaluation?.type, 'behavioral');
  assert.equal(taskAfter.evidence.evaluation?.status, 'pass');
  assert.equal(taskAfter.evidence.evaluation?.scenarios, 5);
  const expectedModel = taskReq.model.thinking
    ? `${taskReq.model.provider}/${taskReq.model.modelId} (thinking ${taskReq.model.thinking})`
    : `${taskReq.model.provider}/${taskReq.model.modelId}`;
  assert.equal(taskAfter.evidence.evaluation?.model, expectedModel);
  const [, plainTaskAfter] = await json(await call(base, `/v1/tasks/${taskId}`));
  assert.deepEqual(plainTaskAfter.evidence.evaluation, taskAfter.evidence.evaluation);
  assert.equal(JSON.stringify(taskAfter.evidence).includes('SECRET-EVAL-PROMPT'), false);

  const [, turnAfter] = await json(await call(base, '/v1/turns/eval-turn-1?evidence=1'));
  assert.equal(turnAfter.evidence.evaluation?.type, 'host-replay');
  assert.equal(turnAfter.evidence.evaluation?.status, 'pass');
  assert.equal(turnAfter.evidence.evaluation?.model, undefined);
  assert.equal(JSON.stringify(turnAfter.evidence).includes('SECRET-TURN-PROMPT'), false);

  // Overwrite store with drifted composition digests: both surfaces fail closed to undefined (Unmeasured).
  await writeFile(join(dir, 'eval-evidence.json'), JSON.stringify({
    schema: EVAL_EVIDENCE_SCHEMA,
    entries: [{
      type: 'behavioral',
      surface: 'task',
      promptSha256: hex('0'),
      toolsSha256: hex('0'),
      status: 'pass',
      model: { provider: taskReq.model.provider, modelId: taskReq.model.modelId },
    }],
  }), 'utf8');
  const [, taskDrifted] = await json(await call(base, `/v1/tasks/${taskId}?details=1`));
  assert.equal(taskDrifted.evidence.evaluation, undefined);
  const [, turnDrifted] = await json(await call(base, '/v1/turns/eval-turn-1?evidence=1'));
  assert.equal(turnDrifted.evidence.evaluation, undefined);
});
