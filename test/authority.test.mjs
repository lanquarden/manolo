import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import {
  ADMISSION_HEADER, DEFAULT_SKEW_MS, DEFAULT_SKEW_MS as SKEW, DEFAULT_TTL_MS, MAX_INPUT_BYTES, MAX_SKEW_MS,
  MAX_TOKEN_BYTES, MAX_TTL_MS, OWNER_HEADER, PURPOSE, VERSION, createAdmission,
} from '../src/authority.mjs';

const NOW = 1_800_000_000_000;
const turn = 'turn-1';
const owner = 'owner-a';
const agent = 'primary';
const text = 'Turn on the kitchen light';
const digest = value => createHash('sha256').update(value, 'utf8').digest('hex');

const current = generateKeyPairSync('ed25519');
const rotated = generateKeyPairSync('ed25519');
const spki = pair => pair.publicKey.export({ format: 'jwk' });
const jwk = (pair, kid) => ({ ...spki(pair), kid });
const publicKeys = [jwk(rotated, 'k2'), jwk(current, 'k1')];

// One authority that mints and verifies under a pinned clock, so every window in this file is arithmetic.
const authority = (clock = NOW) => createAdmission({ privateKey: current.privateKey, publicKeys, now: () => clock });
const mint = (overrides = {}) => authority().mint({ turn, owner, agent, input: text, ...overrides });
const request = (overrides = {}) => ({ token: mint(), turn, agent, input: text, ...overrides });

function refuses(run, reason) {
  assert.throws(run, error => {
    assert.equal(error.statusCode, 403, `expected 403 for ${reason}`);
    assert.equal(error.reason, reason);
    assert.equal(error.message, 'Admission refused');
    return true;
  });
}

// A token whose bytes we choose but whose signature is real, used to reach the checks that sit behind the signature.
function forge(payload, { kid = 'k1', privateKey = current.privateKey } = {}) {
  const bytes = Buffer.from(payload, 'ascii');
  return `${kid}.${bytes.toString('base64url')}.${sign(null, bytes, privateKey).toString('base64url')}`;
}

function canonical(overrides = {}) {
  const claims = {
    v: VERSION, purpose: PURPOSE, kid: 'k1', turn, owner, agent, input: digest(text),
    iat: NOW, exp: NOW + DEFAULT_TTL_MS, ...overrides,
  };
  return `v=${claims.v}&purpose=${claims.purpose}&kid=${claims.kid}&turn=${claims.turn}&owner=${claims.owner}` +
    `&agent=${claims.agent}&input=${claims.input}&iat=${claims.iat}&exp=${claims.exp}`;
}

const payloadOf = token => Buffer.from(token.split('.')[1], 'base64url').toString('ascii');

test('the exported contract names are the ones both sides match on', () => {
  assert.equal(ADMISSION_HEADER, 'x-manolo-admission');
  assert.equal(OWNER_HEADER, 'x-manolo-owner');
  assert.equal(PURPOSE, 'manolo.admission');
  assert.equal(VERSION, 1);
  assert.equal(DEFAULT_SKEW_MS, SKEW);
  // Header names are compared case-insensitively by Node but written lowercase, and the bounded defaults must sit inside
  // the ceilings a verifier enforces, or the module would mint tokens it refuses.
  for (const header of [ADMISSION_HEADER, OWNER_HEADER]) assert.equal(header, header.toLowerCase());
  assert.ok(DEFAULT_TTL_MS > 0 && DEFAULT_TTL_MS <= MAX_TTL_MS);
  assert.ok(DEFAULT_SKEW_MS >= 0 && DEFAULT_SKEW_MS <= MAX_SKEW_MS);
  assert.ok(MAX_TOKEN_BYTES > 0 && MAX_INPUT_BYTES > 0);
});

test('a correctly minted token verifies and reports owner, kid and expiry', () => {
  assert.deepEqual(authority().verify(request()), { owner, kid: 'k1', exp: NOW + DEFAULT_TTL_MS });
});

