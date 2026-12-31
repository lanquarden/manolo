import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { deriveRefs } from './initiative-media.mjs';
import {
  PRESENCE_LEASE_MS, PRESENCE_MAX_MS, PRESENCE_REFRESH_MS,
  createPresence, createPresenceTransport,
} from './initiative-presence.mjs';
import { createFakeClock } from './initiative-media-fixtures.mjs';

function rawScope(overrides = {}) {
  return {
    home: 'home-a', binding: 'binding-a', generation: 1, audience: 'audience-a',
    thread: 'thread-a', event: 'event-a', initiative: 'initiative-a', ...overrides,
  };
}

function setup(options = {}) {
  const secret = options.secret ?? randomBytes(32);
  const refs = options.refs ?? deriveRefs(secret, rawScope(options.scope));
  const clock = createFakeClock(options.start ?? 0);
  const emitted = [];
  const calls = [];
  const state = { allowed: true, consented: true };
  const transport = options.transport ?? createPresenceTransport({
    platform: options.platform ?? 'whatsapp',
    send: event => {
      emitted.push({ ...event, at: clock.now() });
      return options.sendReturns === undefined ? true : options.sendReturns(event, emitted.length);
    },
  });
  const presence = createPresence({
    enabled: true, synthetic: true, isolated: true,
    clock: options.clock ?? clock,
    transport,
    authorize: context => {
      calls.push(context);
      return options.authorize ? options.authorize(context, state) : state.allowed;
    },
    consent: context => {
      calls.push(context);
      return options.consent ? options.consent(context, state) : state.consented;
    },
  });
  return { presence, refs, secret, clock, emitted, calls, state, transport };
}

test('typing uses a 5s lease, refreshes every 3s and stops at 20s with a fake clock', () => {
  const { presence, refs, clock, emitted, calls, state } = setup();
  assert.equal(PRESENCE_LEASE_MS, 5000);
  assert.equal(PRESENCE_REFRESH_MS, 3000);
  assert.equal(PRESENCE_MAX_MS, 20000);
  assert.equal(presence.start({ refs, kind: 'typing', mode: 'reply' }), true);
  assert.deepEqual(emitted.map(event => [event.at, event.action, event.indicator]), [
    [0, 'indicator', 'composing'],
  ]);
  assert.deepEqual(presence.status(refs), {
    active: true, kind: 'typing', startedAt: 0, leaseUntil: 5000, expiresAt: 20000,
  });
  assert.equal(calls.some(call => call.action === 'presence' && call.phase === 'start'), true);
  clock.advance(2999);
  assert.equal(emitted.length, 1);
  clock.advance(1);
  assert.equal(emitted.length, 2);
  assert.deepEqual(emitted.at(-1), {
    platform: 'whatsapp', action: 'indicator', indicator: 'composing', kind: 'typing',
    refs: { ...refs }, at: 3000,
  });
  assert.equal(presence.status(refs).leaseUntil, 8000);
  for (const at of [6000, 9000, 12000, 15000, 18000]) {
    clock.advance(3000);
    assert.equal(emitted.at(-1).at, at);
    assert.equal(emitted.at(-1).action, 'indicator');
  }
  assert.equal(emitted.length, 7);
  // authorize and consent are both rechecked on every refresh.
  assert.equal(calls.filter(call => call.phase === 'refresh').length, 12);
  assert.deepEqual(clock.pending(), [20000]);
  clock.advance(1999);
  assert.equal(emitted.length, 7);
  clock.advance(1);
  assert.equal(emitted.length, 8);
  assert.deepEqual([emitted.at(-1).at, emitted.at(-1).action, emitted.at(-1).indicator], [20000, 'clear', 'paused']);
  assert.deepEqual(presence.status(refs), { active: false });
  assert.equal(presence.activeCount(), 0);
  clock.advance(60000);
  assert.equal(emitted.length, 8);
  assert.equal(state.allowed, true);
});

test('delayed refresh beyond the 5s lease clears instead of extending stale activity', () => {
  const { presence, refs, clock, emitted } = setup();
  assert.equal(presence.start({ refs, kind: 'typing' }), true);
  // Jump past both the 3s refresh and the 5s lease without running intermediate timers.
  clock.jump(5000);
  assert.deepEqual(emitted.map(event => [event.at, event.action]), [[0, 'indicator'], [5000, 'clear']]);
  assert.deepEqual(presence.status(refs), { active: false });
  clock.advance(30000);
  assert.equal(emitted.length, 2);
});

