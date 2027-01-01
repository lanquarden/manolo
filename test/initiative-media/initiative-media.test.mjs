import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';
import { openLedger } from '../../bridge/ledger.mjs';
import {
  DEFAULT_MEDIA_TTL_MS, FAILED_MEDIA_TEXT, MAX_MEDIA_BYTES, MAX_MEDIA_TTL_MS, MAX_RECORD_COUNT,
  REF_FIELDS, UNSUPPORTED_MEDIA_TEXT, accessibleText, classifyAttachment, createMediaFixture,
  deliverReply, deriveRefs, hasRealMention, isRefs, requireGroupMention, runMediaTurn, sameRefs,
  validateMediaBytes,
} from './initiative-media.mjs';
import { createFakeClock, syntheticOggOpus, syntheticPng } from './initiative-media-fixtures.mjs';

const requireRealCodec = process.env.MANOLO_REQUIRE_REAL_CODEC === '1';
async function loadBridgeMedia() {
  try {
    return { module: await import('../../bridge/media.mjs') };
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' &&
        /Cannot find package '(?:baileys|pino)'/.test(String(error?.message))) {
      return { missing: 'bridge dependencies unavailable' };
    }
    throw error;
  }
}
const bridgeImport = await loadBridgeMedia();
const ffmpegProbe = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
if (ffmpegProbe.error && ffmpegProbe.error.code !== 'ENOENT') throw ffmpegProbe.error;
const ffmpegMissing = ffmpegProbe.error?.code === 'ENOENT';
const realCodecSkip = bridgeImport.missing ??
  (ffmpegMissing ? 'ffmpeg unavailable in this check environment' : null);

function rawScope(overrides = {}) {
  return {
    home: 'home-a', binding: 'binding-a', generation: 1, audience: 'audience-a',
    thread: 'thread-a', event: 'event-a', initiative: 'initiative-a', ...overrides,
  };
}

function setup(t, options = {}) {
  const secret = randomBytes(32);
  const refs = deriveRefs(secret, rawScope(options.scope));
  const state = {
    time: 1_000_000,
    allowed: true,
    consented: true,
    calls: [],
    consents: [],
  };
  const media = createMediaFixture({
    enabled: true,
    synthetic: true,
    isolated: true,
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    ...(options.defaultTtlMs === undefined ? {} : { defaultTtlMs: options.defaultTtlMs }),
    ...(options.maxTtlMs === undefined ? {} : { maxTtlMs: options.maxTtlMs }),
    ...(options.maxRecords === undefined ? {} : { maxRecords: options.maxRecords }),
    now: () => state.time,
    authorize: context => {
      state.calls.push(context);
      if (options.authorize) return options.authorize(context, state);
      return state.allowed;
    },
    consent: context => {
      state.consents.push(context);
      if (options.consent) return options.consent(context, state);
      return state.consented;
    },
  });
  return { media, refs, secret, state };
}

const provenance = { adapter: 'whatsapp', source: 'synthetic' };

function scriptedCodec(options = {}) {
  const calls = { modelInput: 0, synthesize: 0 };
  return {
    calls,
    async modelInput(attachment, context) {
      calls.modelInput++;
      assert.equal(context.permitted(), true);
      if (attachment.type === 'audio') {
        return `${attachment.caption || 'Voice transcript:'}\n${options.transcript ?? 'synthetic transcript'}`;
      }
      return [
        { type: 'text', text: attachment.caption || 'Describe the screenshot.' },
        { type: 'image_url', image_url: { url: `data:${attachment.mime};base64,${attachment.bytes}` } },
      ];
    },
    async synthesize(input, context) {
      calls.synthesize++;
      assert.equal(context.permitted(), true);
      if (options.synthesisFails) throw Error('synthetic synthesis unavailable');
      return { voice: syntheticOggOpus({ serial: 0x555 }).toString('base64'), input };
    },
    voiceBody(answer) {
      const audio = Buffer.from(answer.voice, 'base64');
      assert.equal(audio.toString('ascii', 0, 4), 'OggS');
      assert.ok(audio.subarray(0, 512).includes('OpusHead'));
      return { audio, mimetype: 'audio/ogg; codecs=opus', ptt: true };
    },
  };
}

function mediaTurn(media, refs, overrides = {}) {
  let modelInputContent;
  const codec = overrides.codec ?? scriptedCodec(overrides.codecOptions);
  const claim = overrides.claim ?? (async () => 'ticket-1');
  const fetchAttachment = overrides.fetchAttachment ?? (async () => ({
    type: 'image', mime: 'image/png', bytes: syntheticPng(), caption: 'Synthetic support screenshot',
  }));
  const model = overrides.model ?? (async content => {
    modelInputContent = content;
    return { text: 'Here is the result.' };
  });
  return runMediaTurn({
    media, refs, platform: overrides.platform ?? 'whatsapp', provenance,
    isGroup: overrides.isGroup ?? false, targetId: overrides.targetId, groupMessage: overrides.groupMessage,
    claim, fetchAttachment, codec,
    speech: overrides.speech,
    fetchImpl: overrides.fetchImpl,
    model,
    allowVoice: overrides.allowVoice ?? false,
    ...(overrides.inputTtlMs === undefined ? {} : { inputTtlMs: overrides.inputTtlMs }),
    ...(overrides.replyTtlMs === undefined ? {} : { replyTtlMs: overrides.replyTtlMs }),
  }).then(result => ({ result, codec, content: modelInputContent }));
}

test('shared v1 refs are opaque, frozen, server-derived and bound to every scope field', () => {
  const secret = randomBytes(32);
  const source = rawScope();
  const refs = deriveRefs(secret, source);
  assert.deepEqual(Object.keys(refs), [...REF_FIELDS]);
  assert.equal(Object.isFrozen(refs), true);
  assert.ok(REF_FIELDS.every(field => /^[a-f0-9]{64}$/.test(refs[field])));
  assert.deepEqual(deriveRefs(secret, source), refs);
  assert.equal(isRefs(refs), true);
  assert.equal(sameRefs(refs, { ...refs }), true);
  assert.equal(JSON.stringify(refs).includes('home-a'), false);
  assert.equal(JSON.stringify(refs).includes('thread-a'), false);
  for (const [field, value] of [
    ['home', 'home-b'], ['binding', 'binding-b'], ['generation', 2], ['audience', 'audience-b'],
    ['thread', 'thread-b'], ['event', 'event-b'], ['initiative', 'initiative-b'],
  ]) {
    const other = deriveRefs(secret, rawScope({ [field]: value }));
    assert.equal(sameRefs(refs, other), false, field);
    assert.notEqual(other[field], refs[field]);
  }
  assert.notDeepEqual(deriveRefs(randomBytes(32), source), refs);
  for (const bad of [
    () => deriveRefs(Buffer.alloc(31), source),
    () => deriveRefs(secret, { ...source, extra: 'x' }),
    () => deriveRefs(secret, { ...source, generation: -1 }),
    () => deriveRefs(secret, { ...source, home: 'bad home' }),
  ]) assert.throws(bad);
  assert.equal(isRefs({ ...refs, extra: 'x' }), false);
  assert.equal(isRefs({ ...refs, home: 'home-a' }), false);
  assert.equal(isRefs(null), false);
});

test('media fixture is disabled by default and fails closed without synthetic isolation and consent', () => {
  assert.throws(() => createMediaFixture(), /unavailable/);
  const base = {
    enabled: true, synthetic: true, isolated: true,
    authorize: () => true, consent: () => true,
  };
  for (const edit of [
    { enabled: false }, { enabled: undefined }, { synthetic: false }, { isolated: false },
    { authorize: undefined }, { consent: undefined }, { maxBytes: MAX_MEDIA_BYTES + 1 },
    { maxTtlMs: 31 * 60 * 1000 }, { defaultTtlMs: 0 },
    { maxRecords: MAX_RECORD_COUNT + 1 },
  ]) assert.throws(() => createMediaFixture({ ...base, ...edit }), /unavailable/);

  const secret = randomBytes(32);
  const refs = deriveRefs(secret, rawScope());
  for (const authorize of [() => 1, () => Promise.resolve(true), () => { throw Error('check'); }]) {
    const media = createMediaFixture({ ...base, authorize });
    assert.throws(() => media.ingest({
      refs, purpose: 'conversation-input', provenance, kind: 'screenshot',
      mime: 'image/png', bytes: syntheticPng(),
    }), /rejected/);
  }
  const noConsent = createMediaFixture({ ...base, consent: () => false });
  assert.throws(() => noConsent.ingest({
    refs, purpose: 'conversation-input', provenance, kind: 'screenshot',
    mime: 'image/png', bytes: syntheticPng(),
  }), /rejected/);
  assert.equal(noConsent.authorized('read', refs), false);
});