test('the token is three canonical base64url segments with no padding', () => {
  const token = mint();
  const segments = token.split('.');
  assert.equal(segments.length, 3);
  assert.equal(segments[0], 'k1');
  for (const segment of segments.slice(1)) {
    assert.match(segment, /^[A-Za-z0-9_-]+$/);
    assert.equal(Buffer.from(segment, 'base64url').toString('base64url'), segment);
  }
});

test('the payload is canonical: fixed field order, no dependence on claim key order', () => {
  // Scrambled insertion order on both sides must not change one byte of the signed payload.
  const scrambled = authority();
  const first = scrambled.mint({ input: text, agent, owner, turn });
  const second = scrambled.mint({ turn, owner, agent, input: text });
  assert.equal(first, second);
  assert.equal(payloadOf(first),
    `v=1&purpose=manolo.admission&kid=k1&turn=${turn}&owner=${owner}&agent=${agent}` +
    `&input=${digest(text)}&iat=${NOW}&exp=${NOW + DEFAULT_TTL_MS}`);
});

test('minting is deterministic: a retried admission is the same token, not a second one', () => {
  assert.equal(mint(), mint());
  assert.equal(authority().verify(request()).exp, authority().verify(request()).exp);
});

test('verification is deterministic under a fixed clock', () => {
  const token = mint();
  const first = authority().verify({ token, turn, agent, input: text });
  const second = authority().verify({ token, turn, agent, input: text });
  assert.deepEqual(first, second);
});

test('a wrong turn, wrong agent or different input digest is refused', () => {
  refuses(() => authority().verify(request({ turn: 'turn-2' })), 'turn');
  refuses(() => authority().verify(request({ agent: 'family' })), 'agent');
  refuses(() => authority().verify(request({ input: 'Turn on the kitchen ligh' })), 'input');
  refuses(() => authority().verify(request({ input: `${text} ` })), 'input');
  // Two tabs, one turn id, different text: the digest is what makes the second submission refuse.
  refuses(() => authority().verify(request({ input: 'Turn off the kitchen light' })), 'input');
});

test('a device or transport principal is a signed owner too, because both are admitted by the relay', () => {
  // The Device API's principal is `device:<subject>` and a messaging turn's is `telegram:<userId>`/`discord:<userId>`
  // (design §3, §4, §7). The turn store accepts those owners, so a token that could not name them could never admit those
  // turns - and one that named them in a shape the store refuses would be worse still.
  for (const principal of ['device:pad-1', 'telegram:101', 'discord:123456789012345678']) {
    const token = authority().mint({ turn, owner: principal, agent, input: text });
    assert.equal(payloadOf(token).includes(`&owner=${principal}&`), true);
    assert.deepEqual(authority().verify({ token, turn, agent, input: text }),
      { owner: principal, kid: 'k1', exp: NOW + DEFAULT_TTL_MS });
  }
  // Exactly the shared principal grammar: one optional namespace out of the three, nothing else, and no second spelling
  // that the store would refuse after the token had already been accepted.
  for (const invalid of ['device:', 'device::pad', 'device:pad 1', 'device:pad:1', 'pad:1', 'device:device:pad', 'device:pad!',
    'telegram:', 'telegram:101:2', 'Telegram:101', 'slack:101', 'telegram:10 1', 'device:pad:x']) {
    assert.throws(() => authority().mint({ turn, owner: invalid, agent, input: text }), TypeError, `${invalid} is not an owner`);
    refuses(() => authority().verify({ token: forge(canonical({ owner: invalid })), turn, agent, input: text }), 'malformed');
  }
});