test('denied, listen-only and unsupported turns never signal activity or schedule timers', () => {
  const denied = setup({ authorize: () => false });
  assert.equal(denied.presence.start({ refs: denied.refs, mode: 'reply' }), false);
  assert.equal(denied.emitted.length, 0);
  assert.deepEqual(denied.clock.pending(), []);
  assert.equal(denied.calls.length, 1);

  const listen = setup();
  for (const mode of ['listen', 'ignored', null, false]) {
    assert.equal(listen.presence.start({ refs: listen.refs, mode }), false);
  }
  assert.equal(listen.emitted.length, 0);
  assert.deepEqual(listen.clock.pending(), []);

  const noConsent = setup({ consent: () => false });
  assert.equal(noConsent.presence.start({ refs: noConsent.refs, mode: 'reply' }), false);
  assert.equal(noConsent.presence.start({ refs: noConsent.refs, mode: 'reply' }), false);
  assert.equal(noConsent.emitted.length, 0);

  const throwing = setup({
    authorize: () => { throw Error('policy offline'); },
  });
  assert.equal(throwing.presence.start({ refs: throwing.refs, mode: 'reply' }), false);
  assert.equal(throwing.emitted.length, 0);
  assert.deepEqual(throwing.clock.pending(), []);

  for (const platform of ['discord', 'roam']) {
    const unsupported = setup({ platform });
    assert.equal(unsupported.presence.start({ refs: unsupported.refs, kind: 'typing' }), false);
    assert.equal(unsupported.emitted.length, 0);
    assert.deepEqual(unsupported.clock.pending(), []);
  }
});

test('delivery, cancellation, failure and interruption clear immediately once and stop refreshes', () => {
  for (const method of ['deliver', 'cancel', 'fail']) {
    const { presence, refs, clock, emitted } = setup();
    assert.equal(presence.start({ refs, kind: 'typing' }), true);
    clock.advance(1000);
    assert.equal(presence[method](refs), true);
    assert.equal(presence[method](refs), false);
    assert.deepEqual(emitted.map(event => [event.at, event.action]), [[0, 'indicator'], [1000, 'clear']]);
    assert.deepEqual(clock.pending(), []);
    clock.advance(30000);
    assert.equal(emitted.length, 2);
  }

  const secret = randomBytes(32);
  const first = deriveRefs(secret, rawScope({ thread: 'thread-1' }));
  const second = deriveRefs(secret, rawScope({ thread: 'thread-2' }));
  const { presence, clock, emitted } = setup({ secret });
  assert.equal(presence.start({ refs: first }), true);
  assert.equal(presence.start({ refs: second, kind: 'recording' }), true);
  assert.equal(presence.start({ refs: first }), false); // duplicate active scope
  clock.advance(1500);
  assert.equal(presence.interrupt('network-interruption'), 2);
  assert.equal(presence.activeCount(), 0);
  assert.equal(emitted.filter(event => event.action === 'clear').length, 2);
  assert.ok(emitted.filter(event => event.action === 'clear').every(event => event.at === 1500));
  assert.deepEqual(clock.pending(), []);
  clock.advance(30000);
  assert.equal(emitted.length, 4);
});

test('authorization is rechecked on refresh; revocation clears and denies later starts', () => {
  const { presence, refs, clock, emitted, state, calls } = setup();
  assert.equal(presence.start({ refs, kind: 'typing' }), true);
  clock.advance(3000);
  assert.equal(emitted.filter(event => event.action === 'indicator').length, 2);
  assert.equal(calls.filter(call => call.phase === 'refresh').length, 2);

  state.allowed = false;
  clock.advance(3000);
  assert.equal(emitted.at(-1).action, 'clear');
  assert.equal(emitted.at(-1).at, 6000);
  assert.equal(emitted.filter(event => event.action === 'indicator').length, 2);
  assert.deepEqual(clock.pending(), []);
  assert.equal(calls.at(-1).phase, 'refresh');
  assert.equal(presence.start({ refs }), false);

  state.allowed = true;
  assert.equal(presence.start({ refs }), true);
  assert.equal(presence.revoke(refs), true);
  assert.equal(presence.status(refs).active, false);
  assert.equal(emitted.at(-1).action, 'clear');
  assert.equal(presence.start({ refs }), false);
  assert.equal(presence.revoke(refs), true);
  clock.advance(30000);
  assert.equal(presence.activeCount(), 0);
});

