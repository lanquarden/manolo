import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { connectBridge } from '../pilots/infinitary/bridge.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const version = 'offer-a/lifecycle-a';
const taskId = 'task-1';

function recordedChoice({ version: shown = version, action = 'blue', at = 1000, seq = 1 } = {}) {
  const [offerId, lifecycleId] = shown.split('/');
  const observationId = `observation-${seq}`;
  return {
    reading: { actorLabel: 'Captain', text: 'Private timeline words', entry: {
      schemaVersion: 1, id: `card-observation:${observationId}`, taskId, at, actor: { kind: 'captain' },
      // Pinned taskTimeline.ts observationEntry links an action back to its exact offer.
      summary: 'Private summary', quiet: false, links: [{ rel: 'reply', to: `card-observation:${offerId}` }],
      aliases: [`task-event:${taskId}:${seq}`, `task-event:${seq}`],
      content: { kind: 'card-choice', version: 1, ref: { source: 'card-observation', cardId: 'card-1',
        offerId, lifecycleId, observationId, interactionId: `private-interaction-${seq}`, messageId: null } },
    } },
    event: { id: seq, at: at + 1, actor: 'captain', kind: 'card_resolved', ref: 'card-1',
      text: 'Private resolution', feed: false,
      data: { cardId: 'card-1', action, how: 'chose', observation: observationId, answers: ['private'] } },
  };
}

function detail(...choices) {
  return { id: taskId, events: choices.map(({ event }) => event), timeline: choices.map(({ reading }) => reading) };
}

function pastCard(actionId, at) {
  const label = actionId === 'blue' ? 'Blue' : 'Green';
  return { id: 'card-1', taskId, title: 'Choose a toy color', body: 'Choose a color', author: 'firstmate',
    meta: '', actions: [{ id: actionId, label }], answers: [], messages: [],
    ending: { how: 'chose', by: 'captain', actionId, label, at } };
}

