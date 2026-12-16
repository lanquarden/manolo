import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { connectBridge } from '../pilots/infinitary/bridge.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const version = 'offer-a/lifecycle-a';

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
    rounds, roundsOlder: false, sends: 0, acts: 0, past: null, brokenAck: false,
    shown: { id: 'card-1', title: 'Choose a toy color', body: 'Choose a color',
      actions: [{ id: 'blue', label: 'Blue' }], questions: [], version },
    message(you, extra = {}) {
      rounds.unshift({ id: `ask-${++sequence}`, kind: 'message', you, reply: null, ...extra });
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
    if (verb === 'card' && noun === 'show') {
      assert.deepEqual(args, ['card-1', '--full']);
      return home.shown;
    }
    if (verb === 'card' && noun === 'act') {
      assert.deepEqual(args.slice(0, 4), ['card-1', 'blue', '--version', version]);
      home.acts++;
      home.past = { ending: { how: 'chose', by: 'captain', actionId: 'blue', at: 1000 } };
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

test('only the displayed card version and offered button may be sent; an uncertain answer is not replayed', async (t) => {
  const home = await fixture(t);
  const bridge = await home.connect();
  const card = await bridge.card('card-1');
  home.shown = { ...card, version: 'offer-b/lifecycle-a' };
  await assert.rejects(bridge.answer(card.id, card.version, 'blue'), /closed or changed/);
  home.shown = card;
  await assert.rejects(bridge.answer(card.id, card.version, 'green'), /not on the displayed card/);
  assert.equal(home.acts, 0);
  const pressed = await bridge.answer(card.id, card.version, 'blue', ['toy=sample'], { dropAck: true });
  assert.equal(pressed.status, 'uncertain');
  assert.deepEqual(home.calls.at(-1).slice(-3), ['--answer', 'toy=sample', '--json']);
  const reconnected = await home.connect();
  const status = await reconnected.cardStatus(card.id);
  assert.equal(status.ending.actionId, 'blue');
  assert.equal(status.ackRecorded, false);
  assert.equal((await reconnected.answer(card.id, card.version, 'blue')).status, 'already-attempted');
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