test('server binds immutable purpose provenance digest and expiry; copies bytes; rejects hostile shapes', t => {
  const { media, refs, state } = setup(t);
  const source = syntheticPng();
  const original = Buffer.from(source);
  const input = {
    refs, purpose: 'conversation-input', provenance: { ...provenance },
    kind: 'screenshot', mime: 'image/png', bytes: source, caption: 'support request',
  };
  const record = media.ingest(input);
  assert.equal(Object.isFrozen(record), true);
  assert.equal(Object.isFrozen(record.refs), true);
  assert.equal(Object.isFrozen(record.provenance), true);
  assert.match(record.id, /^[0-9a-f-]{36}$/);
  assert.equal(record.digest, createHash('sha256').update(original).digest('hex'));
  assert.equal(record.size, original.length);
  assert.equal(record.createdAt, state.time);
  assert.equal(record.expiresAt, state.time + DEFAULT_MEDIA_TTL_MS);
  assert.equal(record.purpose, 'conversation-input');
  assert.equal(record.provenance.adapter, 'whatsapp');
  assert.equal(record.provenance.source, 'synthetic');
  assert.equal(record.provenance.receivedAt, state.time);
  // Caller-side mutations and returned read copies cannot alter stored bytes or metadata.
  input.provenance.adapter = 'discord';
  source.fill(0);
  assert.equal(media.read({ refs, id: record.id }).provenance.adapter, 'whatsapp');
  const firstRead = media.read({ refs, id: record.id });
  assert.deepEqual(firstRead.bytes, original);
  firstRead.bytes.fill(1);
  assert.deepEqual(media.read({ refs, id: record.id }).bytes, original);
  assert.throws(() => { record.digest = '0'.repeat(64); }, TypeError);

  const second = media.ingest({ ...input, provenance: { ...provenance }, bytes: syntheticPng({ red: 1, green: 2, blue: 3 }) });
  assert.notEqual(second.digest, record.digest);
  const safe = { ...input, provenance: { ...provenance }, bytes: original };
  for (const bad of [
    { ...safe, url: 'https://example.invalid/arbitrary' },
    { ...safe, provenance: { adapter: 'whatsapp', source: 'live' } },
    { ...safe, provenance: { adapter: 'whatsapp', source: 'synthetic', url: 'https://example.invalid/x' } },
    { ...safe, provenance: { adapter: 'unknown', source: 'synthetic' } },
    { ...safe, kind: 'screenshot', mime: 'image/svg+xml', bytes: Buffer.from('<svg/>') },
    { ...safe, kind: 'screenshot', mime: 'image/png', bytes: Buffer.from('not a png') },
    { ...safe, kind: 'audio', mime: 'audio/ogg', bytes: Buffer.from('OggS but no codec header') },
    { ...safe, kind: 'audio', mime: 'audio/ogg', bytes: syntheticPng() },
    { ...safe, bytes: 'not-base64' },
    { ...safe, caption: '\0bad' },
    { ...safe, caption: 'x'.repeat(2049) },
    { ...safe, purpose: 'other' },
  ]) assert.throws(() => media.ingest(bad), /rejected/);
  const tiny = setup(t, { maxBytes: 16 });
  assert.throws(() => tiny.media.ingest({
    refs: tiny.refs, purpose: 'conversation-input', provenance, kind: 'screenshot',
    mime: 'image/png', bytes: syntheticPng(),
  }), /rejected/);
  const ttlBound = media.ingest({ ...input, bytes: original, ttlMs: 100, caption: '' });
  assert.equal(ttlBound.expiresAt, state.time + 100);
  assert.throws(() => media.ingest({ ...input, bytes: original, ttlMs: 0 }), /rejected/);
});

test('media id is never a bearer; audience mismatch task links and purpose checks fail closed', async t => {
  const { media, refs, secret } = setup(t);
  const bytes = syntheticPng();
  const record = media.ingest({
    refs, purpose: 'conversation-input', provenance, kind: 'screenshot',
    mime: 'image/png', bytes, caption: 'private caption',
  });
  assert.throws(() => media.read({ id: record.id }), /rejected/);
  assert.throws(() => media.read({ id: record.id, refs: { ...refs, audience: 'x' } }), /rejected/);
  for (const field of ['home', 'binding', 'generation', 'audience', 'thread', 'event', 'initiative']) {
    const other = deriveRefs(secret, rawScope({
      [field]: field === 'generation' ? 9 : `${field}-other`,
    }));
    assert.throws(() => media.read({ id: record.id, refs: other }), /rejected/, field);
  }
  const link = media.taskLink({ refs, id: record.id });
  assert.equal(Object.isFrozen(link), true);
  assert.equal(link.mediaId, record.id);
  assert.equal(Object.hasOwn(link, 'bytes'), false);
  const serialized = JSON.stringify(link);
  assert.equal(serialized.includes(bytes.toString('base64')), false);
  assert.equal(serialized.includes('data:'), false);
  assert.equal(serialized.includes('private caption'), false);
  assert.throws(() => media.read({ id: link.mediaId }), /rejected/);
  assert.equal(media.ingest({
    refs, purpose: 'reply-artifact', provenance, kind: 'screenshot',
    mime: 'image/png', bytes, caption: '',
  }).purpose, 'reply-artifact');
  await assert.rejects(media.send({ refs, id: record.id, send: () => assert.fail('not called') }), /rejected/);
});

test('authorization and consent are rechecked on every read/send; revocation and expiry deny immediately', async t => {
  const { media, refs, state } = setup(t);
  const png = syntheticPng();
  const input = media.ingest({
    refs, purpose: 'conversation-input', provenance, kind: 'screenshot',
    mime: 'image/png', bytes: png,
  });
  const readBefore = state.calls.filter(call => call.action === 'read').length;
  media.read({ refs, id: input.id });
  media.read({ refs, id: input.id });
  assert.equal(state.calls.filter(call => call.action === 'read').length, readBefore + 2);

  const artifact = media.ingest({
    refs, purpose: 'reply-artifact', provenance, kind: 'screenshot',
    mime: 'image/png', bytes: syntheticPng({ red: 230, green: 10, blue: 10 }), caption: 'artifact',
  });
  const sent = [];
  state.allowed = false;
  assert.throws(() => media.read({ refs, id: input.id }), /rejected/);
  await assert.rejects(media.send({ refs, id: artifact.id, send: payload => sent.push(payload) }), /rejected/);
  assert.equal(sent.length, 0);
  state.allowed = true;
  state.consented = false;
  assert.throws(() => media.read({ refs, id: input.id }), /rejected/);
  await assert.rejects(media.send({ refs, id: artifact.id, send: payload => sent.push(payload) }), /rejected/);
  assert.equal(sent.length, 0);
  state.consented = true;
  const payload = await media.send({
    refs, id: artifact.id,
    send: value => { sent.push(value); return true; },
  });
  assert.equal(payload, true);
  assert.equal(sent.length, 1);
  assert.deepEqual(Object.keys(sent[0]).sort(), ['bytes', 'caption', 'digest', 'kind', 'mime']);
  assert.equal(Object.isFrozen(sent[0]), true);
  assert.equal(sent[0].bytes.equals(media.read({ refs, id: artifact.id }).bytes), true);
  assert.ok(state.calls.some(call => call.action === 'send'));

  assert.throws(() => media.revoke({ refs: deriveRefs(randomBytes(32), rawScope()), id: artifact.id }), /rejected/);
  assert.equal(media.revoke({ refs, id: artifact.id }), true);
  assert.throws(() => media.read({ refs, id: artifact.id }), /rejected/);
  assert.throws(() => media.taskLink({ refs, id: artifact.id }), /rejected/);
  await assert.rejects(media.send({ refs, id: artifact.id, send: () => assert.fail('no send') }), /rejected/);

  const expiring = media.ingest({
    refs, purpose: 'conversation-input', provenance, kind: 'screenshot',
    mime: 'image/png', bytes: png, ttlMs: 100,
  });
  state.time += 99;
  assert.ok(media.read({ refs, id: expiring.id }));
  state.time += 1;
  assert.throws(() => media.read({ refs, id: expiring.id }), /rejected/);
  state.time += 10000;
  assert.throws(() => media.read({ refs, id: expiring.id }), /rejected/);
});