// Model the published AXI JSON boundary, not the Infinitary runtime. Tests use
// the real adapter and disk journal, and deliberately discard/reopen adapters.
async function fixture(t) {
  const scratch = await mkdtemp(join(root, '.bridge-test-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const data = join(scratch, 'home');
  const state = join(scratch, 'state');
  await mkdir(data, { mode: 0o700 });
  await mkdir(state, { mode: 0o700 });
  const rounds = [];
  let sequence = 0;
  const home = {
    available: true, release: '0.8.20-alpha.208', calls: [],
    rounds, roundsOlder: false, sends: 0, acts: 0, past: null, detail: null, brokenAck: false,
    opened: [{ id: 'card-1', taskId, offerId: 'offer-a', lifecycleId: 'lifecycle-a', actions: [{ id: 'blue' }] }],
    shown: { id: 'card-1', title: 'Choose a toy color', body: 'Choose a color',
      actions: [{ id: 'blue', label: 'Blue' }], questions: [], version },
    message(you, extra = {}) {
      sequence++;
      rounds.unshift({ id: `ask-${sequence}`, at: 1000 + sequence, kind: 'message', you, reply: null, ...extra });
      return rounds[0];
    },
    async connect() {
      return connectBridge({ data, state, binary: '/fixture/infinitary-axi', call });
    },
  };
  async function call(binary, argv, dir, journal) {
    assert.equal(binary, '/fixture/infinitary-axi');
    assert.equal(dir, data);
    assert.equal(journal, state);
    assert.equal(argv.at(-1), '--json');
    const [verb, noun, ...args] = argv.slice(0, -1);
    home.calls.push(argv);
    if (!home.available) throw new Error('disconnected');
    const envelope = (value) => ({ channel: noun, value });
    if (verb === 'api' && noun === 'inf:app:healthcheck') {
      return envelope({ version: home.release, protocolVersion: '16.0.0' });
    }
    if (verb === 'api' && noun === 'inf:converse') {
      assert.equal(args.length, 1);
      home.sends++;
      home.message(JSON.parse(args[0]), { through: 'command' });
      if (home.brokenAck) throw new Error('timeout after acceptance');
      return envelope({ ok: true });
    }
    if (verb === 'api' && noun === 'inf:conversation:thread') {
      assert.deepEqual(args.map(JSON.parse), [{ limit: 30 }]);
      return envelope({ rounds: rounds.slice(0, 30), more: home.roundsOlder });
    }
    if (verb === 'api' && noun === 'inf:cards:past') {
      assert.deepEqual(args, ['"card-1"']);
      return envelope(home.past);
    }
    if (verb === 'api' && noun === 'inf:tasks:detail') {
      assert.deepEqual(args, ['"task-1"']);
      // The response can arrive as another client changes the card.
      const snapshot = structuredClone(home.detail);
      home.afterDetail?.();
      return envelope(snapshot);
    }
    if (verb === 'api' && noun === 'inf:cards:list') {
      assert.deepEqual(args, []);
      return envelope(home.opened);
    }
    if (verb === 'card' && noun === 'show') {
      assert.deepEqual(args, ['card-1', '--full']);
      const shown = home.shown;
      await home.showGate?.();
      return shown;
    }
    if (verb === 'api' && noun === 'inf:cards:act') {
      const [id, action, source, answers, submission] = args.map(JSON.parse);
      assert.equal(args.length, 5);
      assert.deepEqual([id, action, source, answers], ['card-1', 'blue', 'chrome', null]);
      assert.match(submission.id, /^[0-9a-f-]{36}$/);
      assert.deepEqual(submission, { id: submission.id, offerId: 'offer-a', lifecycleId: 'lifecycle-a' });
      const hash = createHash('sha256').update(id).digest('hex');
      const saved = JSON.parse(await readFile(join(journal, `card-${hash}.json`), 'utf8'));
      assert.deepEqual(saved, { home: data, taskId, version, action, submissionId: submission.id });
      home.acts++;
      if (home.directResponse) return envelope(home.directResponse.value);
      home.past = pastCard(action, 1000);
      home.detail = detail(recordedChoice());
      home.detail.timeline[0].entry.content.ref.interactionId = submission.id;
      return envelope({});
    }
    if (verb === 'card' && noun === 'act') {
      assert.deepEqual(args, ['card-1', 'blue', '--version', version]);
      home.acts++;
      home.past = pastCard('blue', 1000);
      home.detail = detail(recordedChoice());
      home.shown = { ...home.shown, version: undefined, closed: 'chose' };
      return { card: 'card-1', pressed: 'Blue' };
    }
    assert.fail(`Unexpected AXI call ${verb} ${noun}`);
  }
  return home;
}

test('lost send acknowledgement, disconnect, newer messages, and native continuation do not resend', async (t) => {
  const home = await fixture(t);
  const bridge = await home.connect();
  assert.deepEqual(await bridge.send('trial-1', 'What is the toy code?', { dropAck: true }),
    { status: 'uncertain', id: 'trial-1' });
  const original = home.rounds[0];
  home.available = false;
  await assert.rejects(home.connect(), /AXI api did not return JSON success/);
  home.available = true;
  const reconnected = await home.connect();
  assert.equal((await reconnected.status('trial-1')).status, 'awaiting-reply');
  home.message('What is the toy code?', { reply: { text: 'wrong round' } });
  original.reply = { text: 'The code is blue' };
  const reply = await reconnected.status('trial-1');
  assert.equal(reply.status, 'reply-observed');
  assert.equal(reply.round.id, original.id);
  assert.equal(reply.round.reply.text, 'The code is blue');
  assert.equal(reply.ackRecorded, false);
  home.message(`Continue ${reply.nativeMarker}`, { through: 'command' });
  assert.equal((await reconnected.status('trial-1')).continuation.status, 'not-observed');
  const native = home.message(`Continue ${reply.nativeMarker}`, { reply: { text: 'Blue, continued' } });
  assert.deepEqual((await reconnected.status('trial-1')).continuation,
    { status: 'observed', id: native.id, reply: native.reply });
  assert.equal((await reconnected.send('trial-1', 'Do not resend')).status, 'already-attempted');
  assert.equal(home.sends, 1);
});

test('a transport failure after accepting a send fences concurrent attempts; duplicate markers are ambiguous', async (t) => {
  const home = await fixture(t);
  const bridge = await home.connect();
  home.brokenAck = true;
  const results = await Promise.all([bridge.send('trial-2', 'One message'), bridge.send('trial-2', 'One message')]);
  assert.deepEqual(results.map((result) => result.status).sort(), ['already-attempted', 'uncertain']);
  assert.equal(home.sends, 1);
  const original = home.rounds[0];
  home.message(original.you, { through: 'command' });
  assert.equal((await bridge.status('trial-2')).status, 'ambiguous');
  home.rounds.length = 0;
  home.roundsOlder = true;
  const missing = await bridge.status('trial-2');
  assert.equal(missing.status, 'not-observed');
  assert.equal(missing.olderRounds, true);
  assert.equal(home.sends, 1);
});

test('records transport ACK separately from a queued receipt, a problem, or a withdrawn turn', async (t) => {
  const home = await fixture(t);
  const bridge = await home.connect();
  assert.equal((await bridge.send('trial-3', 'Make no external changes')).status, 'acknowledged');
  const round = home.rounds[0];
  round.reply = { text: 'Queued', eligibility: 'queued' };
  assert.equal((await bridge.status('trial-3')).status, 'queued');
  round.reply = { text: 'Provider missing', problem: true };
  const outcome = await bridge.status('trial-3');
  assert.equal(outcome.status, 'problem');
  assert.equal(outcome.ackRecorded, true);
  round.takenBack = true;
  assert.equal((await bridge.status('trial-3')).status, 'withdrawn');
});

test('malformed AXI evidence cannot correlate either the command reply or native continuation', async (t) => {
  const home = await fixture(t);
  const bridge = await home.connect();
  await bridge.send('trial-malformed', 'Hello');
  const command = home.rounds[0];
  command.reply = { text: 'Command reply' };
  const { nativeMarker } = await bridge.status('trial-malformed');
  const native = home.message(`Continue ${nativeMarker}`, { reply: { text: 'Native reply' } });
  assert.equal((await bridge.status('trial-malformed')).continuation.status, 'observed');
  for (const round of [command, native]) {
    for (const [field, invalid] of [['id', undefined], ['at', undefined], ['at', '1000'],
      ['reply', undefined], ['reply', {}], ['reply', { text: 10 }]]) {
      const valid = round[field];
      round[field] = invalid;
      await assert.rejects(bridge.status('trial-malformed'), /Malformed conversation evidence/, `${round.id}: ${field}`);
      round[field] = valid;
    }
  }
  assert.equal((await bridge.status('trial-malformed')).round.reply.text, 'Command reply');
  assert.equal(home.sends, 1);
});

test('only the displayed card version, offered button and known questions may be sent', async (t) => {
  const home = await fixture(t);
  const bridge = await home.connect();
  const card = await bridge.card('card-1');
  home.shown = { ...card, version: 'offer-b/lifecycle-a' };
  await assert.rejects(bridge.answer(card.id, card.version, 'blue'), /closed or changed/);
  home.shown = card;
  await assert.rejects(bridge.answer(card.id, card.version, 'green'), /not on the displayed card/);
  await assert.rejects(bridge.answer(card.id, card.version, 'blue', ['toy=sample']), /asks no question toy/);
  assert.equal(home.calls.some(([verb, noun]) => verb === 'card' && noun === 'act'), false);
  assert.equal(home.acts, 0);
  // An invalid answer creates no intent. The actual questionless card can still be pressed.
  const pressed = await bridge.answer(card.id, card.version, 'blue', [], { dropAck: true });
  assert.equal(pressed.status, 'uncertain');
  assert.equal(home.acts, 1);
});

test('a lost ACK stays separate from a matching choice, and a reused card ID cannot settle the attempt', async (t) => {
  const home = await fixture(t);
  const bridge = await home.connect();
  assert.equal((await bridge.answer('card-1', version, 'blue', [], { dropAck: true })).status, 'uncertain');
  const reconnected = await home.connect();
  assert.deepEqual(await reconnected.cardStatus('card-1', taskId), {
    id: 'card-1', attempt: { version, action: 'blue', ackRecorded: false }, choice: 'matched',
  });
  assert.equal((await reconnected.cardStatus('card-1')).choice, 'unverified', 'requires a pre-click task ID');
  for (const nextAction of ['green', 'blue']) {
    const later = recordedChoice({ version: 'offer-b/lifecycle-b', action: nextAction, at: 2000, seq: 2 });
    home.past = pastCard(nextAction, 2000);
    home.detail = detail(recordedChoice(), later);
    assert.equal((await reconnected.cardStatus('card-1', taskId)).choice, 'unverified');
    home.detail = detail(later);
    assert.equal((await reconnected.cardStatus('card-1', taskId)).choice, 'mismatch');
  }
  home.past = null;
  assert.equal((await reconnected.cardStatus('card-1', taskId)).choice, 'unverified');
  assert.equal((await reconnected.answer('card-1', version, 'blue')).status, 'already-attempted');
  assert.equal(home.acts, 1);
});

test('native reconciliation uses the pre-click tuple and performs only reads, without a journaled action', async (t) => {
  const home = await fixture(t);
  const bridge = await home.connect();
  const preClick = await bridge.cardOffer('card-1', 'blue');
  assert.deepEqual(preClick, { taskId, id: 'card-1', version, action: 'blue' });
  await assert.rejects(bridge.cardStatus('card-1', taskId), /No card answer intent/);
  home.past = pastCard('blue', 1000);
  const unrelated = recordedChoice({ seq: 2 });
  unrelated.reading.entry.content.ref.cardId = unrelated.event.data.cardId = unrelated.event.ref = 'other-card';
  home.detail = detail(recordedChoice(), unrelated);
  const compare = (task = preClick.taskId, shown = preClick.version, action = preClick.action) =>
    bridge.cardChoice(task, preClick.id, shown, action);
  assert.deepEqual(await compare(), { choice: 'matched' });
  assert.deepEqual(await compare(taskId, 'older-offer/lifecycle-a'), { choice: 'mismatch' });
  assert.deepEqual(await compare(taskId, version, 'green'), { choice: 'mismatch' });
  assert.deepEqual(await compare('other-task'), { choice: 'unverified' });
  assert.deepEqual(new Set(home.calls.map(([verb, channel]) => `${verb} ${channel}`)), new Set([
    'api inf:app:healthcheck', 'api inf:cards:list', 'api inf:cards:past', 'api inf:tasks:detail',
  ]));
});

test('missing, malformed or conflicting choice evidence fails closed', async (t) => {
  const home = await fixture(t);
  const bridge = await home.connect();
  const compare = () => bridge.cardChoice(taskId, 'card-1', version, 'blue');
  const missingOrBad = [
    (d, p) => { delete p.taskId; },
    (d, p) => { p.ending.by = 'host'; },
    (d, p) => { p.ending.at++; },
    (d, p) => { p.ending.actionId = 'green'; },
    (d, p) => { p.ending.how = 'dismissed'; },
    (d) => { delete d.timeline; },
    (d) => { d.timeline = [d.timeline[0].entry]; }, // not the published TimelineReading wrapper
    (d) => { d.id = 'other-task'; },
    (d) => { d.timeline[0].entry.taskId = 'other-task'; },
    (d) => { d.timeline[0].entry.content.ref.offerId = null; },
    (d) => { d.timeline[0].entry.content.ref.lifecycleId = ''; },
    (d) => { d.timeline[0].entry.actor = { kind: 'frame' }; },
    (d) => { d.timeline[0].entry.aliases = []; },
    (d) => { d.timeline[0].entry.links = []; },
    (d) => { d.timeline[0].entry.links[0].to = 'card-observation:another-offer'; },
    (d) => { d.timeline[0].entry.links.push({ rel: 'reply', to: 'card-observation:another-offer' }); },
    (d) => {
      const exit = recordedChoice({ seq: 2 }).reading;
      exit.entry.content.kind = 'card-exit';
      exit.entry.content.ref.interactionId = null;
      d.timeline.push(exit);
    },
    (d) => { d.events = []; },
    (d) => { d.events[0].data.observation = 'other-observation'; },
    (d) => { delete d.events[0].data.action; },
    (d) => { delete d.events[0].data.how; },
    (d) => { d.events.push({ ...d.events[0], id: 2 }); },
  ];
  for (const damage of missingOrBad) {
    home.past = pastCard('blue', 1000);
    home.detail = detail(recordedChoice());
    damage(home.detail, home.past);
    assert.deepEqual(await compare(), { choice: 'unverified' }, String(damage));
  }
  delete home.opened[0].taskId;
  await assert.rejects(bridge.cardOffer('card-1', 'blue'), /one open task-linked card/);
  assert.equal(home.acts, 0);
});

test('all retained task-event aliases must agree with the joined task and resolution', async (t) => {
  const home = await fixture(t);
  const bridge = await home.connect();
  home.past = pastCard('blue', 1000);
  home.detail = detail(recordedChoice());
  const entry = home.detail.timeline[0].entry;
  const aliases = entry.aliases;
  const compare = () => bridge.cardChoice(taskId, 'card-1', version, 'blue');
  assert.deepEqual(await compare(), { choice: 'matched' });
  for (const alias of ['task-event:2222', 'task-event:other:1', `task-event:${taskId}:2`,
    'task-event:01', `task-event:${taskId}:`, 'task-event:', 'task-event']) {
    entry.aliases = [...aliases, alias];
    assert.deepEqual(await compare(), { choice: 'unverified' }, alias);
  }
  entry.aliases = ['task-event:1'];
  assert.deepEqual(await compare(), { choice: 'matched' });
});

test('concurrent choices are not attributed, and reconciliation fails closed on a reopen during the read', async (t) => {
  const home = await fixture(t);
  const bridge = await home.connect();
  home.past = pastCard('blue', 1000);
  const compare = () => bridge.cardChoice(taskId, 'card-1', version, 'blue');
  // Same version, action and time from distinct interactions: no latest-wins shortcut.
  home.detail = detail(recordedChoice(), recordedChoice({ seq: 2 }));
  assert.deepEqual(await compare(), { choice: 'unverified' });
  const reopened = recordedChoice({ version: 'offer-b/lifecycle-b', seq: 2 }).reading;
  reopened.entry.content.kind = 'card-offer';
  reopened.entry.content.ref.interactionId = null;
  home.detail = detail(recordedChoice());
  home.detail.timeline.push(reopened);
  assert.deepEqual(await compare(), { choice: 'unverified' });
  home.detail = detail(recordedChoice());
  home.afterDetail = () => { home.past = null; };
  assert.deepEqual(await compare(), { choice: 'unverified' });
  assert.equal(home.acts, 0);
});

test('direct offer lost ACK binds only the logged interaction on the exact captain choice', async (t) => {
  const home = await fixture(t);
  const bridge = await home.connect();
  assert.deepEqual(await bridge.answerOffer(taskId, 'card-1', version, 'blue', { dropAck: true }),
    { status: 'uncertain', id: 'card-1' });
  assert.equal(home.acts, 1);
  const reconnected = await home.connect();
  const status = (task) => reconnected.cardStatus('card-1', task);
  assert.deepEqual(await status(), {
    id: 'card-1', choice: 'matched', attempt: { version, action: 'blue', ackRecorded: false, interaction: 'matched' },
  });
  assert.equal((await status('other-task')).attempt.interaction, 'unverified');
  const entry = home.detail.timeline[0].entry;
  const ref = entry.content.ref;
  const interactionId = ref.interactionId;
  ref.interactionId = 'distinct-captain-interaction';
  assert.deepEqual(await status(taskId), {
    id: 'card-1', choice: 'matched', attempt: { version, action: 'blue', ackRecorded: false, interaction: 'unverified' },
  });
  ref.interactionId = null;
  assert.equal((await status()).choice, 'unverified');
  ref.interactionId = interactionId;
  ref.offerId = 'offer-b';
  entry.links[0].to = 'card-observation:offer-b';
  const stale = await status();
  assert.equal(stale.choice, 'mismatch');
  assert.equal(stale.attempt.interaction, 'unverified');
  ref.offerId = 'offer-a';
  entry.links[0].to = 'card-observation:offer-a';
  for (const [object, key] of [[entry.actor, 'kind'], [home.detail.events[0], 'actor'], [home.past.ending, 'by']]) {
    object[key] = 'host';
    const foreign = await status();
    assert.equal(foreign.choice, 'unverified');
    assert.equal(foreign.attempt.interaction, 'unverified');
    object[key] = 'captain';
  }
  assert.equal((await reconnected.answer('card-1', version, 'blue')).status, 'already-attempted');
  assert.equal((await reconnected.answerOffer(taskId, 'card-1', version, 'blue')).status, 'already-attempted');
  assert.equal(home.acts, 1);
});

test('direct offer requires a unique open, matching questionless tuple before journaling', async (t) => {
  const home = await fixture(t);
  const bridge = await home.connect();
  const answer = () => bridge.answerOffer(taskId, 'card-1', version, 'blue');
  for (const questions of [undefined, [{ name: 'toy' }]]) {
    home.shown.questions = questions;
    await assert.rejects(answer(), /questionless/);
  }
  home.shown.questions = [];
  home.opened[0].taskId = 'other-task';
  await assert.rejects(answer(), /Task or card version changed/);
  home.opened[0].taskId = taskId;
  home.opened[0].offerId = 'offer-b';
  await assert.rejects(answer(), /Task or card version changed/);
  home.opened[0].offerId = 'offer-a';
  home.opened[0].actions.push({ id: 'blue' });
  await assert.rejects(answer(), /one open task-linked card/);
  home.opened[0].actions.pop();
  assert.equal(home.acts, 0);
  await assert.rejects(bridge.cardStatus('card-1'), /No card answer intent/);
  assert.equal((await answer()).status, 'acknowledged');
  assert.equal((await bridge.cardStatus('card-1')).attempt.ackRecorded, true);
  assert.equal(home.acts, 1);
});

test('refused or unknown direct responses never mark an ACK or permit replay', async (t) => {
  for (const value of [{ refusal: 'private refusal' }, null, [], { unexpected: true }]) {
    const home = await fixture(t);
    const bridge = await home.connect();
    home.directResponse = { value };
    assert.deepEqual(await bridge.answerOffer(taskId, 'card-1', version, 'blue'),
      { status: 'uncertain', id: 'card-1' });
    assert.deepEqual(await bridge.cardStatus('card-1'), {
      id: 'card-1', choice: 'unverified', attempt: { version, action: 'blue', ackRecorded: false, interaction: 'unverified' },
    });
    assert.equal((await bridge.answerOffer(taskId, 'card-1', version, 'blue')).status, 'already-attempted');
    assert.equal(home.acts, 1);
  }
});

test('an empty direct ACK without a retained choice is transport evidence only', async (t) => {
  const home = await fixture(t);
  const bridge = await home.connect();
  home.directResponse = { value: {} };
  assert.equal((await bridge.answerOffer(taskId, 'card-1', version, 'blue')).status, 'acknowledged');
  assert.deepEqual(await bridge.cardStatus('card-1'), {
    id: 'card-1', choice: 'unverified', attempt: { version, action: 'blue', ackRecorded: true, interaction: 'unverified' },
  });
});

test('legacy and direct writes racing across adapter instances share one card fence', async (t) => {
  const home = await fixture(t);
  const [legacy, direct] = await Promise.all([home.connect(), home.connect()]);
  let arrivals = 0;
  const { promise, resolve } = Promise.withResolvers();
  home.showGate = () => {
    if (++arrivals === 2) resolve();
    return promise;
  };
  const results = await Promise.all([
    legacy.answer('card-1', version, 'blue'), direct.answerOffer(taskId, 'card-1', version, 'blue'),
  ]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ['acknowledged', 'already-attempted']);
  assert.equal(home.acts, 1);
});

test('refuses another app version and invalid or excessive input without a write', async (t) => {
  const home = await fixture(t);
  home.release = '0.8.20-alpha.207';
  await assert.rejects(home.connect(), /Expected Infinitary/);
  home.release = '0.8.20-alpha.208';
  const bridge = await home.connect();
  await assert.rejects(bridge.send('trial', 'é'.repeat(1001)), /2000 UTF-8 bytes/);
  await assert.rejects(bridge.send('trial', ' /feedback'), /Slash commands/);
  await assert.rejects(bridge.send('../trial', 'Hello'), /Invalid operation ID/);
  await assert.rejects(bridge.answer('card-1', 'missing', 'blue'), /displayed offer\/lifecycle/);
  assert.equal(home.sends + home.acts, 0);
});