test('refresh failure clears instead of signalling a failed turn again', () => {
  let indicatorSends = 0;
  const { presence, refs, clock, emitted } = setup({
    sendReturns: event => {
      if (event.action !== 'indicator') return true;
      indicatorSends++;
      return indicatorSends === 1;
    },
  });
  assert.equal(presence.start({ refs, kind: 'typing' }), true);
  clock.advance(3000);
  assert.deepEqual(emitted.map(event => event.action), ['indicator', 'indicator', 'clear']);
  assert.equal(presence.status(refs).active, false);
  assert.deepEqual(clock.pending(), []);
});

test('transport mapping supports WhatsApp and Telegram indicators and leaves unsupported ones quiet', () => {
  const emitted = [];
  const whatsapp = createPresenceTransport({
    platform: 'whatsapp',
    send: event => { emitted.push(event); return true; },
  });
  const refs = deriveRefs(randomBytes(32), rawScope());
  assert.equal(whatsapp.clearSupported, true);
  assert.equal(whatsapp.canClear(), true);
  assert.equal(whatsapp.supports('typing'), true);
  assert.equal(whatsapp.supports('recording'), true);
  assert.equal(whatsapp.supports('upload-photo'), false);
  assert.equal(whatsapp.start(refs, 'recording'), true);
  assert.equal(emitted.at(-1).indicator, 'recording');
  assert.equal(whatsapp.clear(refs, 'recording'), true);
  assert.equal(emitted.at(-1).indicator, 'paused');
  assert.equal(whatsapp.start(refs, 'upload-photo'), false);
  assert.equal(emitted.length, 2);

  const telegram = createPresenceTransport({
    platform: 'telegram',
    send: event => { emitted.push(event); return true; },
  });
  assert.equal(telegram.clearSupported, false);
  assert.equal(telegram.canClear(), false);
  for (const [kind, indicator] of [
    ['typing', 'typing'],
    ['recording', 'record_audio'],
    ['upload-photo', 'upload_photo'],
    ['upload-document', 'upload_document'],
  ]) {
    assert.equal(telegram.start(refs, kind), true);
    assert.equal(emitted.at(-1).indicator, indicator);
  }
  const before = emitted.length;
  assert.equal(telegram.clear(refs, 'typing'), false);
  assert.equal(emitted.length, before);

  for (const platform of ['discord', 'roam']) {
    const transport = createPresenceTransport({
      platform,
      send: () => assert.fail('unsupported platform must not send'),
    });
    for (const kind of ['typing', 'recording', 'upload-photo', 'upload-document']) {
      assert.equal(transport.supports(kind), false);
      assert.equal(transport.start(refs, kind), false);
    }
    assert.equal(transport.clear(refs, 'typing'), false);
  }
  const recording = setup();
  assert.equal(recording.presence.start({ refs: recording.refs, kind: 'recording' }), true);
  assert.equal(recording.emitted[0].indicator, 'recording');
});

test('transports without explicit clear never renew beyond the absolute deadline', () => {
  const { presence, refs, clock, emitted } = setup({ platform: 'telegram' });
  assert.equal(presence.start({ refs, kind: 'typing' }), true);
  clock.advance(15_000);
  assert.equal(emitted.filter(event => event.action === 'indicator').length, 6);
  assert.equal(emitted.filter(event => event.action === 'indicator').at(-1).at, 15_000);
  assert.equal(presence.status(refs).leaseUntil, 20_000);
  clock.advance(3000); // t=18s: a refresh would lease through 23s; must not send
  assert.equal(emitted.filter(event => event.action === 'indicator').length, 6);
  assert.equal(presence.status(refs).active, true);
  assert.equal(presence.status(refs).leaseUntil, 20_000);
  clock.advance(2000); // absolute deadline
  assert.equal(presence.status(refs).active, false);
  assert.equal(emitted.filter(event => event.action === 'clear').length, 0);
  clock.advance(30_000);
  assert.equal(emitted.filter(event => event.action === 'indicator').length, 6);
});