test('group media requires real structured mention before claim or fetch, and replay uses the existing ledger', async t => {
  const { media, refs, state } = setup(t);
  const ledger = openLedger({ path: ':memory:', key: randomBytes(32) });
  t.after(() => ledger.close());
  let fetches = 0, claims = 0, modelInputs = 0;
  const codec = scriptedCodec();
  const wrappedCodec = { ...codec, async modelInput(...args) { modelInputs++; return codec.modelInput(...args); } };
  const claim = async ({ refs: claimedRefs, platform, id }) => {
    claims++;
    assert.equal(platform, 'whatsapp');
    assert.equal(claimedRefs.home, refs.home);
    return ledger.claim({ chat: 'synthetic-group', sender: 'synthetic-person', id: id ?? 'missing' }) ? 'ticket' : null;
  };
  const run = groupMessage => runMediaTurn({
    media, refs, platform: 'whatsapp', provenance,
    isGroup: true, targetId: 'bot@s.whatsapp.net', groupMessage, claim,
    fetchAttachment: async () => {
      fetches++;
      return { type: 'image', mime: 'image/png', bytes: syntheticPng(), caption: 'Synthetic screenshot' };
    },
    codec: wrappedCodec,
    model: async () => ({ text: 'Got it.' }),
  });

  // Caption or message text mentioning the bot is not a real provider mention.
  await assert.rejects(run({
    id: 'fake-text', text: '@bot@s.whatsapp.net please look',
    contextInfo: { mentionedJid: ['other@s.whatsapp.net'] },
  }), /rejected/);
  assert.equal(claims, 0);
  assert.equal(fetches, 0);
  assert.equal(modelInputs, 0);

  // Real Baileys-style structured contextInfo mention passes before fetch.
  const result = await run({
    id: 'real-mention-1',
    message: { imageMessage: {
      caption: 'support request',
      contextInfo: { mentionedJid: ['bot@s.whatsapp.net'] },
    } },
  });
  assert.equal(result.status, 'done');
  assert.equal(claims, 1);
  assert.equal(fetches, 1);
  assert.equal(modelInputs, 1);
  assert.equal(state.calls.filter(call => call.action === 'fetch').length >= 2, true);

  // The same event replay is denied by the existing durable ledger; no second fetch.
  const duplicate = await run({
    id: 'real-mention-1',
    contextInfo: { mentionedJid: ['bot@s.whatsapp.net'] },
  });
  assert.equal(duplicate.status, 'duplicate');
  assert.equal(claims, 2);
  assert.equal(fetches, 1);
  assert.equal(modelInputs, 1);

  assert.equal(hasRealMention({
    platform: 'discord', targetId: '100000000000000001',
    message: { mentions: [{ id: '100000000000000001' }], content: '<@100000000000000001> hello' },
  }), true);
  assert.equal(hasRealMention({
    platform: 'discord', targetId: '100000000000000001',
    message: { mentions: [{ id: 'other' }], content: '<@100000000000000001> hello' },
  }), false);
  assert.equal(hasRealMention({
    platform: 'telegram', targetId: 'ManoloBot',
    message: { text: '@ManoloBot hello', entities: [{ type: 'mention', offset: 0, length: 10 }] },
  }), true);
  assert.equal(hasRealMention({
    platform: 'telegram', targetId: 'ManoloBot', message: { text: '@ManoloBot hello', entities: [] },
  }), false);
  assert.equal(hasRealMention({
    platform: 'roam', targetId: 'bot', message: { mentions: [{ id: 'bot' }] },
  }), true);
  assert.throws(() => requireGroupMention({ platform: 'roam', targetId: 'bot', message: { text: '@bot' } }), /rejected/);
});

test('screenshot support request returns permitted inline artifact without internal traffic or URLs', async t => {
  const { media, refs } = setup(t);
  const screenshot = syntheticPng({ red: 30, green: 140, blue: 200 });
  const replyScreenshot = syntheticPng({ red: 200, green: 30, blue: 30 });
  let modelCalls = 0;
  let receivedContent;
  const result = await mediaTurn(media, refs, {
    fetchAttachment: async () => ({
      type: 'image', mime: 'image/png', bytes: screenshot, caption: 'VPN error screenshot',
    }),
    model: async content => {
      modelCalls++;
      receivedContent = content;
      return {
        text: 'Here is the permitted annotated screenshot.',
        artifact: {
          kind: 'screenshot', mime: 'image/png', bytes: replyScreenshot, caption: 'Annotated screenshot',
        },
      };
    },
  });
  assert.equal(result.result.status, 'done');
  assert.equal(modelCalls, 1);
  assert.equal(JSON.stringify(receivedContent).includes('VPN error screenshot'), true);
  assert.equal(JSON.stringify(receivedContent).includes(screenshot.toString('base64')), true);
  assert.equal(result.result.input.purpose, 'conversation-input');
  assert.equal(result.result.input.kind, 'screenshot');
  assert.equal(result.result.reply.kind, 'artifact');
  assert.equal(result.result.reply.record.purpose, 'reply-artifact');
  assert.equal(result.result.reply.record.kind, 'screenshot');
  assert.equal(result.result.reply.record.digest, createHash('sha256').update(replyScreenshot).digest('hex'));

  const sent = [];
  const delivered = await deliverReply({
    media, refs, reply: result.result.reply, platform: 'whatsapp',
    send: payload => { sent.push(payload); return true; },
  });
  assert.equal(delivered, true);
  assert.equal(sent.length, 1);
  assert.deepEqual(Object.keys(sent[0]).sort(), ['bytes', 'caption', 'digest', 'kind', 'mime']);
  assert.equal(sent[0].bytes.equals(replyScreenshot), true);
  assert.equal(Object.hasOwn(sent[0], 'url'), false);
  assert.equal(sent[0].caption, 'Annotated screenshot');

  const link = media.taskLink({ refs, id: result.result.reply.record.id });
  assert.equal(JSON.stringify(link).includes(replyScreenshot.toString('base64')), false);
  assert.equal(Object.hasOwn(link, 'bytes'), false);
  assert.equal(Object.hasOwn(link, 'caption'), false);
});

test('permitted artifact denial and unsupported artifacts fall back to accessible text', async t => {
  const { media, refs } = setup(t, {
    authorize: (context, state) => state.allowed &&
      !(context.action === 'ingest' && context.purpose === 'reply-artifact'),
  });
  const result = await mediaTurn(media, refs, {
    fetchAttachment: async () => ({
      type: 'image', mime: 'image/png', bytes: syntheticPng(), caption: 'support request',
    }),
    model: async () => ({
      text: 'Accessible text answer for the screenshot.',
      artifact: { kind: 'screenshot', mime: 'image/png', bytes: syntheticPng({ red: 5 }), caption: 'denied' },
    }),
  });
  assert.equal(result.result.status, 'done');
  assert.equal(result.result.input.kind, 'screenshot');
  assert.equal(result.result.reply.kind, 'text');
  assert.equal(result.result.reply.text, 'Accessible text answer for the screenshot.');
  const sent = [];
  await deliverReply({
    media, refs, reply: result.result.reply, platform: 'whatsapp',
    send: payload => { sent.push(payload); return true; },
  });
  assert.deepEqual(sent, [{ kind: 'text', text: 'Accessible text answer for the screenshot.' }]);
  assert.equal(accessibleText('  '), FAILED_MEDIA_TEXT);
  assert.equal(accessibleText('x'.repeat(5000)).length, 4096);
});

