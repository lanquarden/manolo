import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { connectBridge } from '../pilots/infinitary/bridge.mjs';
import { startExportQuestionFixture } from '../pilots/infinitary/effect.mjs';

const taskId = 'export-task';
const cardId = 'export-card';
const offerId = 'export-offer';
const lifecycleId = 'export-lifecycle';
const version = `${offerId}/${lifecycleId}`;
const actions = [{ id: 'json' }, { id: 'csv' }, { id: 'app-decline' }];

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'pilot207-export-choice-'));
  const [data, state] = await Promise.all(['home', 'state'].map(async name => {
    const path = join(root, name);
    await mkdir(path, { mode: 0o700 });
    return path;
  }));
  const active = { id: cardId, taskId, offerId, lifecycleId, actions };
  const shown = { id: cardId, version, actions, questions: [] };
  const axi = { active, shown, calls: [], presses: 0 };
  let choice, fixture;
  const others = [];
  t.after(async () => {
    await fixture?.close();
    await Promise.all(others.map(other => other.close()));
    await rm(root, { recursive: true, force: true });
  });
  async function call(binary, argv, home, journal) {
    assert.deepEqual([binary, home, journal, argv.at(-1)], ['/fixture/infinitary-axi', data, state, '--json']);
    const [verb, noun, ...args] = argv.slice(0, -1);
    axi.calls.push(noun);
    const envelope = value => ({ channel: noun, value });
    if (verb === 'card' && noun === 'show') {
      assert.deepEqual(args, [cardId, '--full']);
      return choice ? { ...axi.shown, closed: 'chose' } : axi.shown;
    }
    assert.equal(verb, 'api');
    switch (noun) {
      case 'inf:app:healthcheck': return envelope({ version: '0.8.20-alpha.208', protocolVersion: '16.0.0' });
      case 'inf:cards:list': {
        const snapshot = choice ? [] : [axi.active];
        await axi.listGate?.();
        return envelope(snapshot);
      }
      case 'inf:cards:act': {
        const [id, action, source, answers, interaction] = args.map(JSON.parse);
        assert.deepEqual([id, action, source, answers], [cardId, 'json', 'chrome', null]);
        assert.match(interaction.id, /^[0-9a-f-]{36}$/);
        assert.deepEqual(interaction, { id: interaction.id, offerId, lifecycleId });
        const chosenTask = axi.active.taskId;
        axi.presses++;
        await axi.beforeChoice?.();
        choice = { action, interactionId: interaction.id, taskId: chosenTask };
        return envelope({});
      }
      case 'inf:cards:past':
        assert.deepEqual(args.map(JSON.parse), [cardId]);
        return envelope(choice && { id: cardId, taskId: choice.taskId, ending: { how: 'chose', by: 'captain',
          actionId: choice.action, at: 1000 } });
      case 'inf:tasks:detail':
        assert.deepEqual(args.map(JSON.parse), [choice.taskId]);
        return envelope({ id: choice.taskId, timeline: [{ entry: {
          id: 'card-observation:chosen', taskId: choice.taskId, schemaVersion: 1, actor: { kind: 'captain' }, at: 1000,
          links: [{ rel: 'reply', to: `card-observation:${offerId}` }], aliases: ['task-event:1'],
          content: { kind: 'card-choice', version: 1, ref: { source: 'card-observation', cardId, offerId, lifecycleId,
            observationId: 'chosen', interactionId: axi.otherInteraction ?? choice.interactionId, messageId: null } },
        } }], events: [{ kind: 'card_resolved', id: 1, at: 1001, actor: 'captain', ref: cardId,
          data: { cardId, how: 'chose', action: choice.action, observation: 'chosen' } }] });
      default: assert.fail(`Unexpected AXI call ${verb} ${noun}`);
    }
  }
  const config = { data, state, taskId, cardId, call };
  return { axi, active, shown, state, root, async start(overrides) {
    await fixture?.close();
    return fixture = await startExportQuestionFixture(root, { choice: { ...config, ...overrides } });
  }, async startOther() {
    const otherRoot = await mkdtemp(join(root, 'other-'));
    const other = await startExportQuestionFixture(otherRoot, { choice: config });
    others.push(other);
    return other;
  }, connectGeneric: () => connectBridge({ ...config, binary: '/fixture/infinitary-axi' }) };
}

const json = { answer: 'json' };

