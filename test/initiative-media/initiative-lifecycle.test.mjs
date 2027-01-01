// One in-memory turn, no adapter, durable claim, worker, model or external codec.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createMediaFixture, deliverReply, deriveRefs, runMediaTurn, sameRefs } from './initiative-media.mjs';
import { createFakeClock, syntheticOggOpus, syntheticPng } from './initiative-media-fixtures.mjs';
import { createPresence, createPresenceTransport, PRESENCE_MAX_MS, PRESENCE_REFRESH_MS } from './initiative-presence.mjs';

const scope = { home: 'a', binding: 'b', generation: 1, audience: 'c', thread: 'd', event: 'e', initiative: 'f' };
const refsFor = home => deriveRefs(Buffer.alloc(32, 7), { ...scope, home });
const origin = refsFor('a');
const other = refsFor('other');

// Keep this coordinator private to the trial. A single terminal latch fences
// late continuations, including an acknowledgement after interruption.
function trial({ voice = false, synthesisFails = false, ttl = PRESENCE_MAX_MS, duplicate = false } = {}) {
  const clock = createFakeClock();
  const events = [], sent = [];
  const pending = Promise.withResolvers(), entered = Promise.withResolvers();
  const ack = Promise.withResolvers(), handed = Promise.withResolvers();
  let terminal, deadline, started = false, consent = true, speech = true, attempted = false;
  const gates = {
    enabled: true, synthetic: true, isolated: true,
    authorize: ({ refs }) => !terminal && sameRefs(refs, origin),
    consent: () => consent,
  };
  const media = createMediaFixture({ ...gates, now: clock.now });
  const platform = 'whatsapp'; // indicator vocabulary only
  const transport = createPresenceTransport({ platform, send(event) { events.push(event); return true; } });
  const presence = createPresence({
    ...gates, transport, clock,
    consent: context => gates.consent(context) && (context.kind !== 'recording' || speech),
  });
  function stop(reason, refs = origin) {
    if (!sameRefs(refs, origin) || terminal) return false;
    terminal = attempted && reason !== 'delivered' ? 'uncertain' : reason;
    clock.clearTimeout(deadline);
    if (reason === 'revoked') presence.revoke(origin);
    else if (reason === 'delivered') presence.deliver(origin);
    else if (reason === 'cancelled') presence.cancel(origin);
    else presence.fail(origin);
    media.close();
    return true;
  }
  async function run({ refs = origin, mode = 'reply' } = {}) {
    if (started || terminal || mode !== 'reply' || !sameRefs(refs, origin)) return 'ignored';
    started = true;
    // Bound the entire turn, not just time spent inside the model.
    deadline = clock.setTimeout(() => stop('expired'), Math.min(ttl, PRESENCE_MAX_MS));
    try {
      const turn = await runMediaTurn({
        media, refs: origin, platform, provenance: { adapter: platform, source: 'synthetic' },
        claim: () => duplicate ? null : 'synthetic-ticket', inputTtlMs: ttl,
        fetchAttachment: () => voice
          ? { type: 'audio', ptt: true, mime: 'audio/ogg', bytes: syntheticOggOpus() }
          : { type: 'image', mime: 'image/png', bytes: syntheticPng(), caption: 'Support request' },
        codec: {
          modelInput: () => 'synthetic request',
          synthesize: async () => {
            presence.start({ refs: origin, kind: 'recording' });
            entered.resolve();
            await pending.promise;
            if (synthesisFails) throw Error('Synthetic conversion failure');
            return { voice: syntheticOggOpus().toString('base64') };
          },
        },
        allowVoice: () => speech,
        model: async () => {
          // Only after claim, validation, live read and reply authorization.
          if (voice) return 'Accessible answer';
          presence.start({ refs: origin, kind: 'typing' });
          entered.resolve();
          await pending.promise;
          return { text: 'Support answer', artifact: { kind: 'image', mime: 'image/png', bytes: syntheticPng() } };
        },
      });
      if (turn.status === 'duplicate') stop('duplicate');
      else {
        await deliverReply({ media, refs: origin, platform, reply: turn.reply, send(payload) {
          if (voice && payload.kind === 'text') presence.cancel(origin);
          attempted = true;
          sent.push(payload);
          handed.resolve(presence.status(origin));
          return ack.promise;
        } });
        stop('delivered');
      }
    } catch (error) {
      if (error?.message !== 'Media request rejected') throw error;
      stop('failed');
    }
    finally { media.close(); }
    return terminal;
  }
  return {
    run, events, sent, clock, entered: entered.promise, handed: handed.promise,
    resume: pending.resolve, acknowledge: ack.resolve, interrupt: () => stop('interrupted'),
    cancel: refs => stop('cancelled', refs), revoke() { consent = false; stop('revoked'); },
    withdrawVoice() {
      speech = false;
      if (presence.status(origin).kind === 'recording') presence.cancel(origin);
    },
    clean() {
      assert.equal(media.stats().retainedBytes, 0);
      assert.equal(presence.activeCount(), 0);
      assert.deepEqual(clock.pending(), []);
      for (const event of events) {
        assert.deepEqual(event.refs, origin);
        assert.deepEqual(Object.keys(event).sort(), ['action','indicator','kind','platform','refs']);
      }
    },
  };
}