test('a device assertion is its own purpose, bound to one subject, agent, operation and turn', () => {
  const device = 'device:pad-1';
  const assertion = overrides => authority().mintDevice({ owner: device, agent, action: 'device.submit', turnId: turn, ...overrides });
  const token = assertion();
  assert.equal(token.split('.').length, 3);
  assert.equal(Buffer.from(token.split('.')[1], 'base64url').toString('ascii')
    .startsWith(`v=${VERSION}&purpose=manolo.device&kid=k1&action=device.submit&owner=${device}&agent=${agent}&digest=`), true);
  assert.deepEqual(authority().verifyDevice({ token, action: 'device.submit', agent, turnId: turn }),
    { owner: device, subject: 'pad-1', kid: 'k1', exp: NOW + DEFAULT_TTL_MS, action: 'device.submit' });
  // Each bound claim is what a replay cannot change: another subject's assertion, another agent, another operation, or
  // another turn is a different request and a refusal.
  for (const [claim, reason] of [
    [{ turnId: 'turn-2' }, 'turn'],
    [{ agent: 'canary' }, 'agent'],
    [{ action: 'device.get' }, 'action'],
    [{ action: 'device.read' }, 'action'],
    [{ turnId: 'not an id!' }, 'turn'],
  ]) {
    refuses(() => authority().verifyDevice({ token, action: 'device.submit', agent, turnId: turn, ...claim }), reason);
  }
  // Purpose separation runs both ways. An assertion and an admission have different canonical field orders, so each is
  // refused as malformed before the purpose is even read; an approval is the closest shape - the same nine fields - and is
  // refused on the purpose alone, which is the check that stops one purpose standing in for another.
  refuses(() => authority().verify({ token, turn, agent, input: text }), 'malformed');
  refuses(() => authority().verifyDevice({ token: mint(), action: 'device.submit', agent, turnId: turn }), 'malformed');
  const approval = authority().mintApproval({ owner: device, agent, action: 'runtime.enrol', digest: digest('x') });
  refuses(() => authority().verifyDevice({ token: approval, action: 'runtime.enrol', agent, turnId: turn }), 'purpose');
  refuses(() => authority().verifyApproval({ token, action: 'device.submit', agent, owner: device, digest: digest('x') }), 'purpose');
  // A window that is expired or a signature that is foreign is refused here too, before any claim is believed.
  const stale = createAdmission({ privateKey: current.privateKey, publicKeys, now: () => NOW - 2 * DEFAULT_TTL_MS });
  refuses(() => authority().verifyDevice({
    token: stale.mintDevice({ owner: device, agent, action: 'device.submit', turnId: turn }), action: 'device.submit', agent, turnId: turn,
  }), 'expired');
  const [kid, payload, signature] = token.split('.');
  const stranger = generateKeyPairSync('ed25519');
  refuses(() => authority().verifyDevice({
    token: `${kid}.${payload}.${sign(null, Buffer.from(payload, 'base64url'), stranger.privateKey).toString('base64url')}`,
    action: 'device.submit', agent, turnId: turn,
  }), 'signature');
  // A minter only mints for a device principal, a known operation, a turn and a bounded lifetime. A relay that could sign
  // a browser owner into a device assertion would be a wider token than the ingress has any reason to hold.
  for (const invalid of [
    { owner: 'owner-a' }, { owner: 'telegram:101' }, { owner: 'pad-1' }, { owner: 'device:' },
    { action: 'device.scan' }, { action: 'runtime.enrol' }, { turnId: 'not an id!' }, { turnId: undefined }, { agent: 'not an agent!' },
  ]) {
    assert.throws(() => assertion(invalid), TypeError, JSON.stringify(invalid));
  }
  assert.throws(() => assertion({ ttlMs: MAX_TTL_MS + 1 }), RangeError);
  assert.throws(() => assertion({ ttlMs: 0 }), RangeError);
});

test('a missing expected turn, agent or input refuses instead of skipping the check', () => {
  const token = mint();
  refuses(() => authority().verify({ token, agent, input: text }), 'turn');
  refuses(() => authority().verify({ token, turn, input: text }), 'agent');
  refuses(() => authority().verify({ token, turn, agent }), 'input');
  refuses(() => authority().verify({ token, turn: 7, agent, input: text }), 'turn');
});

test('a wrong purpose is refused even though the signature is genuine', () => {
  refuses(() => authority().verify(request({ purpose: 'manolo.publish' })), 'purpose');
  const other = forge(canonical({ purpose: 'manolo.publish' }));
  refuses(() => authority().verify({ token: other, turn, agent, input: text }), 'purpose');
});

test('an unknown kid is refused before anything is believed', () => {
  const unknown = forge(canonical({ kid: 'k9' }), { kid: 'k9' });
  refuses(() => authority().verify({ token: unknown, turn, agent, input: text }), 'unknown_key');
  refuses(() => authority().verify({ ...request(), token: mint().replace(/^k1/, 'k9') }), 'unknown_key');
});