test('voice notes are distinct from ordinary audio; voice reply or accessible text fallback works both ways', async t => {
  const { media, refs } = setup(t);
  const ogg = syntheticOggOpus({ serial: 0x777 });
  assert.deepEqual(classifyAttachment({ type: 'audio', mime: 'audio/ogg; codecs=opus', ptt: true }),
    { kind: 'voice-note', mime: 'audio/ogg' });
  assert.deepEqual(classifyAttachment({ type: 'audio', mime: 'audio/ogg', ptt: false }),
    { kind: 'audio', mime: 'audio/ogg' });
  assert.throws(() => classifyAttachment({ type: 'audio', mime: 'audio/mpeg', ptt: true }), /rejected/);

  const voiceCodec = scriptedCodec();
  const voice = await mediaTurn(media, refs, {
    codec: voiceCodec,
    allowVoice: true,
    fetchAttachment: async () => ({
      type: 'audio', mime: 'audio/ogg', ptt: true, bytes: ogg, caption: 'please read this',
    }),
    model: async (content, meta) => {
      assert.equal(meta.kind, 'voice-note');
      assert.equal(content.includes('synthetic transcript'), true);
      return { text: 'Voice reply for your note.' };
    },
  });
  assert.equal(voice.result.input.kind, 'voice-note');
  assert.equal(voice.result.reply.kind, 'artifact');
  assert.equal(voice.result.reply.record.kind, 'voice-note');
  assert.equal(voice.result.reply.record.mime, 'audio/ogg');
  assert.equal(voiceCodec.calls.synthesize, 1);
  const bridgeMedia = bridgeImport.module;
  const voiceSent = [];
  await deliverReply({
    media, refs, reply: voice.result.reply, platform: 'whatsapp',
    send: payload => { voiceSent.push(payload); return true; },
  });
  assert.equal(voiceSent[0].kind, 'voice-note');
  assert.equal(voiceSent[0].bytes.toString('ascii', 0, 4), 'OggS');
  if (bridgeMedia) {
    const wa = bridgeMedia.voiceBody({ voice: voiceSent[0].bytes.toString('base64') });
    assert.equal(wa.ptt, true);
    assert.equal(wa.mimetype, 'audio/ogg; codecs=opus');
  }

  // Voice synthesis unavailable or not allowed -> accessible text, never silence.
  for (const variant of [
    { allowVoice: false, codecOptions: {} },
    { allowVoice: true, codecOptions: { synthesisFails: true } },
  ]) {
    const fallbackCodec = scriptedCodec(variant.codecOptions);
    const fallback = await mediaTurn(media, refs, {
      codec: fallbackCodec,
      allowVoice: variant.allowVoice,
      fetchAttachment: async () => ({
        type: 'audio', mime: 'audio/ogg', ptt: true, bytes: ogg, caption: '',
      }),
      model: async () => ({ text: 'Accessible voice answer.' }),
    });
    assert.equal(fallback.result.reply.kind, 'text');
    assert.equal(fallback.result.reply.text, 'Accessible voice answer.');
    if (variant.allowVoice) assert.equal(fallbackCodec.calls.synthesize, 1);
  }

  // Ordinary audio is transcribed and answered in text even when voice replies are allowed.
  const audioCodec = scriptedCodec();
  const ordinary = await mediaTurn(media, refs, {
    codec: audioCodec,
    allowVoice: true,
    fetchAttachment: async () => ({
      type: 'audio', mime: 'audio/ogg', ptt: false, bytes: ogg, caption: 'meeting recording',
    }),
    model: async (content, meta) => {
      assert.equal(meta.kind, 'audio');
      assert.equal(content.includes('synthetic transcript'), true);
      return { text: 'Text answer for the audio file.' };
    },
  });
  assert.equal(ordinary.result.input.kind, 'audio');
  assert.equal(ordinary.result.reply.kind, 'text');
  assert.equal(ordinary.result.reply.text, 'Text answer for the audio file.');
  assert.equal(audioCodec.calls.synthesize, 0);
});

test('unsupported and hostile media fail closed before codec/model with accessible text fallback', async t => {
  const { media, refs, state } = setup(t);
  let codecCalls = 0, modelCalls = 0;
  const codec = {
    async modelInput() { codecCalls++; return 'should not run'; },
    async synthesize() { codecCalls++; return { voice: '' }; },
  };
  const run = fetchAttachment => mediaTurn(media, refs, {
    codec,
    fetchAttachment,
    model: async () => { modelCalls++; return { text: 'must not run' }; },
  });

  for (const raw of [
    { type: 'video', mime: 'video/mp4', bytes: Buffer.from('video') },
    { type: 'document', mime: 'application/pdf', bytes: Buffer.from('%PDF-1.4') },
    { type: 'image', mime: 'image/svg+xml', bytes: Buffer.from('<svg/>') },
    { type: 'image', mime: 'image/png', bytes: Buffer.from('not a png') },
    { type: 'audio', mime: 'audio/ogg', bytes: Buffer.from('OggS but missing codec') },
    { type: 'audio', mime: 'audio/mpeg', bytes: syntheticOggOpus() },
    { type: 'image', mime: 'image/png', bytes: Buffer.alloc(MAX_MEDIA_BYTES + 1, 1) },
  ]) {
    const result = await mediaTurn(media, refs, {
      codec,
      fetchAttachment: async () => raw,
      model: async () => { modelCalls++; return { text: 'must not run' }; },
    });
    assert.equal(result.result.status, 'fallback');
    assert.equal(result.result.reply.kind, 'text');
    assert.equal(result.result.reply.text, UNSUPPORTED_MEDIA_TEXT);
  }
  assert.equal(codecCalls, 0);
  assert.equal(modelCalls, 0);

  // An attachment descriptor carrying an arbitrary URL is rejected, not fetched or parsed.
  await assert.rejects(mediaTurn(media, refs, {
    codec,
    fetchAttachment: async () => ({
      type: 'image', mime: 'image/png', bytes: syntheticPng(),
      url: 'https://example.invalid/media',
    }),
  }), /rejected/);
  await assert.rejects(mediaTurn(media, refs, {
    codec,
    fetchAttachment: async () => { throw Error('download failed'); },
  }), /rejected/);

  // Revocation after fetch stops before codec/model.
  let blockedCodec = 0;
  await assert.rejects(mediaTurn(media, refs, {
    codec: { async modelInput() { blockedCodec++; return 'x'; } },
    fetchAttachment: async () => {
      state.allowed = false;
      return { type: 'image', mime: 'image/png', bytes: syntheticPng() };
    },
  }), /rejected/);
  state.allowed = true;
  assert.equal(blockedCodec, 0);
});

test('reply delivery binds origin platform phase and consumes one-shot claim; uncertain sends quarantine', async t => {
  const { media, refs, secret, state } = setup(t);
  const refsB = deriveRefs(secret, rawScope({ audience: 'audience-b' }));
  const textTurn = await mediaTurn(media, refs, {
    model: async () => ({ text: 'private A text' }),
  });
  assert.equal(textTurn.result.reply.kind, 'text');
  assert.equal(textTurn.result.reply.phase, 'reply');
  const sent = [];
  const send = label => payload => { sent.push([label, payload]); return true; };

  await assert.rejects(deliverReply({
    media, refs: refsB, reply: textTurn.result.reply, platform: 'whatsapp', send: send('cross-audience'),
  }), /rejected/);
  await assert.rejects(deliverReply({
    media, refs, reply: textTurn.result.reply, platform: 'discord', send: send('cross-platform'),
  }), /rejected/);
  await assert.rejects(deliverReply({
    media, refs, reply: textTurn.result.reply, platform: 'whatsapp', phase: 'fallback', send: send('cross-phase'),
  }), /rejected/);
  await assert.rejects(deliverReply({
    media, refs: refsB, reply: { kind: 'text', text: 'forged' }, platform: 'whatsapp', send: send('forged'),
  }), /rejected/);
  assert.equal(sent.length, 0);

  assert.equal(await deliverReply({
    media, refs, reply: textTurn.result.reply, platform: 'whatsapp', phase: 'reply', send: send('once'),
  }), true);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0][1], { kind: 'text', text: 'private A text' });
  await assert.rejects(deliverReply({
    media, refs, reply: textTurn.result.reply, platform: 'whatsapp', send: send('replay'),
  }), /rejected/);
  assert.equal(sent.length, 1);

  const fallback = await mediaTurn(media, refs, {
    fetchAttachment: async () => ({ type: 'video', mime: 'video/mp4', bytes: Buffer.from('x') }),
  });
  assert.equal(fallback.result.status, 'fallback');
  assert.equal(fallback.result.reply.phase, 'fallback');
  await assert.rejects(deliverReply({
    media, refs: refsB, reply: fallback.result.reply, platform: 'whatsapp', send: send('fallback-b'),
  }), /rejected/);
  await assert.rejects(deliverReply({
    media, refs, reply: fallback.result.reply, platform: 'discord', send: send('fallback-platform'),
  }), /rejected/);
  await assert.rejects(deliverReply({
    media, refs, reply: fallback.result.reply, platform: 'whatsapp', phase: 'reply', send: send('fallback-phase'),
  }), /rejected/);
  assert.equal(sent.length, 1);
  assert.equal(await deliverReply({
    media, refs, reply: fallback.result.reply, platform: 'whatsapp', send: send('fallback-once'),
  }), true);
  assert.equal(sent.at(-1)[1].text, UNSUPPORTED_MEDIA_TEXT);
  await assert.rejects(deliverReply({
    media, refs, reply: fallback.result.reply, platform: 'whatsapp', send: send('fallback-replay'),
  }), /rejected/);

  const artifactTurn = await mediaTurn(media, refs, {
    fetchAttachment: async () => ({
      type: 'image', mime: 'image/png', bytes: syntheticPng(), caption: 'support request',
    }),
    model: async () => ({
      text: 'artifact answer',
      artifact: { kind: 'screenshot', mime: 'image/png', bytes: syntheticPng({ red: 9 }), caption: 'artifact' },
    }),
  });
  assert.equal(artifactTurn.result.reply.kind, 'artifact');
  const artifactSent = [];
  await assert.rejects(deliverReply({
    media, refs: refsB, reply: artifactTurn.result.reply, platform: 'whatsapp',
    send: payload => { artifactSent.push(payload); return true; },
  }), /rejected/);
  await assert.rejects(deliverReply({
    media, refs, reply: artifactTurn.result.reply, platform: 'discord',
    send: payload => { artifactSent.push(payload); return true; },
  }), /rejected/);
  assert.equal(await deliverReply({
    media, refs, reply: artifactTurn.result.reply, platform: 'whatsapp',
    send: payload => { artifactSent.push(payload); return true; },
  }), true);
  assert.equal(artifactSent.length, 1);
  await assert.rejects(deliverReply({
    media, refs, reply: artifactTurn.result.reply, platform: 'whatsapp',
    send: payload => { artifactSent.push(payload); return true; },
  }), /rejected/);
  assert.equal(artifactSent.length, 1);
  await assert.rejects(media.send({
    refs, id: artifactTurn.result.reply.record.id, send: () => { artifactSent.push('direct'); return true; },
  }), /rejected/);
  assert.equal(artifactSent.length, 1);

  const uncertainTurn = await mediaTurn(media, refs, {
    model: async () => ({ text: 'uncertain outcome' }),
  });
  let uncertainCalls = 0;
  await assert.rejects(deliverReply({
    media, refs, reply: uncertainTurn.result.reply, platform: 'whatsapp',
    send: () => { uncertainCalls++; throw Error('connection reset'); },
  }), /rejected/);
  assert.equal(uncertainCalls, 1);
  await assert.rejects(deliverReply({
    media, refs, reply: uncertainTurn.result.reply, platform: 'whatsapp',
    send: () => { uncertainCalls++; return true; },
  }), /rejected/);
  assert.equal(uncertainCalls, 1);

  const shortTurn = await mediaTurn(media, refs, {
    replyTtlMs: 50,
    model: async () => ({ text: 'short-lived reply' }),
  });
  state.time += 50;
  await assert.rejects(deliverReply({
    media, refs, reply: shortTurn.result.reply, platform: 'whatsapp',
    send: () => assert.fail('expired reply must not send'),
  }), /rejected/);
  state.time -= 50;
});