test('the 5s lease clears activity even if a refresh callback never runs', () => {
  const raw = createFakeClock(0);
  const skippedRefreshId = 99;
  const clock = {
    now: raw.now,
    setTimeout(fn, ms) {
      // Drop only the 3s refresh timer to simulate a lost refresh callback.
      if (ms === PRESENCE_REFRESH_MS) return skippedRefreshId;
      return raw.setTimeout(fn, ms);
    },
    clearTimeout(id) {
      if (id !== skippedRefreshId) raw.clearTimeout(id);
    },
  };
  const emitted = [];
  const refs = deriveRefs(randomBytes(32), rawScope());
  const transport = createPresenceTransport({
    platform: 'whatsapp',
    send: event => { emitted.push({ ...event, at: clock.now() }); return true; },
  });
  const presence = createPresence({
    enabled: true, synthetic: true, isolated: true,
    consent: () => true, authorize: () => true, transport, clock,
  });
  assert.equal(presence.start({ refs, kind: 'typing' }), true);
  raw.advance(4999);
  assert.equal(presence.status(refs).active, true);
  assert.equal(emitted.length, 1);
  raw.advance(1);
  assert.equal(presence.status(refs).active, false);
  assert.deepEqual(emitted.map(event => [event.at, event.action]), [[0, 'indicator'], [5000, 'clear']]);
  raw.advance(30_000);
  assert.equal(emitted.length, 2);
});

test('async or rejecting transport results are rejected and observed without unhandled rejections', async t => {
  const unhandled = [];
  const onUnhandled = error => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  const refs = deriveRefs(randomBytes(32), rawScope());

  const clock = createFakeClock(0);
  const transport = {
    clearSupported: true,
    canClear: () => true,
    supports: () => true,
    start: () => Promise.reject(Error('late start rejection')),
    clear: () => Promise.reject(Error('late clear rejection')),
  };
  const presence = createPresence({
    enabled: true, synthetic: true, isolated: true,
    consent: () => true, authorize: () => true, transport, clock,
  });
  assert.equal(presence.start({ refs, kind: 'typing' }), false);
  assert.equal(presence.activeCount(), 0);
  assert.deepEqual(clock.pending(), []);

  const adapter = createPresenceTransport({
    platform: 'whatsapp',
    send: () => Promise.reject(Error('async adapter rejection')),
  });
  assert.equal(adapter.start(refs, 'typing'), false);
  assert.equal(adapter.clear(refs, 'typing'), false);

  let starts = 0;
  const clock2 = createFakeClock(0);
  const transport2 = {
    clearSupported: true,
    canClear: () => true,
    supports: () => true,
    start: () => {
      starts++;
      return starts === 1 ? true : Promise.reject(Error('late refresh rejection'));
    },
    clear: () => true,
  };
  const presence2 = createPresence({
    enabled: true, synthetic: true, isolated: true,
    consent: () => true, authorize: () => true, transport: transport2, clock: clock2,
  });
  assert.equal(presence2.start({ refs, kind: 'typing' }), true);
  clock2.advance(3000);
  assert.equal(presence2.status(refs).active, false);
  assert.deepEqual(clock2.pending(), []);

  await new Promise(resolve => setImmediate(resolve));
  assert.equal(unhandled.length, 0);
});

test('presence is disabled by default and fails closed on missing isolation or consent', () => {
  const clock = createFakeClock();
  const refs = deriveRefs(randomBytes(32), rawScope());
  const transport = createPresenceTransport({ platform: 'whatsapp', send: () => true });
  const base = {
    enabled: true, synthetic: true, isolated: true,
    consent: () => true, authorize: () => true, transport, clock,
  };
  assert.throws(() => createPresence(), /unavailable/);
  for (const edit of [
    { enabled: false }, { synthetic: false }, { isolated: false }, { consent: undefined },
    { authorize: undefined }, { transport: undefined },
  ]) assert.throws(() => createPresence({ ...base, ...edit }), /unavailable/);
  const presence = createPresence(base);
  assert.throws(() => presence.start({ refs, kind: 'unknown' }), /unavailable/);
  assert.throws(() => presence.start({ refs: { ...refs, home: 'raw' } }), /unavailable/);
  assert.throws(() => createPresenceTransport({ platform: 'unknown', send: () => true }), /unavailable/);
});