test('a tampered payload with a valid-looking signature is refused', () => {
  const token = mint();
  const [kid, , signature] = token.split('.');
  // Same length, different owner: only the signature can tell, and it does.
  const tampered = payloadOf(token).replace(`owner=${owner}`, 'owner=owner-b');
  const bytes = Buffer.from(tampered, 'ascii');
  refuses(() => authority().verify({ ...request(), token: `${kid}.${bytes.toString('base64url')}.${signature}` }), 'signature');
});

test('a signature made with a key that is not published is refused', () => {
  const stranger = generateKeyPairSync('ed25519');
  const foreign = forge(canonical(), { privateKey: stranger.privateKey });
  refuses(() => authority().verify({ token: foreign, turn, agent, input: text }), 'signature');
});

test('a payload signed under one kid but shipped under another is refused', () => {
  // Both kids are published, so the signature verifies against k2 - but the signed claim says k1, so the pair of keys
  // cannot be swapped to reuse an admission under a second key id.
  const swapped = forge(canonical({ kid: 'k1' }), { kid: 'k2', privateKey: rotated.privateKey });
  refuses(() => authority().verify({ token: swapped, turn, agent, input: text }), 'kid_mismatch');
});

test('garbage is refused as malformed, never as an accident of parsing', () => {
  const token = mint();
  for (const garbage of ['', 'a', 'a.b', `${token}.extra`, 'k1..', `.${token.split('.')[1]}.x`, 42, null, {}, [],
    'k1.!!!!.!!!!', token.toUpperCase(), `k1.${'A'.repeat(MAX_TOKEN_BYTES)}.x`, token.replace('.', '.').concat('=')]) {
    refuses(() => authority().verify({ token: garbage, turn, agent, input: text }), 'malformed');
  }
});

test('a payload that is not in canonical order is refused even when correctly signed', () => {
  const reordered = `purpose=${PURPOSE}&v=${VERSION}&kid=k1&turn=${turn}&owner=${owner}&agent=${agent}` +
    `&input=${digest(text)}&iat=${NOW}&exp=${NOW + DEFAULT_TTL_MS}`;
  refuses(() => authority().verify({ token: forge(reordered), turn, agent, input: text }), 'malformed');
  // JSON, an extra field, a dropped field and a renamed field are all different bytes for the same claims.
  for (const payload of [
    JSON.stringify({ v: VERSION, purpose: PURPOSE, kid: 'k1', turn, owner, agent, input: digest(text), iat: NOW, exp: NOW + 1 }),
    `${canonical()}&extra=1`,
    canonical().replace(/&exp=\d+$/, ''),
    canonical().replace('&owner=', '&subject='),
    canonical({ iat: '01800000000000' }),
    canonical({ exp: '0x10' }),
  ]) {
    refuses(() => authority().verify({ token: forge(payload), turn, agent, input: text }), 'malformed');
  }
});

test('an expired token is refused, and one inside the skew window is not', () => {
  const short = authority().mint({ turn, owner, agent, input: text, ttlMs: 60_000 });
  const at = clock => createAdmission({ privateKey: current.privateKey, publicKeys, now: () => clock });
  const expiry = NOW + 60_000;
  assert.deepEqual(at(expiry + DEFAULT_SKEW_MS).verify({ token: short, turn, agent, input: text }),
    { owner, kid: 'k1', exp: expiry });
  refuses(() => at(expiry + DEFAULT_SKEW_MS + 1).verify({ token: short, turn, agent, input: text }), 'expired');
  refuses(() => at(NOW + 400_000).verify({ token: mint(), turn, agent, input: text }), 'expired');
  // Skew is an argument, so a stricter verifier can refuse sooner, but never beyond the ceiling.
  refuses(() => at(expiry + 1).verify({ token: short, turn, agent, input: text, skewMs: 0 }), 'expired');
});