test('revocation expiry and teardown discard resident bytes and enforce bounded retention', t => {
  const { media, refs, state } = setup(t, { maxRecords: 2 });
  const first = media.ingest({
    refs, purpose: 'conversation-input', provenance, kind: 'screenshot',
    mime: 'image/png', bytes: syntheticPng(), ttlMs: 100,
  });
  assert.equal(media.stats().liveRecords, 1);
  assert.equal(media.stats().retainedBytes > 0, true);
  assert.equal(media.revoke({ refs, id: first.id }), true);
  assert.equal(media.stats().retainedBytes, 0);
  assert.equal(media.purge(), 1);
  assert.equal(media.stats().records, 0);
  assert.throws(() => media.read({ refs, id: first.id }), /rejected/);

  const second = media.ingest({
    refs, purpose: 'conversation-input', provenance, kind: 'screenshot',
    mime: 'image/png', bytes: syntheticPng(), ttlMs: 50,
  });
  const third = media.ingest({
    refs, purpose: 'conversation-input', provenance, kind: 'screenshot',
    mime: 'image/png', bytes: syntheticPng({ red: 2 }), ttlMs: 50,
  });
  assert.throws(() => media.ingest({
    refs, purpose: 'conversation-input', provenance, kind: 'screenshot',
    mime: 'image/png', bytes: syntheticPng(),
  }), /rejected/);
  state.time += 50;
  assert.throws(() => media.read({ refs, id: second.id }), /rejected/);
  assert.equal(media.stats().retainedBytes, 0);
  assert.equal(media.stats().records, 0);
  assert.equal(media.purge(), 0);
  const afterPurge = media.ingest({
    refs, purpose: 'conversation-input', provenance, kind: 'screenshot',
    mime: 'image/png', bytes: syntheticPng(),
  });
  assert.ok(media.stats().retainedBytes > 0);
  media.close();
  assert.equal(media.stats().records, 0);
  assert.equal(media.stats().retainedBytes, 0);
  assert.throws(() => media.read({ refs, id: afterPurge.id }), /rejected/);
  assert.throws(() => media.ingest({
    refs, purpose: 'conversation-input', provenance, kind: 'screenshot',
    mime: 'image/png', bytes: syntheticPng(),
  }), /rejected/);
});

test('structural validation enforces Ogg CRC and rejects truncated/corrupt media before codec', async t => {
  const png = syntheticPng();
  const ogg = syntheticOggOpus();
  assert.equal(validateMediaBytes('screenshot', 'image/png', png), true);
  assert.equal(validateMediaBytes('audio', 'audio/ogg', ogg), true);
  assert.equal(ogg.readUInt32LE(22), 3162937710);

  const truncated = Buffer.alloc(33);
  png.copy(truncated, 0, 8); // legacy weak check accepted signature + IHDR only
  truncated.write('IHDR', 12, 'ascii');
  assert.throws(() => validateMediaBytes('screenshot', 'image/png', truncated), /rejected/);
  const corruptPng = Buffer.from(png);
  corruptPng[corruptPng.length - 1] ^= 1;
  assert.throws(() => validateMediaBytes('screenshot', 'image/png', corruptPng), /rejected/);
  const corruptOgg = Buffer.from(ogg);
  corruptOgg[corruptOgg.length - 1] ^= 1;
  assert.throws(() => validateMediaBytes('audio', 'audio/ogg', corruptOgg), /rejected/);
  assert.throws(() => validateMediaBytes('audio', 'audio/ogg', ogg.subarray(0, ogg.length - 4)), /rejected/);
  assert.throws(() => validateMediaBytes('screenshot', 'image/png', 'A'.repeat(MAX_MEDIA_BYTES * 2)), /rejected/);

  const { media, refs } = setup(t);
  let codecCalls = 0;
  const result = await mediaTurn(media, refs, {
    codec: { async modelInput() { codecCalls++; return 'must not run'; } },
    fetchAttachment: async () => ({ type: 'image', mime: 'image/png', bytes: truncated }),
    model: async () => ({ text: 'must not run' }),
  });
  assert.equal(result.result.status, 'fallback');
  assert.equal(result.result.reply.text, UNSUPPORTED_MEDIA_TEXT);
  assert.equal(codecCalls, 0);
  assert.throws(() => media.ingest({
    refs, purpose: 'conversation-input', provenance, kind: 'screenshot',
    mime: 'image/png', bytes: truncated,
  }), /rejected/);
  assert.throws(() => media.ingest({
    refs, purpose: 'conversation-input', provenance, kind: 'audio',
    mime: 'audio/ogg', bytes: corruptOgg,
  }), /rejected/);
});