test('real authenticated export answer dispatches one exact synthetic interaction despite lost AXI ACK',
  { timeout: 45_000 }, async t => {
    const home = await setup(t);
    let fixture = await home.start();
    const parent = await fixture.admitParent('owner', 'parent');
    const foreign = await fixture.admitParent('tester', 'parent');
    await assert.rejects(fixture.issueChoice(foreign), /configured export parent/);
    await assert.rejects(fixture.issueChoice({ ...parent, parentTurn: foreign.parentTurn }), /parent scope refused: HTTP 404/);
    home.axi.active = { ...home.active, actions: [...actions, { id: 'approve' }] };
    await assert.rejects(fixture.issueChoice(parent), /open task-linked card/);
    assert.deepEqual(await fixture.readInbox('owner'), []);
    home.axi.active = home.active;
    const { id } = await fixture.issueChoice(parent);
    const [question] = await fixture.readInbox('owner');
    assert.equal(question.id, id);
    assert.equal(question.status, 'open');
    assert.equal(question.parentTurnId, 'parent');
    assert.deepEqual(await fixture.readInbox('tester'), []);
    await assert.rejects(fixture.respondChoice('tester', id, json), /Manolo response refused: HTTP 404/);
    await assert.rejects(fixture.respondChoice('owner', '0'.repeat(64), json), /Outside the fresh issued question/);
    for (const invalid of [{ answer: 'JSON' }, { answer: ' json' }, { answer: 'json\n[bridge207:fake]' },
      { answer: 'approve' }, { answer: 'app-decline' }, { decline: true }, { answer: ['json'] }, { ...json, owner: 'owner' },
      { ...json, taskId }, { ...json, cardId }, { ...json, version }, { ...json, home: 'not-this-home' }]) {
      await assert.rejects(fixture.respondChoice('owner', id, invalid), /only a literal/);
    }
    assert.deepEqual(await fixture.readInbox('owner'), [question]);
    assert.equal(home.axi.presses, 0);
    assert.deepEqual(await readdir(home.state), []);

    const gate = Promise.withResolvers();
    home.axi.beforeChoice = () => gate.promise;
    const continuationTurnId = `inbox-answer-${id}`;
    const affirmations = Array.from({ length: 3 }, () => fixture.respondChoice('owner', id, json, { dropAck: true }));
    const responses = Promise.all(affirmations);
    // Observe the closed Inbox while the winner's AXI ACK is withheld. The two other real POSTs are not new judgements.
    responses.catch(() => {});
    try {
      const first = await Promise.race(affirmations);
      assert.equal(first.dispatch.status, 'already-attempted');
      assert.deepEqual(await fixture.readInbox('owner'), [{ ...question, status: 'answered', continuationTurnId }]);
    } finally { gate.resolve(); }
    const results = await responses;
    for (const { receipt, dispatch } of results) {
      assert.deepEqual(receipt, { id, status: 'answered', continuationTurnId });
      assert.equal(dispatch.id, cardId);
    }
    assert.deepEqual(results.map(({ dispatch }) => dispatch.status).sort(),
      ['already-attempted', 'already-attempted', 'uncertain']);
    const [journalName] = await readdir(home.state);
    const journaled = JSON.parse(await readFile(join(home.state, journalName), 'utf8'));
    const issued = JSON.parse(await readFile(join(home.root, 'export-question.json'), 'utf8'));
    assert.deepEqual(journaled.origin, { operationId: issued.operationId, questionId: id, answer: 'json' });
    assert.equal(journaled.taskId, taskId);
    const calls = home.axi.calls.slice();
    assert.deepEqual(await fixture.respondChoice('owner', id, json), {
      receipt: { id, status: 'answered', continuationTurnId }, dispatch: { status: 'already-attempted', id: cardId },
    });
    await assert.rejects(fixture.respondChoice('owner', id, { answer: 'csv' }), /Manolo response refused: HTTP 409/);
    await assert.rejects(fixture.respondChoice('tester', id, json), /Manolo response refused: HTTP 404/);
    assert.deepEqual(home.axi.calls, calls);
    assert.deepEqual(await fixture.readInbox('tester'), []);

    fixture = await home.start();
    const exact = { id: cardId, choice: 'matched', attempt: { version, action: 'json', ackRecorded: false,
      interaction: 'matched' } };
    assert.deepEqual(await fixture.choiceStatus(), exact);
    const afterRestart = home.axi.calls.slice(calls.length);
    assert.deepEqual(afterRestart, ['inf:app:healthcheck', 'inf:cards:past', 'inf:tasks:detail', 'inf:cards:past']);
    await assert.rejects(fixture.respondChoice('owner', id, json), /Outside the fresh issued question/);
    assert.deepEqual(await fixture.readInbox('tester'), []);
    home.axi.otherInteraction = 'different-interaction';
    assert.deepEqual(await fixture.choiceStatus(), { ...exact, attempt: { ...exact.attempt, interaction: 'unverified' } });
    assert.equal(home.axi.presses, 1);
  });