test('a token issued too far in the future is refused', () => {
  const ahead = createAdmission({ privateKey: current.privateKey, publicKeys, now: () => NOW + 300_000 });
  const future = ahead.mint({ turn, owner, agent, input: text });
  refuses(() => authority().verify({ token: future, turn, agent, input: text }), 'not_yet_valid');
  // Inside one skew interval it is accepted: the two pods have different clocks, not different opinions.
  assert.equal(createAdmission({ privateKey: current.privateKey, publicKeys, now: () => NOW + 300_000 - DEFAULT_SKEW_MS })
    .verify({ token: future, turn, agent, input: text }).owner, owner);
});

test('a window longer than the ceiling, or one that runs backwards, is refused', () => {
  refuses(() => authority().verify({
    token: forge(canonical({ exp: NOW + MAX_TTL_MS + 1 })), turn, agent, input: text,
  }), 'lifetime');
  refuses(() => authority().verify({ token: forge(canonical({ exp: NOW })), turn, agent, input: text }), 'lifetime');
  refuses(() => authority().verify({
    token: forge(canonical({ iat: NOW, exp: NOW - 1 })), turn, agent, input: text,
  }), 'lifetime');
});

test('a token whose version is not ours is refused', () => {
  refuses(() => authority().verify({ token: forge(canonical({ v: 2 })), turn, agent, input: text }), 'version');
});

test('a second kid verifies during a planned rotation, and the first still does', () => {
  const rotating = createAdmission({ privateKey: rotated.privateKey, publicKeys, now: () => NOW });
  assert.equal(rotating.kid, 'k2');
  const next = rotating.mint({ turn, owner, agent, input: text });
  assert.equal(next.split('.')[0], 'k2');
  assert.deepEqual(authority().verify({ token: next, turn, agent, input: text }),
    { owner, kid: 'k2', exp: NOW + DEFAULT_TTL_MS });
  // The old key keeps verifying while it is still published.
  assert.equal(authority().verify(request()).kid, 'k1');
});

test('a kid may be pinned explicitly, but only to a key that is actually published', () => {
  const pinned = createAdmission({ privateKey: current.privateKey, publicKeys, kid: 'k1', now: () => NOW });
  assert.equal(pinned.kid, 'k1');
  assert.equal(pinned.verify(request()).owner, owner);
  assert.throws(() => createAdmission({ privateKey: current.privateKey, publicKeys, kid: 'k3', now: () => NOW }), TypeError);
});

test('public keys are accepted as an array, a Map or an object keyed by kid', () => {
  const asMap = new Map([['k1', current.publicKey], ['k2', rotated.publicKey]]);
  const asObject = { k1: jwk(current, 'k1'), k2: jwk(rotated, 'k2') };
  const asWrapped = [{ kid: 'k1', key: current.publicKey }, { kid: 'k2', publicKey: rotated.publicKey }];
  for (const keys of [asMap, asObject, asWrapped]) {
    const admission = createAdmission({ privateKey: current.privateKey, publicKeys: keys, now: () => NOW });
    assert.equal(admission.verify(request()).owner, owner);
  }
});

test('a verify-only authority verifies but cannot mint', () => {
  const worker = createAdmission({ publicKeys, now: () => NOW });
  assert.equal(worker.kid, null);
  assert.equal(worker.verify(request()).owner, owner);
  assert.throws(() => worker.mint({ turn, owner, agent, input: text }), TypeError);
});