test('live read consent expiry and revocation are enforced before and after every async boundary', async t => {
  let denyRead = true;
  let codecCalls = 0;
  const first = setup(t, {
    authorize: context => !(denyRead && context.action === 'read'),
  });
  await assert.rejects(mediaTurn(first.media, first.refs, {
    codec: { async modelInput() { codecCalls++; return 'must not run'; } },
  }), /rejected/);
  assert.equal(codecCalls, 0);

  const expiry = setup(t);
  let sawPermitted = true;
  let modelCalls = 0;
  await assert.rejects(mediaTurn(expiry.media, expiry.refs, {
    inputTtlMs: 10,
    codec: {
      async modelInput(attachment, context) {
        assert.equal(attachment.bytes, syntheticPng().toString('base64'));
        assert.equal(context.permitted(), true);
        expiry.state.time += 100;
        sawPermitted = context.permitted();
        return 'content';
      },
    },
    model: async () => { modelCalls++; return { text: 'must not run' }; },
  }), /rejected/);
  assert.equal(sawPermitted, false);
  assert.equal(modelCalls, 0);

  const revokedCodec = setup(t);
  let revokedModel = 0;
  await assert.rejects(mediaTurn(revokedCodec.media, revokedCodec.refs, {
    codec: {
      async modelInput() {
        revokedCodec.state.allowed = false;
        return 'content';
      },
    },
    model: async () => { revokedModel++; return { text: 'must not run' }; },
  }), /rejected/);
  assert.equal(revokedModel, 0);

  const revokedModelFixture = setup(t);
  let modelRan = 0;
  await assert.rejects(mediaTurn(revokedModelFixture.media, revokedModelFixture.refs, {
    model: async () => {
      modelRan++;
      revokedModelFixture.state.allowed = false;
      return { text: 'answer after revocation during model' };
    },
  }), /rejected/);
  assert.equal(modelRan, 1);

  const revokedSynth = setup(t);
  let synthRan = 0;
  await assert.rejects(mediaTurn(revokedSynth.media, revokedSynth.refs, {
    allowVoice: true,
    fetchAttachment: async () => ({
      type: 'audio', mime: 'audio/ogg', ptt: true, bytes: syntheticOggOpus(), caption: '',
    }),
    codec: {
      async modelInput() { return 'transcript'; },
      async synthesize() {
        synthRan++;
        revokedSynth.state.allowed = false;
        return { voice: syntheticOggOpus().toString('base64') };
      },
      voiceBody() { return true; },
    },
    model: async () => ({ text: 'voice answer' }),
  }), /rejected/);
  assert.equal(synthRan, 1);
});

test('model-supplied voice artifacts obey the same outbound policy as synthesized voice', async t => {
  const { media, refs } = setup(t);
  const voiceArtifact = {
    kind: 'voice-note', mime: 'audio/ogg', bytes: syntheticOggOpus(), caption: '',
  };
  for (const [raw, allowVoice] of [
    [{ type: 'image', mime: 'image/png', bytes: syntheticPng(), caption: '' }, false],
    [{ type: 'image', mime: 'image/png', bytes: syntheticPng(), caption: '' }, true],
    [{ type: 'audio', mime: 'audio/ogg', ptt: true, bytes: syntheticOggOpus(), caption: '' }, false],
  ]) {
    const result = await mediaTurn(media, refs, {
      allowVoice,
      fetchAttachment: async () => raw,
      model: async () => ({ text: 'Accessible fallback answer', artifact: voiceArtifact }),
    });
    assert.equal(result.result.reply.kind, 'text');
    assert.equal(result.result.reply.text, 'Accessible fallback answer');
    assert.equal(result.result.reply.phase, 'fallback');
  }
  const allowed = await mediaTurn(media, refs, {
    allowVoice: true,
    fetchAttachment: async () => ({
      type: 'audio', mime: 'audio/ogg', ptt: true, bytes: syntheticOggOpus(), caption: '',
    }),
    model: async () => ({ text: 'Voice answer', artifact: voiceArtifact }),
  });
  assert.equal(allowed.result.reply.kind, 'artifact');
  assert.equal(allowed.result.reply.record.kind, 'voice-note');
  assert.equal(allowed.result.reply.phase, 'reply');
});

test('trusted refs and provenance are snapshotted before callbacks and mutation during fetch cannot retarget replies', async t => {
  const { media, refs, secret, state } = setup(t);
  const refsB = deriveRefs(secret, rawScope({ audience: 'audience-b' }));
  const mutableRefs = { ...refs };
  const mutableProvenance = { adapter: 'whatsapp', source: 'synthetic' };
  const seenAuthorizeRefs = [];
  const mutating = setup(t, {
    authorize: context => {
      seenAuthorizeRefs.push({ ...context.refs });
      mutableRefs.audience = refsB.audience;
      mutableProvenance.adapter = 'discord';
      mutableProvenance.source = 'live';
      return true;
    },
  });
  let claimedRefs;
  const turn = await runMediaTurn({
    media: mutating.media,
    refs: mutableRefs,
    platform: 'whatsapp',
    provenance: mutableProvenance,
    claim: async ({ refs: claimRefs }) => { claimedRefs = claimRefs; return 'ticket-snapshot'; },
    fetchAttachment: async () => {
      mutableRefs.audience = refsB.audience;
      mutableProvenance.adapter = 'discord';
      mutableProvenance.source = 'live';
      return { type: 'image', mime: 'image/png', bytes: syntheticPng(), caption: 'snapshot' };
    },
    codec: scriptedCodec(),
    model: async () => ({ text: 'snapshot answer' }),
  });
  assert.equal(turn.status, 'done');
  assert.equal(claimedRefs.audience, refs.audience);
  assert.equal(seenAuthorizeRefs.every(ctx => ctx.audience === refs.audience), true);
  assert.equal(turn.input.provenance.adapter, 'whatsapp');
  assert.equal(turn.input.refs.audience, refs.audience);
  const sent = [];
  await assert.rejects(deliverReply({
    media: mutating.media, refs: mutableRefs, reply: turn.reply, platform: 'whatsapp',
    send: payload => { sent.push(payload); return true; },
  }), /rejected/);
  assert.equal(sent.length, 0);
  await assert.rejects(deliverReply({
    media: mutating.media, refs: refsB, reply: turn.reply, platform: 'whatsapp',
    send: payload => { sent.push(payload); return true; },
  }), /rejected/);
  assert.equal(await deliverReply({
    media: mutating.media, refs, reply: turn.reply, platform: 'whatsapp',
    send: payload => { sent.push(payload); return true; },
  }), true);
  assert.deepEqual(sent, [{ kind: 'text', text: 'snapshot answer' }]);

  // Provenance adapter must match platform before any authorization callback.
  const mismatch = setup(t, { authorize: () => { throw Error('must not run'); } });
  await assert.rejects(runMediaTurn({
    media: mismatch.media,
    refs: mismatch.refs,
    platform: 'whatsapp',
    provenance: { adapter: 'discord', source: 'synthetic' },
    claim: async () => assert.fail('must not claim'),
    fetchAttachment: async () => assert.fail('must not fetch'),
    codec: scriptedCodec(),
    model: async () => ({ text: 'no' }),
  }), /rejected/);
});

test('input revocation expiry or read denial invalidates pending text and artifact replies before delivery', async t => {
  for (const kind of ['text', 'artifact']) {
    const revoked = setup(t);
    const turn = await mediaTurn(revoked.media, revoked.refs, {
      model: async () => kind === 'text'
        ? { text: 'pending text answer' }
        : {
            text: 'pending artifact answer',
            artifact: { kind: 'screenshot', mime: 'image/png', bytes: syntheticPng({ red: 11 }), caption: 'a' },
          },
    });
    assert.equal(turn.result.reply.kind, kind === 'text' ? 'text' : 'artifact');
    assert.equal(revoked.media.revoke({ refs: revoked.refs, id: turn.result.input.id }), true);
    const sent = [];
    await assert.rejects(deliverReply({
      media: revoked.media, refs: revoked.refs, reply: turn.result.reply, platform: 'whatsapp',
      send: payload => { sent.push(payload); return true; },
    }), /rejected/);
    assert.equal(sent.length, 0);

    const expired = setup(t);
    const expiring = await mediaTurn(expired.media, expired.refs, {
      inputTtlMs: 50,
      replyTtlMs: 1000,
      model: async () => kind === 'text'
        ? { text: 'expiring input text' }
        : {
            text: 'expiring input artifact',
            artifact: { kind: 'screenshot', mime: 'image/png', bytes: syntheticPng({ red: 12 }), caption: 'a' },
          },
    });
    expired.state.time += 50;
    const expiringSent = [];
    await assert.rejects(deliverReply({
      media: expired.media, refs: expired.refs, reply: expiring.result.reply, platform: 'whatsapp',
      send: payload => { expiringSent.push(payload); return true; },
    }), /rejected/);
    assert.equal(expiringSent.length, 0);

    let denyRead = false;
    const denied = setup(t, { authorize: context => !(denyRead && context.action === 'read') });
    const deniedTurn = await mediaTurn(denied.media, denied.refs, {
      model: async () => kind === 'text'
        ? { text: 'denied read text' }
        : {
            text: 'denied read artifact',
            artifact: { kind: 'screenshot', mime: 'image/png', bytes: syntheticPng({ red: 13 }), caption: 'a' },
          },
    });
    denyRead = true;
    const deniedSent = [];
    await assert.rejects(deliverReply({
      media: denied.media, refs: denied.refs, reply: deniedTurn.result.reply, platform: 'whatsapp',
      send: payload => { deniedSent.push(payload); return true; },
    }), /rejected/);
    assert.equal(deniedSent.length, 0);
  }
});

