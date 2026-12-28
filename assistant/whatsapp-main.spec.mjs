import assert from 'node:assert/strict';
import test from 'node:test';
import { checkValue, Workspace } from '@earendil-works/pi-roam/v1';
import { Gives, OwnerAccess } from '@earendil-works/pi-roam/v1/server';
import { Project } from '@earendil-works/pi-roam/v1/coding';
import {
  ControlAnswer,
  ConversationChoice,
  ServerInput,
  ROOT_MAIN,
  SessionControl,
  SessionWorkspace,
} from '@earendil-works/pi-roam/v1/sessions';
import { Board } from './plugin/board.ts';
import { Coordinator } from './plugin/coordinator.ts';
import { submitWhatsAppMain } from './plugin/whatsapp-main.ts';

function fixture(t) {
  const board = new Board(':memory:');
  t.after(() => board.close());
  board.reserve('local');
  board.finish('local', { workspace: 'private', session: 'bound', configured: true });
  const options = { owner: 'local', requestId: 'a'.repeat(64), text: 'hello', current: () => true };
  const place = (workspace, kind) => ({ workspace, kind, present: true, private: true, parent: 'private' });
  const project = place('private', Project.name),
    main = place('bound', SessionWorkspace.name);
  const summary = { run: 'idle', busy: 0, answeredAt: 0, main: ROOT_MAIN };
  const grant = { depth: 0, kind: Coordinator.name, ticks: ['coordinate'] };
  const choice = { model: { value: {} }, archived: { value: false } };
  const access = { owner: { value: true } };
  const sent = [];
  const control = {
    async send(input) {
      sent.push(input);
    },
    async answer(query) {
      assert.equal(query.conversation, ROOT_MAIN);
      return { state: 'idle', answers: [{ author: sent[0].author, text: 'reply', at: 1 }] };
    },
  };
  const activity = { watch: async () => ({ value: { summary }, stop: async () => {} }) };
  const refs = new Map([
    [OwnerAccess, access],
    [Gives, { answers: { value: { here: grant } } }],
    [ConversationChoice, choice],
    [SessionControl, control],
  ]);
  const root = {
    principal: { kind: 'server' },
    value() {},
    async get(type, args) {
      if (type === SessionControl || type === ConversationChoice) assert.equal(args.session, 'bound');
      if (type === OwnerAccess) assert.equal(args.callerKey, 'person:local');
      if (type === Gives) assert.deepEqual(args, { workspace: 'bound', callerKey: 'worker:bound' });
      const ref =
        type === Workspace
          ? { info: { value: { private: project, bound: main }[args.workspace] }, activity }
          : refs.get(type);
      assert.ok(ref);
      ref.state = { value: { kind: 'live' } };
      return ref;
    },
  };
  const run = () => submitWhatsAppMain(root, board, options);
  return { run, root, board, options, project, main, summary, grant, choice, access, control, sent };
}

test('only the configured owner main receives a plugin input; unrelated answers are not released', async (t) => {
  const f = fixture(t);
  const answer = f.control.answer;
  f.control.answer = async (query) => {
    const result = await answer(query);
    result.answers.unshift({ author: { kind: 'person', person: 'local' }, text: 'private' });
    return result;
  };
  assert.equal(await f.run(), 'reply');
  assert.equal(f.sent.length, 1);
  const [input] = f.sent;
  assert.equal(input.conversation, ROOT_MAIN);
  assert.equal(input.author.kind, 'plugin');
  assert.equal(input.author.plugin, 'manolo.assistant');
  assert.match(input.author.name, /^WhatsApp /);
  assert.match(input.text, /hello/);
  assert.equal(input.whenBusy, 'followUp');
});

test('fail closed before send on missing binding, revoked access, moved, shared, busy or non-main targets', async (t) => {
  for (const change of [
    (f) => (f.root.principal.kind = 'person'),
    (f) => (f.board.read = () => ({ state: 'new' })),
    (f) => (f.access.owner.value = false),
    (f) => (f.options.current = () => false),
    (f) => (f.project.private = false),
    (f) => (f.main.private = false),
    (f) => (f.main.parent = 'other'),
    (f) => (f.grant.depth = 1),
    (f) => (f.grant.ticks = []),
    (f) => (f.summary.main = '2'),
    (f) => (f.summary.busy = 1),
    (f) => (f.choice.archived.value = true),
    (f) => (f.options.requestId = 'unsafe'),
    (f) => (f.options.text = ' '),
  ]) {
    const f = fixture(t);
    change(f);
    await assert.rejects(f.run());
    assert.equal(f.sent.length, 0);
  }
});

test('reject stale, ambiguous, intervening and revoked replies without another submission', async (t) => {
  for (const change of [
    (f, a) => (a[0].author = { ...a[0].author, plugin: 'other' }),
    (f, a) => (a[0].author = { ...a[0].author, name: 'WhatsApp stale' }),
    (f, a) => a.push(a[0]),
    (f, a) => a.push({ author: null, text: 'private' }),
    (f, a) => (a[0].text = 'x'.repeat(4097)),
    (f) => (f.main.private = false),
    (f) => (f.access.owner.value = false),
    (f) => (f.choice.state.value.kind = 'ended'),
    (f) => (f.board.read = () => ({ state: 'ready', session: 'other', workspace: 'private' })),
    (f) => (f.options.current = () => false),
  ]) {
    const f = fixture(t);
    const answer = f.control.answer;
    f.control.answer = async (query) => {
      const result = await answer(query);
      change(f, result.answers);
      return result;
    };
    await assert.rejects(f.run());
    assert.equal(f.sent.length, 1);
  }
});

test('one in-flight turn per session, including during reference acquisition', async (t) => {
  const f = fixture(t);
  const first = f.run();
  await assert.rejects(f.run());
  assert.equal(await first, 'reply');
  assert.equal(f.sent.length, 1);
});

test('Roam wire schemas accept the input and answer; a duplicate receipt cannot release an earlier answer', async (t) => {
  const f = fixture(t);
  assert.equal(await f.run(), 'reply');
  assert.ok(!checkValue(ServerInput, f.sent[0]));
  assert.ok(!checkValue(ControlAnswer, await f.control.answer({ conversation: ROOT_MAIN })));
  await assert.rejects(f.run()); // simulate worker deduplication: same answer, no new turn
  assert.equal(f.sent[0].requestId, f.sent[1].requestId);
  assert.notEqual(f.sent[0].author.name, f.sent[1].author.name);
});

test('revocation while acquiring the worker or polling a working turn blocks release', async (t) => {
  const f = fixture(t);
  const get = f.root.get;
  f.root.get = async (...args) => {
    const ref = await get(...args);
    if (args[0] === SessionControl) f.access.owner.value = false;
    return ref;
  };
  await assert.rejects(f.run());
  assert.equal(f.sent.length, 0);
  f.root.get = get;
  f.access.owner.value = true;
  const cancel = new AbortController();
  f.root.abortSignal = cancel.signal;
  f.control.answer = async () => {
    cancel.abort();
    return { state: 'working', answers: [] };
  };
  await assert.rejects(f.run());
  assert.equal(f.sent.length, 1);
});