const indicators = t => t.events.map(e => e.indicator);

test('only the claimed home signals; a foreign cancel cannot stop an inline screenshot answer', async () => {
  const t = trial();
  assert.equal(await t.run({ refs: other }), 'ignored');
  assert.equal(await t.run({ mode: 'listen' }), 'ignored');
  assert.deepEqual(t.events, []);
  const done = t.run();
  await t.entered;
  assert.equal(t.cancel(other), false);
  t.clock.advance(PRESENCE_REFRESH_MS);
  t.resume();
  await t.handed;
  assert.deepEqual(indicators(t), ['composing','composing']);
  assert.deepEqual(t.sent[0].bytes, syntheticPng());
  t.acknowledge(true);
  assert.equal(await done, 'delivered');
  assert.deepEqual(indicators(t), ['composing','composing','paused']);
  t.clean();
  const duplicate = trial({ duplicate: true });
  assert.equal(await duplicate.run(), 'duplicate');
  assert.deepEqual(duplicate.events, []);
  duplicate.clean();
});

for (const reason of ['cancelled', 'expired', 'revoked']) {
  test(reason + ' while preparing a reply clears activity and fences late media', async () => {
    const t = trial({ voice: reason === 'revoked', ttl: 1000 });
    const done = t.run();
    await t.entered;
    if (reason === 'cancelled') t.cancel(origin);
    if (reason === 'expired') t.clock.advance(1000);
    if (reason === 'revoked') t.revoke();
    t.clean();
    t.clock.advance(PRESENCE_MAX_MS);
    t.resume();
    assert.equal(await done, reason);
    assert.deepEqual(t.sent, []);
    assert.deepEqual(indicators(t), [reason === 'revoked' ? 'recording' : 'composing','paused']);
    t.clean();
  });
}

test('speech-only withdrawal clears recording before accessible text handoff', async () => {
  const t = trial({ voice: true });
  const done = t.run();
  await t.entered;
  t.withdrawVoice();
  assert.deepEqual(indicators(t), ['recording','paused']);
  t.clock.advance(2 * PRESENCE_REFRESH_MS);
  assert.deepEqual(indicators(t), ['recording','paused']);
  assert.deepEqual(t.sent, []);
  t.resume();
  await t.handed;
  assert.deepEqual(indicators(t), ['recording','paused']);
  assert.deepEqual(t.sent, [{ kind: 'text', text: 'Accessible answer' }]);
  t.acknowledge(true);
  assert.equal(await done, 'delivered');
  t.clean();
});

test('interrupted voice delivery clears immediately; late success cannot reopen or resend', async () => {
  const t = trial({ voice: true });
  const done = t.run();
  await t.entered;
  t.resume();
  await t.handed;
  assert.equal(t.sent[0].kind, 'voice-note');
  t.interrupt();
  t.clean();
  t.clock.advance(PRESENCE_MAX_MS);
  t.acknowledge(true);
  assert.equal(await done, 'uncertain');
  assert.equal(await t.run(), 'ignored');
  assert.equal(t.sent.length, 1);
  assert.deepEqual(indicators(t), ['recording','paused']);
  t.clean();
});

test('lost acknowledgement at the turn ceiling stops refreshes and quarantines the handoff', async () => {
  const t = trial({ ttl: 2 * PRESENCE_MAX_MS });
  const done = t.run();
  await t.entered;
  t.resume();
  await t.handed;
  t.clock.advance(PRESENCE_MAX_MS);
  t.clean();
  assert.equal(indicators(t).at(-1), 'paused');
  const count = t.events.length;
  t.clock.advance(PRESENCE_MAX_MS);
  t.acknowledge(false);
  assert.equal(await done, 'uncertain');
  assert.equal(t.events.length, count);
  assert.equal(t.sent.length, 1);
  t.clean();
});

test('missing acknowledgement after text fallback is uncertain, not delivered or retried', async () => {
  const t = trial({ voice: true });
  const done = t.run();
  await t.entered;
  t.withdrawVoice();
  t.resume();
  await t.handed;
  t.acknowledge(undefined);
  assert.equal(await done, 'uncertain');
  assert.equal(await t.run(), 'ignored');
  assert.equal(t.sent.length, 1);
  t.clean();
});

test('synthesis failure clears recording before the text sink receives the fallback', async () => {
  const t = trial({ voice: true, synthesisFails: true });
  const done = t.run();
  await t.entered;
  t.resume();
  assert.deepEqual(await t.handed, { active: false });
  assert.deepEqual(t.sent, [{ kind: 'text', text: 'Accessible answer' }]);
  t.clock.advance(2 * PRESENCE_REFRESH_MS);
  assert.deepEqual(indicators(t), ['recording','paused']);
  t.acknowledge(true);
  assert.equal(await done, 'delivered');
  t.clean();
});