test('voice policy is re-evaluated after synthesis and before voice artifact delivery', async t => {
  let voiceAllowed = true;
  const policy = () => voiceAllowed;
  const { media, refs } = setup(t);
  let voiceBodyCalls = 0;
  const revokedDuringSynth = await mediaTurn(media, refs, {
    allowVoice: policy,
    fetchAttachment: async () => ({
      type: 'audio', mime: 'audio/ogg', ptt: true, bytes: syntheticOggOpus(), caption: '',
    }),
    codec: {
      async modelInput() { return 'transcript'; },
      async synthesize() {
        voiceAllowed = false;
        return { voice: syntheticOggOpus({ serial: 0x222 }).toString('base64') };
      },
      voiceBody() { voiceBodyCalls++; return true; },
    },
    model: async () => ({ text: 'Accessible voice fallback' }),
  });
  assert.equal(revokedDuringSynth.result.reply.kind, 'text');
  assert.equal(revokedDuringSynth.result.reply.text, 'Accessible voice fallback');
  assert.equal(voiceBodyCalls, 0);
  const fallbackSent = [];
  await deliverReply({
    media, refs, reply: revokedDuringSynth.result.reply, platform: 'whatsapp',
    send: payload => { fallbackSent.push(payload); return true; },
  });
  assert.deepEqual(fallbackSent, [{ kind: 'text', text: 'Accessible voice fallback' }]);

  voiceAllowed = true;
  const created = await mediaTurn(media, refs, {
    allowVoice: policy,
    fetchAttachment: async () => ({
      type: 'audio', mime: 'audio/ogg', ptt: true, bytes: syntheticOggOpus(), caption: '',
    }),
    codec: {
      async modelInput() { return 'transcript'; },
      async synthesize() { return { voice: syntheticOggOpus({ serial: 0x333 }).toString('base64') }; },
      voiceBody() { voiceBodyCalls++; return true; },
    },
    model: async () => ({ text: 'Voice answer text' }),
  });
  assert.equal(created.result.reply.kind, 'artifact');
  assert.equal(created.result.reply.record.kind, 'voice-note');
  voiceAllowed = false;
  const delivered = [];
  assert.equal(await deliverReply({
    media, refs, reply: created.result.reply, platform: 'whatsapp',
    send: payload => { delivered.push(payload); return true; },
  }), true);
  assert.deepEqual(delivered, [{ kind: 'text', text: 'Voice answer text' }]);
  await assert.rejects(deliverReply({
    media, refs, reply: created.result.reply, platform: 'whatsapp',
    send: payload => { delivered.push(payload); return true; },
  }), /rejected/);
  assert.equal(delivered.length, 1);

  // General reply consent withdrawn alongside voice permission denies release,
  // including the text fallback; zero adapter calls.
  let voiceAllowedBoth = true;
  const gate = { denyReply: false };
  const dynamic = setup(t, {
    authorize: context => !(gate.denyReply && context.action === 'reply'),
  });
  const revokedBoth = await mediaTurn(dynamic.media, dynamic.refs, {
    allowVoice: () => voiceAllowedBoth,
    fetchAttachment: async () => ({
      type: 'audio', mime: 'audio/ogg', ptt: true, bytes: syntheticOggOpus(), caption: '',
    }),
    codec: {
      async modelInput() { return 'transcript'; },
      async synthesize() {
        voiceAllowedBoth = false;
        return { voice: syntheticOggOpus().toString('base64') };
      },
      voiceBody() { return true; },
    },
    model: async () => ({ text: 'Voice answer text 2' }),
  });
  assert.equal(revokedBoth.result.reply.kind, 'text');
  gate.denyReply = true;
  const bothSent = [];
  await assert.rejects(deliverReply({
    media: dynamic.media, refs: dynamic.refs, reply: revokedBoth.result.reply, platform: 'whatsapp',
    send: payload => { bothSent.push(payload); return true; },
  }), /rejected/);
  assert.equal(bothSent.length, 0);
});

test('reply consent withdrawal denies plain, artifact and event-only fallback delivery with zero adapter calls', async t => {
  const gate = { denyReply: false };
  const { media, refs } = setup(t, {
    authorize: context => !(gate.denyReply && context.action === 'reply'),
  });
  const sent = [];
  const send = payload => { sent.push(payload); return true; };

  const textTurn = await mediaTurn(media, refs, {
    model: async () => ({ text: 'plain reply' }),
  });
  gate.denyReply = true;
  await assert.rejects(deliverReply({
    media, refs, reply: textTurn.result.reply, platform: 'whatsapp', send,
  }), /rejected/);
  assert.equal(sent.length, 0);

  gate.denyReply = false;
  const artifactTurn = await mediaTurn(media, refs, {
    model: async () => ({
      text: 'artifact reply',
      artifact: { kind: 'screenshot', mime: 'image/png', bytes: syntheticPng({ red: 31 }), caption: 'a' },
    }),
  });
  assert.equal(artifactTurn.result.reply.kind, 'artifact');
  gate.denyReply = true;
  await assert.rejects(deliverReply({
    media, refs, reply: artifactTurn.result.reply, platform: 'whatsapp', send,
  }), /rejected/);
  assert.equal(sent.length, 0);

  gate.denyReply = false;
  const eventFallback = await mediaTurn(media, refs, {
    fetchAttachment: async () => ({ type: 'video', mime: 'video/mp4', bytes: Buffer.from('x') }),
  });
  assert.equal(eventFallback.result.status, 'fallback');
  gate.denyReply = true;
  await assert.rejects(deliverReply({
    media, refs, reply: eventFallback.result.reply, platform: 'whatsapp', send,
  }), /rejected/);
  assert.equal(sent.length, 0);
  gate.denyReply = false;
  assert.equal(await deliverReply({
    media, refs, reply: eventFallback.result.reply, platform: 'whatsapp', send,
  }), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, UNSUPPORTED_MEDIA_TEXT);

  const inputFallback = await mediaTurn(media, refs, {
    codec: { async modelInput() { throw Error('codec unavailable'); } },
    model: async () => ({ text: 'must not run' }),
  });
  assert.equal(inputFallback.result.status, 'fallback');
  gate.denyReply = true;
  sent.length = 0;
  await assert.rejects(deliverReply({
    media, refs, reply: inputFallback.result.reply, platform: 'whatsapp', send,
  }), /rejected/);
  assert.equal(sent.length, 0);
});

test('artifact delivery path cannot bypass bound reply, input liveness or one-shot checks', async t => {
  const { media, refs } = setup(t);
  const turn = await mediaTurn(media, refs, {
    model: async () => ({
      text: 'Bound artifact answer',
      artifact: { kind: 'screenshot', mime: 'image/png', bytes: syntheticPng({ red: 21 }), caption: 'a' },
    }),
  });
  assert.equal(turn.result.reply.kind, 'artifact');
  const sent = [];
  await assert.rejects(media.send({
    refs, id: turn.result.reply.record.id,
    send: payload => { sent.push(payload); return true; },
  }), /rejected/);
  assert.equal(sent.length, 0);
  await assert.rejects(deliverReply({
    media, refs, reply: turn.result.reply, platform: 'discord',
    send: payload => { sent.push(payload); return true; },
  }), /rejected/);
  assert.equal(sent.length, 0);
  assert.equal(await deliverReply({
    media, refs, reply: turn.result.reply, platform: 'whatsapp',
    send: payload => { sent.push(payload); return true; },
  }), true);
  assert.equal(sent.length, 1);
});