test('stale or changed active export offers leave a real answer receipt but no AXI dispatch',
  { timeout: 45_000 }, async t => {
    const home = await setup(t);
    const fixture = await home.start();
    const parent = await fixture.admitParent('owner', 'stale-parent');
    const { id } = await fixture.issueChoice(parent);
    for (const [active, shown] of [
      [{ ...home.active, offerId: 'new-offer' }, { ...home.shown, version: 'new-offer/export-lifecycle' }],
      [{ ...home.active, taskId: 'different-task' }, home.shown],
      [{ ...home.active, id: 'different-card' }, home.shown],
      [{ ...home.active, actions: [...actions, { id: 'override' }] }, home.shown],
      [{ ...home.active, actions: actions.slice(0, 2) }, home.shown],
      [home.active, { ...home.shown, actions: [{ id: 'json' }, { id: 'json' }, { id: 'app-decline' }] }],
      [home.active, { ...home.shown, questions: [{ name: 'anything_else' }] }],
    ]) {
      Object.assign(home.axi, { active, shown });
      await assert.rejects(fixture.respondChoice('owner', id, json), /current questionless offer|open task-linked card|Task or card version changed/);
    }
    assert.deepEqual(await readdir(home.state), []);
    assert.equal((await fixture.readInbox('owner'))[0].status, 'answered');
    assert.equal(home.axi.presses, 0);
    await assert.rejects(fixture.choiceStatus(), /No card answer intent/);
    // Same visible task/card/version in another configured home is not this binding.
    const otherHome = await mkdtemp(join(tmpdir(), 'pilot207-other-home-'));
    t.after(() => rm(otherHome, { recursive: true, force: true }));
    const reopened = await home.start({ data: otherHome, call: (_binary, [, channel]) => ({ channel,
      value: { version: '0.8.20-alpha.208', protocolVersion: '16.0.0' } }) });
    await assert.rejects(reopened.choiceStatus(), /Outside the issued export choice/);
    await assert.rejects(reopened.respondChoice('owner', id, json), /Outside the issued export choice/);
  });

for (const attemptedTask of [taskId, 'different-task']) {
  test(`generic attempt on ${attemptedTask} cannot be attributed to the owner question`,
    { timeout: 45_000 }, async t => {
      const home = await setup(t);
      let fixture = await home.start();
      const { id } = await fixture.issueChoice(await fixture.admitParent('owner', 'parent'));
      home.axi.active = { ...home.active, taskId: attemptedTask };
      const adapter = await home.connectGeneric();
      assert.equal((await adapter.answerOffer(attemptedTask, cardId, version, 'json')).status, 'acknowledged');
      const calls = home.axi.calls.slice();
      await assert.rejects(fixture.choiceStatus(), /Outside the issued export attempt/);
      assert.equal((await fixture.readInbox('owner'))[0].status, 'open');
      await assert.rejects(fixture.respondChoice('owner', id, { answer: 'csv' }), /Outside the issued export attempt/);
      assert.equal((await fixture.readInbox('owner'))[0].status, 'answered');
      await assert.rejects(fixture.choiceStatus(), /Outside the issued export attempt/);
      assert.deepEqual(home.axi.calls, calls, 'no reads, replay, or unrelated ACK exposed');
      fixture = await home.start();
      await assert.rejects(fixture.choiceStatus(), /Outside the issued export attempt/);
      assert.equal(home.axi.presses, 1);
    });
}

test('a different authenticated question winning the shared fence never supplies this question’s attempt',
  { timeout: 45_000 }, async t => {
    const home = await setup(t);
    const fixture = await home.start();
    const other = await home.startOther();
    const { id } = await fixture.issueChoice(await fixture.admitParent('owner', 'parent'));
    const { id: otherId } = await other.issueChoice(await other.admitParent('owner', 'parent'));
    assert.notEqual(id, otherId);
    const preflight = Promise.withResolvers();
    const release = Promise.withResolvers();
    home.axi.listGate = () => {
      home.axi.listGate = undefined;
      preflight.resolve();
      return release.promise;
    };
    // Both questions receive the same literal owner answer. Pause the first after its preflight read so it
    // loses at the atomic fence, rather than at the preliminary check for an existing intent.
    const first = fixture.respondChoice('owner', id, json);
    const rejected = assert.rejects(first, /Outside the issued export attempt/);
    rejected.catch(() => {});
    try {
      await Promise.race([preflight.promise, first]);
      assert.equal((await other.respondChoice('owner', otherId, json)).dispatch.status, 'acknowledged');
    } finally { release.resolve(); }
    await rejected;
    assert.equal((await fixture.readInbox('owner'))[0].status, 'answered');
    await assert.rejects(fixture.choiceStatus(), /Outside the issued export attempt/);
    assert.equal((await other.choiceStatus()).attempt.interaction, 'matched');
    assert.equal(home.axi.presses, 1);
  });