test('construction refuses a configuration that could mint unverifiable tokens', () => {
  const base = { privateKey: current.privateKey, now: () => NOW };
  assert.throws(() => createAdmission({ ...base }), TypeError);
  assert.throws(() => createAdmission({ ...base, publicKeys: [] }), TypeError);
  assert.throws(() => createAdmission({ ...base, publicKeys: 'k1' }), TypeError);
  assert.throws(() => createAdmission({ ...base, publicKeys, now: 'now' }), TypeError);
  // An unpublished signing key would mint tokens no verifier can check: fail at construction, not at admission.
  assert.throws(() => createAdmission({ ...base, publicKeys: [jwk(rotated, 'k2')] }), TypeError);
  // Ambiguous key material published twice cannot decide a minting kid.
  assert.throws(() => createAdmission({ ...base, publicKeys: [jwk(current, 'k1'), jwk(current, 'k1b')] }), TypeError);
  // Repeated and malformed kids, and a kid that could not be a token segment.
  assert.throws(() => createAdmission({ ...base, publicKeys: [jwk(current, 'k1'), jwk(rotated, 'k1')] }), TypeError);
  assert.throws(() => createAdmission({ ...base, publicKeys: [jwk(current, 'k.1')] }), TypeError);
  assert.throws(() => createAdmission({ ...base, publicKeys: [{ ...spki(current) }] }), TypeError);
  // Not Ed25519, and not an Ed25519 shape at all.
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  assert.throws(() => createAdmission({ ...base, publicKeys: [{ ...ec.publicKey.export({ format: 'jwk' }), kid: 'k1' }] }), TypeError);
  assert.throws(() => createAdmission({ ...base, publicKeys: [{ ...rsa.publicKey.export({ format: 'jwk' }), kid: 'k1' }] }), TypeError);
  assert.throws(() => createAdmission({ ...base, publicKeys, privateKey: ec.privateKey }), TypeError);
  assert.throws(() => createAdmission({ ...base, publicKeys, privateKey: 'not a pem' }), TypeError);
  assert.throws(() => createAdmission({ ...base, publicKeys, privateKey: current.publicKey }), TypeError);
  // Broken key material is one configuration failure, whatever shape it arrived in.
  assert.throws(() => createAdmission({ ...base, publicKeys: [{ kid: 'k1', key: 'not a pem' }] }), TypeError);
  assert.throws(() => createAdmission({ ...base, publicKeys: [{ ...jwk(current, 'k1'), d: 'x' }] }), TypeError);
  assert.throws(() => createAdmission({ ...base, publicKeys: [{ ...jwk(current, 'k1'), crv: 'X25519' }] }), TypeError);
});

test('private key material is refused where a published public key is required', () => {
  // A worker holds only the public half. `createPublicKey` derives one from private material without complaint, so a
  // misconfigured secret would otherwise deploy the relay's signing key into a pod and start up verifying: the exact
  // shared-secret hole §1 closes. Construction is where that has to fail, and it must fail for every accepted shape.
  const privatePem = current.privateKey.export({ format: 'pem', type: 'pkcs8' });
  for (const publicKeys of [
    [{ kid: 'k1', key: current.privateKey }],
    [{ kid: 'k1', publicKey: privatePem }],
    new Map([['k1', current.privateKey]]),
    { k1: privatePem },
    { k1: { ...spki(current), d: current.privateKey.export({ format: 'jwk' }).d } },
  ]) {
    assert.throws(() => createAdmission({ publicKeys, now: () => NOW }), TypeError);
  }
  // The public half is still accepted in the same shapes, so this is not a blanket refusal.
  for (const publicKeys of [
    [{ kid: 'k1', key: current.publicKey }],
    [{ kid: 'k1', publicKey: current.publicKey.export({ format: 'pem', type: 'spki' }) }],
    new Map([['k1', current.publicKey]]),
  ]) {
    assert.equal(createAdmission({ publicKeys, now: () => NOW }).verify(request()).owner, owner);
  }
});

test('mint refuses a claim it could not encode, rather than minting something refused later', () => {
  const admission = authority();
  const tooLong = 'x'.repeat(MAX_INPUT_BYTES + 1);
  for (const overrides of [{ turn: undefined }, { turn: 'turn 1' }, { owner: '' }, { agent: 5 },
    { input: 5 }, { input: tooLong }, { input: 'é'.repeat(MAX_INPUT_BYTES / 2 + 1) }]) {
    assert.throws(() => admission.mint({ turn, owner, agent, input: text, ...overrides }), TypeError);
  }
  for (const ttlMs of [0, -1, 1.5, MAX_TTL_MS + 1, 'soon']) {
    assert.throws(() => admission.mint({ turn, owner, agent, input: text, ttlMs }), RangeError);
  }
  // The ceiling itself is usable, so the bound is a bound and not an off-by-one.
  assert.equal(createAdmission({ privateKey: current.privateKey, publicKeys, now: () => NOW })
    .verify({ token: admission.mint({ turn, owner, agent, input: text, ttlMs: MAX_TTL_MS }), turn, agent, input: text }).exp,
  NOW + MAX_TTL_MS);
});