test('record count and reply TTL limits use the documented maximums; oversized synthesis is rejected before voiceBody', async t => {
  assert.equal(MAX_RECORD_COUNT, 128);
  const base = {
    enabled: true, synthetic: true, isolated: true,
    authorize: () => true, consent: () => true,
  };
  assert.throws(() => createMediaFixture({ ...base, maxRecords: MAX_RECORD_COUNT + 1 }), /unavailable/);
  const { media, refs, state } = setup(t, { defaultTtlMs: 100, maxTtlMs: 1000 });
  for (const badTtl of [MAX_MEDIA_TTL_MS + 1, 1001, 0, -1, 1.5]) {
    await assert.rejects(mediaTurn(media, refs, {
      replyTtlMs: badTtl,
      fetchAttachment: async () => ({ type: 'video', mime: 'video/mp4', bytes: Buffer.from('x') }),
    }), /rejected/);
    await assert.rejects(mediaTurn(media, refs, {
      inputTtlMs: badTtl,
    }), /rejected/);
  }
  const bounded = await mediaTurn(media, refs, {
    replyTtlMs: 500,
    model: async () => ({ text: 'bounded text' }),
  });
  state.time += 500;
  await assert.rejects(deliverReply({
    media, refs, reply: bounded.result.reply, platform: 'whatsapp',
    send: () => assert.fail('expired text must not send'),
  }), /rejected/);

  const small = setup(t, { maxBytes: 256 });
  let voiceBodyCalls = 0;
  const oversized = await mediaTurn(small.media, small.refs, {
    allowVoice: true,
    fetchAttachment: async () => ({
      type: 'audio', mime: 'audio/ogg', ptt: true, bytes: syntheticOggOpus(), caption: '',
    }),
    codec: {
      async modelInput() { return 'transcript'; },
      async synthesize() { return { voice: 'A'.repeat(1024) }; },
      voiceBody() { voiceBodyCalls++; return true; },
    },
    model: async () => ({ text: 'Oversized voice fallback' }),
  });
  assert.equal(oversized.result.reply.kind, 'text');
  assert.equal(oversized.result.reply.text, 'Oversized voice fallback');
  assert.equal(voiceBodyCalls, 0);
});

test('real bridge media adapter validates trusted synthetic input without network or live codes', async t => {
  const bridgeMedia = bridgeImport.module;
  if (!bridgeMedia) {
    if (requireRealCodec) assert.fail(`Required bridge media dependency missing: ${bridgeImport.missing}`);
    return t.skip(bridgeImport.missing);
  }
  const png = syntheticPng();
  const sha = createHash('sha256').update(png).digest();
  const collected = await bridgeMedia.collectAttachment({
    type: 'image',
    part: { mimetype: 'image/png', fileLength: png.length, fileSha256: sha, caption: 'synthetic' },
  }, async () => Readable.from([png]));
  assert.equal(collected.type, 'image');
  assert.equal(collected.mime, 'image/png');
  assert.equal(collected.caption, 'synthetic');
  assert.equal(collected.bytes, png.toString('base64'));
  let downloads = 0;
  await assert.rejects(bridgeMedia.collectAttachment({
    type: 'document',
    part: { mimetype: 'application/x-msdownload', fileLength: 4, fileSha256: Buffer.alloc(32) },
  }, async () => { downloads++; return Readable.from([Buffer.from('evil')]); }));
  await assert.rejects(bridgeMedia.collectAttachment({
    type: 'document',
    part: { mimetype: 'text/plain', fileLength: MAX_MEDIA_BYTES + 1, fileSha256: Buffer.alloc(32) },
  }, async () => { downloads++; return Readable.from([Buffer.from('evil')]); }), { code: 'SIZE' });
  assert.equal(downloads, 0);
});

test('real codec path: synthetic screenshot, voice note and ordinary audio through bridge/media', {
  skip: realCodecSkip && !requireRealCodec ? realCodecSkip : false,
}, async t => {
  if (realCodecSkip) {
    if (requireRealCodec) assert.fail(`Required real codec prerequisites missing: ${realCodecSkip}`);
    return t.skip(realCodecSkip);
  }
  const bridgeMedia = bridgeImport.module;
  const ff = (args, input) => execFileSync('ffmpeg', ['-v', 'error', ...args, 'pipe:1'], {
    input, maxBuffer: 16_000_000,
  });
  const syntheticPcm = ff(['-f', 'ogg', '-i', 'pipe:0', '-f', 's16le'], syntheticOggOpus());
  assert.ok(syntheticPcm.length > 0);
  const sine = ['-f', 'lavfi', '-i', 'sine=frequency=729:duration=0.3'];
  const color = ['-f', 'lavfi', '-i', 'color=blue:size=32x24:duration=0.1'];
  const png = ff([...color, '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png']);
  const ogg = ff([...sine, '-c:a', 'libopus', '-f', 'ogg']);
  const { media, refs } = setup(t);
  const speech = { stt: 'fixture', tts: 'fixture', voice: 'mock' };
  const fetchImpl = async (url, { body }) => {
    assert.equal(new Headers(body?.headers).has('authorization'), false);
    if (url.endsWith('/transcriptions')) return Response.json({ text: 'spoken support note' });
    if (url.endsWith('/speech')) {
      const wav = ff([...sine, '-f', 'wav']);
      wav.writeUInt32LE(wav.length - 8, 4);
      wav.writeUInt32LE(wav.length - wav.indexOf('data') - 8, wav.indexOf('data') + 4);
      return new Response(wav);
    }
    throw Error('unexpected provider URL');
  };
  const codec = {
    modelInput: bridgeMedia.modelInput,
    synthesize: bridgeMedia.synthesize,
    voiceBody: bridgeMedia.voiceBody,
  };
  const screenshot = await mediaTurn(media, refs, {
    codec,
    speech,
    fetchImpl,
    fetchAttachment: async () => ({
      type: 'image', mime: 'image/png', bytes: png, caption: 'VPN screenshot',
    }),
    model: async content => {
      assert.ok(Array.isArray(content));
      assert.equal(content[0].text, 'VPN screenshot');
      assert.match(content[1].image_url.url, /^data:image\/jpeg;base64,/);
      return { text: 'Screenshot read.' };
    },
  });
  assert.equal(screenshot.result.reply.kind, 'text');
  const voice = await mediaTurn(media, refs, {
    codec,
    speech,
    fetchImpl,
    allowVoice: true,
    fetchAttachment: async () => ({
      type: 'audio', mime: 'audio/ogg', ptt: true, bytes: ogg, caption: 'voice note',
    }),
    model: async content => {
      assert.equal(String(content).includes('spoken support note'), true);
      return { text: 'Spoken reply.' };
    },
  });
  assert.equal(voice.result.reply.kind, 'artifact');
  assert.equal(voice.result.reply.record.kind, 'voice-note');
  const sent = [];
  await deliverReply({
    media, refs, reply: voice.result.reply, platform: 'whatsapp',
    send: payload => { sent.push(payload); return true; },
  });
  assert.equal(sent[0].kind, 'voice-note');
  assert.equal(bridgeMedia.voiceBody({ voice: sent[0].bytes.toString('base64') }).ptt, true);
  const decoded = ff(['-f', 'ogg', '-i', 'pipe:0', '-f', 's16le'], sent[0].bytes);
  assert.ok(decoded.length > 1000);

  // The real codec rejects a truncated PNG even when it carries the old magic prefix.
  const truncated = Buffer.alloc(33);
  syntheticPng().copy(truncated, 0, 8);
  truncated.write('IHDR', 12, 'ascii');
  await assert.rejects(bridgeMedia.modelInput({
    type: 'image', mime: 'image/png', caption: 'truncated',
    bytes: truncated.toString('base64'),
  }, { permitted: () => true }));

  const ordinary = await mediaTurn(media, refs, {
    codec,
    speech,
    fetchImpl,
    allowVoice: true,
    fetchAttachment: async () => ({
      type: 'audio', mime: 'audio/ogg', ptt: false, bytes: ogg, caption: 'ordinary audio file',
    }),
    model: async (content, meta) => {
      assert.equal(meta.kind, 'audio');
      assert.equal(String(content).includes('spoken support note'), true);
      return { text: 'Text answer for ordinary audio.' };
    },
  });
  assert.equal(ordinary.result.input.kind, 'audio');
  assert.equal(ordinary.result.reply.kind, 'text');
  assert.equal(ordinary.result.reply.text, 'Text answer for ordinary audio.');
});

for (const ack of [null, undefined, 0, 'sent', 1, { ok: true }, false]) {
  test(`only literal true acknowledges artifacts and replies; quarantine ${JSON.stringify(ack)}`, async t => {
    const { media, refs } = setup(t);
    t.after(() => media.close());
    const artifact = media.ingest({
      refs, purpose: 'reply-artifact', provenance, kind: 'image', mime: 'image/png', bytes: syntheticPng(),
    });
    const { result } = await mediaTurn(media, refs);
    for (const deliver of [
      send => media.send({ refs, id: artifact.id, send }),
      send => deliverReply({ media, refs, reply: result.reply, send }),
    ]) {
      let calls = 0;
      await assert.rejects(deliver(async () => { calls++; return ack; }), /rejected/);
      await assert.rejects(deliver(() => { calls++; return true; }), /rejected/);
      assert.equal(calls, 1);
    }
  });
}