test('verify refuses a skew beyond the ceiling and a purpose it cannot mean', () => {
  assert.throws(() => authority().verify({ ...request(), skewMs: MAX_SKEW_MS + 1 }), RangeError);
  assert.throws(() => authority().verify({ ...request(), skewMs: -1 }), RangeError);
  assert.throws(() => authority().verify({ ...request(), purpose: '' }), TypeError);
});

test('the order is pinned: nothing about the request is decided before the signature and the claims', () => {
  // Design §4 states the order as "signature -> payload matches request, agent and input digest -> admit", and the
  // module's own docstring as shape, kid, signature, version and purpose, window, then turn, agent, input. Every test
  // above supplies a *correct* turn, agent and input alongside its defect, so each check is reached with nothing earlier
  // to contradict it: that proves each refusal, never the order. Moving the request match ahead of `verify` therefore
  // passes all of them (mutation-tested). A wrong turn is carried alongside each defect here, so the refusal can only
  // name the first check that is allowed to speak.
  const wrongTurn = 'turn-2';
  const stranger = generateKeyPairSync('ed25519');
  const behindTheSignature = [
    // The signature layer: an unknown kid and two kinds of bad signature say so, even when the turn is also wrong.
    [forge(canonical({ kid: 'k9' }), { kid: 'k9' }), 'unknown_key'],
    [forge(canonical(), { privateKey: stranger.privateKey }), 'signature'],
    [forge(canonical({ kid: 'k1' }), { kid: 'k2', privateKey: rotated.privateKey }), 'kid_mismatch'],
    // Then the signed claims themselves, still before anything about the request is believed.
    [forge(canonical({ v: 2 })), 'version'],
    [forge(canonical({ purpose: 'manolo.publish' })), 'purpose'],
    [forge(canonical({ exp: NOW })), 'lifetime'],
  ];
  for (const [token, reason] of behindTheSignature) {
    refuses(() => authority().verify({ token, turn: wrongTurn, agent, input: text }), reason);
  }
  // The clock window is ahead of the request match too, on a genuinely minted token rather than a forged claim.
  const short = authority().mint({ turn, owner, agent, input: text, ttlMs: 60_000 });
  const late = createAdmission({ privateKey: current.privateKey, publicKeys, now: () => NOW + 60_000 + DEFAULT_SKEW_MS + 1 });
  refuses(() => late.verify({ token: short, turn: wrongTurn, agent, input: text }), 'expired');
  // Only a token that passed every check above reaches the match, and there the checks are ordered turn, then agent,
  // then input: each one masks the later ones, so a handler that logs `reason` cannot learn a digest it did not earn.
  refuses(() => authority().verify({ ...request(), turn: wrongTurn, agent: 'family', input: 'wrong' }), 'turn');
  refuses(() => authority().verify({ ...request(), agent: 'family', input: 'wrong' }), 'agent');
  refuses(() => authority().verify({ ...request(), input: 'wrong' }), 'input');
});

test('an unknown id and a wrong id are indistinguishable to the caller', () => {
  // The refusal a wrong turn gets must look exactly like the refusal a token minted for someone else's turn gets: same
  // status, same message, no claim values echoed back. Nothing here may become an existence oracle.
  const failure = run => {
    try { run(); } catch (error) { return error; }
    throw new Error('expected a refusal');
  };
  const wrongTurn = failure(() => authority().verify(request({ turn: 'another-turn' })));
  const wrongOwner = failure(() => authority().verify({
    token: authority().mint({ turn, owner: 'owner-b', agent, input: text }), turn: 'another-turn', agent, input: text,
  }));
  const garbage = failure(() => authority().verify({ token: 'not-a-token', turn, agent, input: text }));
  for (const error of [wrongTurn, wrongOwner, garbage]) {
    assert.equal(error.statusCode, 403);
    assert.equal(error.message, 'Admission refused');
    assert.equal(error.message.includes(owner), false);
    assert.equal(error.message.includes(turn), false);
  }
  assert.equal(wrongTurn.message, garbage.message);
  assert.equal(wrongTurn.statusCode, garbage.statusCode);
});
