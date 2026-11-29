import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { deviceSubject, isPrincipal } from './principal.mjs';

// Owner authority for a worker that holds no owner state (docs/relay-split.md §1). The relay is the only component
// that knows who is asking, so it mints a stateless admission token at every admission point: an Ed25519 signature
// over the turn, the owner, the agent, the digest of the submitted input and a validity window. Nothing is stored.
//
// The signature must be asymmetric. An HMAC would put the shared secret in every pod that verifies a token, and a pod
// could then mint admission for any owner - the exact hole this design exists to close. Workers hold only the public
// half, and the relay's exclusive minter position is custody of the private half, so this module takes keys from its
// caller and never from the environment.
//
// What a token proves is narrow: *who admitted which input*. It does not prove that a particular command or target was
// approved, and it is not a session. A turn that outlives its token keeps going, but a new privileged operation needs a
// new token, obtained at admission time. Two further controls are deliberately not here: replay inside the token's
// lifetime is closed by durable dedupe on the admission itself (the turn store) and by a per-invocation receipt for
// runtime dispatch; pod-local liveness is a guard rail in the pod, not part of this signature.

// Set by the relay proxy on the forwarded request, stripped from anything a client sends, never client-supplied.
export const ADMISSION_HEADER = 'x-manolo-admission';
// The owner the relay asserted for this admission. Re-injected by the proxy from its own session identity.
export const OWNER_HEADER = 'x-manolo-owner';
// One token purpose, one meaning. A future privileged-flow token gets a different purpose rather than a wider one.
export const PURPOSE = 'manolo.admission';
// An approval is the second purpose. It is not a wider admission: admission says *who admitted which input*, an approval
// says the owner sanctioned *this exact action* - pairing this device, revoking that one, publishing these bytes. §7 keeps
// them separate, and the separation is the point, so neither token can be used where the other is required.
export const APPROVAL_PURPOSE = 'manolo.approval';
export const VERSION = 1;
// The approval is carried beside the admission, never inside it: a request can hold both, for two different questions.
export const APPROVAL_HEADER = 'x-manolo-approval';
// The third purpose. A device presents its own JWT to the relay origin, and the relay forwards an assertion of *what it
// admitted* - this subject, this agent, this operation and this turn - instead of the credential itself. Forwarding the
// credential let a compromised worker replay one device bearer against any other agent where the same subject held a
// grant, which is what this replaces: a worker holds only public keys, so it can verify an assertion it could not mint,
// and an assertion naming one agent and one turn is worth nothing on another.
export const DEVICE_PURPOSE = 'manolo.device';
export const DEVICE_HEADER = 'x-manolo-device';
// The two device operations, named in the signed claims so an assertion to submit can never be spent on a read.
export const DEVICE_SUBMIT = 'device.submit';
export const DEVICE_GET = 'device.get';

// A token only has to survive one proxy hop and one admission, so the default lifetime is short. The maximum is a
// bound on a misconfigured minter more than on an attacker: a verifier refuses anything longer, so a bad configured TTL
// fails closed instead of handing out a long-lived admission.
export const DEFAULT_TTL_MS = 5 * 60_000;
export const MAX_TTL_MS = 30 * 60_000;
// Relay and worker clocks are not the same clock, so a little skew is tolerated in both directions: an expired token
// stays usable for one skew interval, and a token issued slightly in the future is accepted rather than dropped. The
// maximum keeps a skewed clock from quietly stretching a token's life, and a verifier refuses a larger skew than that
// instead of honouring it.
export const DEFAULT_SKEW_MS = 30_000;
export const MAX_SKEW_MS = 2 * 60_000;
// Bound on the token itself: one kid, a nine-field payload and a 64-byte signature. Anything larger is not a token we
// minted, so it is refused before it is parsed.
export const MAX_TOKEN_BYTES = 4096;
// Bound on the submitted text whose digest is signed. A turn is bounded to 4000 characters at the entrypoints, so this
// is that bound with room for the worst case of four bytes per character. An over-long body is refused, not truncated:
// truncating would make two different inputs share one digest.
export const MAX_INPUT_BYTES = 16 * 1024;

// A dot is excluded from a kid because the kid is the first dot-delimited segment of the token; everything else here is
// a bounded path-safe identifier.
const KID = /^[A-Za-z0-9_-]{1,64}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
// The owner grammar is shared, not restated (`src/principal.mjs`): a paired device is admitted as `device:<subject>` and a
// messaging turn as `telegram:<userId>`/`discord:<userId>` (design §3, §4), so a token that refused those shapes could
// never admit those turns - and a token naming an owner the turn store refuses would be useless.
const isOwner = isPrincipal;
const isDeviceAction = value => value === DEVICE_SUBMIT || value === DEVICE_GET;
const VERSION_TEXT = /^[1-9][0-9]{0,2}$/;
const PURPOSE_TEXT = /^[a-z][a-z0-9]*(?:\.[a-z0-9]+){0,7}$/;
const DIGEST = /^[0-9a-f]{64}$/;
// A bounded, dotted action name (`runtime.enrol`, `dashboard.publish`). This module only checks the shape; the verifier
// compares it against the action it is about to perform, so a well-formed action it did not expect is still refused.
const ACTION = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+){0,4}$/;
const MAX_ACTION = 64;
// Fifteen digits of milliseconds is past the year 3000 and still a safe integer, so a parsed instant cannot be
// fractional, negative or silently rounded.
const INSTANT = /^(?:0|[1-9][0-9]{0,14})$/;
// The canonical field order. Nothing may reorder it, add to it or drop a prefix from it.
const FIELDS = ['v', 'purpose', 'kid', 'turn', 'owner', 'agent', 'input', 'iat', 'exp'];
// An approval has its own canonical order for its own claims: an action and the digest of the exact action, and no turn,
// because it is not bound to one. Two field orders also mean an admission can never be parsed as an approval. A device
// assertion is an approval-shaped claim - an action, an owner, an agent and a digest - and is separated from an approval by
// its signed purpose rather than by a third order: two orders keep the parser unambiguous, and the purpose keeps the
// meanings apart.
const APPROVAL_FIELDS = ['v', 'purpose', 'kid', 'action', 'owner', 'agent', 'digest', 'iat', 'exp'];
const JWK_FIELDS = ['kid', 'kty', 'crv', 'x', 'alg', 'use', 'key_ops'];

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isConfigObject = value => isObject(value) && [null, Object.prototype].includes(Object.getPrototypeOf(value));
const isKid = value => typeof value === 'string' && KID.test(value);
const isId = value => typeof value === 'string' && ID.test(value);
const isAction = value => typeof value === 'string' && value.length <= MAX_ACTION && ACTION.test(value);
const isDigest = value => typeof value === 'string' && DIGEST.test(value);
const isKeyObject = value => isObject(value) && typeof value.type === 'string' && typeof value.export === 'function';
const digestOf = text => createHash('sha256').update(text, 'utf8').digest('hex');
// What a device assertion is bound to, derived in exactly one place so the minter and the verifier cannot disagree. The
// turn id is part of it: a submit is asserted for the turn its body names and a read for the turn in its route, so an
// assertion minted for one is never accepted for another. The principal is in the digest as it is in the claims, which
// makes the prefix (`device:`) part of what was signed rather than something a verifier adds afterwards.
const deviceDigest = ({ owner, agent, action, turnId }) => digestOf(JSON.stringify(['manolo.device', owner, agent, action, turnId]));
const onlyFields = (object, fields) => Object.keys(object).every(field => fields.includes(field));

// Every token failure is a 403 with the same message, so a client cannot learn which check refused it. `reason` is a
// machine code for the operator and the tests; it must never be echoed to a caller.
function refusal(reason) {
  return Object.assign(new Error('Admission refused'), { statusCode: 403, reason });
}

const refuse = reason => { throw refusal(reason); };

// The canonical encoding. The string is built field by field in a fixed order and never from object key order, so the
// signed bytes do not depend on how a caller happened to construct an object. Every value is an identifier, an owner
// (which may carry the one `device:` prefix), a lowercase digest or a decimal integer, none of which can contain '&' or
// '=', so the encoding is unambiguous without escaping.
function encode(claims) {
  return `v=${claims.v}&purpose=${claims.purpose}&kid=${claims.kid}&turn=${claims.turn}&owner=${claims.owner}` +
    `&agent=${claims.agent}&input=${claims.input}&iat=${claims.iat}&exp=${claims.exp}`;
}

// The approval's own canonical encoding, for the same reason: signed bytes are built field by field in a fixed order.
function encodeApproval(claims) {
  return `v=${claims.v}&purpose=${claims.purpose}&kid=${claims.kid}&action=${claims.action}&owner=${claims.owner}` +
    `&agent=${claims.agent}&digest=${claims.digest}&iat=${claims.iat}&exp=${claims.exp}`;
}

function decodeSegment(segment) {
  if (typeof segment !== 'string' || segment.length === 0 || !/^[A-Za-z0-9_-]+$/.test(segment)) refuse('malformed');
  const bytes = Buffer.from(segment, 'base64url');
  // Noncanonical base64url is a second spelling of the same bytes: two tokens for one admission, and a signature that
  // appears to cover bytes it was not made over. Refused rather than normalised.
  if (bytes.length === 0 || bytes.toString('base64url') !== segment) refuse('malformed');
  return bytes;
}

// Structural parse only: field order and names. An unsigned claim is never trusted enough to explain itself.
function readClaims(bytes, fields) {
  for (const byte of bytes) if (byte < 0x20 || byte > 0x7e) refuse('malformed');
  const parts = bytes.toString('ascii').split('&');
  if (parts.length !== fields.length) refuse('malformed');
  const claims = {};
  for (let index = 0; index < fields.length; index += 1) {
    const name = fields[index];
    const part = parts[index];
    if (!part.startsWith(`${name}=`)) refuse('malformed');
    claims[name] = part.slice(name.length + 1);
  }
  return claims;
}

// Value shapes too, still before the signature. Version and purpose *values* are checked by `verify` afterwards.
function parseClaims(bytes) {
  const claims = readClaims(bytes, FIELDS);
  if (!VERSION_TEXT.test(claims.v) || !PURPOSE_TEXT.test(claims.purpose) || !isKid(claims.kid) ||
      !isId(claims.turn) || !isOwner(claims.owner) || !isId(claims.agent) || !DIGEST.test(claims.input) ||
      !INSTANT.test(claims.iat) || !INSTANT.test(claims.exp)) {
    refuse('malformed');
  }
  return {
    version: Number(claims.v), purpose: claims.purpose, kid: claims.kid, turn: claims.turn, owner: claims.owner,
    agent: claims.agent, input: claims.input, iat: Number(claims.iat), exp: Number(claims.exp),
  };
}

// Shared by the approval and the device assertion, which have the same nine fields and are told apart by `purpose`.
function parseApprovalClaims(bytes) {
  const claims = readClaims(bytes, APPROVAL_FIELDS);
  if (!VERSION_TEXT.test(claims.v) || !PURPOSE_TEXT.test(claims.purpose) || !isKid(claims.kid) ||
      !isAction(claims.action) || !isOwner(claims.owner) || !isId(claims.agent) || !isDigest(claims.digest) ||
      !INSTANT.test(claims.iat) || !INSTANT.test(claims.exp)) {
    refuse('malformed');
  }
  return {
    version: Number(claims.v), purpose: claims.purpose, kid: claims.kid, action: claims.action, owner: claims.owner,
    agent: claims.agent, digest: claims.digest, iat: Number(claims.iat), exp: Number(claims.exp),
  };
}

// Everything that must hold before any claim is believed, in one place because both purposes need exactly it: shape, a
// known kid, the signature over the exact arriving bytes, the kid that signed it, the version, the purpose, and a window
// the verifier is willing to honour. `parse` selects the canonical field order the expected purpose must be in.
function openToken({ token, keys, clock, purpose, parse, skewMs }) {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_BYTES) refuse('malformed');
  const segments = token.split('.');
  if (segments.length !== 3) refuse('malformed');
  const [kid, payloadSegment, signatureSegment] = segments;
  if (!isKid(kid)) refuse('malformed');
  const payloadBytes = decodeSegment(payloadSegment);
  const claims = parse(payloadBytes);
  const signatureBytes = decodeSegment(signatureSegment);
  if (signatureBytes.length !== 64) refuse('malformed');

  const key = keys.get(kid);
  if (!key) refuse('unknown_key');
  // Over the bytes that arrived, never over a re-serialisation of the parsed claims: a re-encode with one field changed
  // would then verify against a signature made for another admission.
  if (!verify(null, payloadBytes, key, signatureBytes)) refuse('signature');
  // The segment kid is what selected the key; the signed kid is what the minter claimed. They must be the same key.
  if (claims.kid !== kid) refuse('kid_mismatch');

  if (claims.version !== VERSION) refuse('version');
  if (claims.purpose !== purpose) refuse('purpose');

  const at = clock();
  // A window that runs backwards or longer than the ceiling is not a window this module mints, so it is refused even
  // though it is signed: the signer is not the thing being defended against here, a leaked or misconfigured one is.
  if (claims.exp <= claims.iat || claims.exp - claims.iat > MAX_TTL_MS) refuse('lifetime');
  if (at > claims.exp + skewMs) refuse('expired');
  if (claims.iat > at + skewMs) refuse('not_yet_valid');
  return claims;
}

// A published key must be a public key, and nothing here may derive one from private material: `createPublicKey`
// happily accepts a private PEM or KeyObject, so a worker misconfigured with the relay's signing key would start up and
// verify instead of failing - the shared-secret hole a private half is supposed to close. Detected before the key set is
// accepted, in every input shape.
const isPrivateMaterial = value => {
  if (isKeyObject(value)) return value.type === 'private';
  try {
    createPrivateKey(value);
    return true;
  } catch {
    return false;
  }
};

function toPublicKey(value) {
  try {
    if (isPrivateMaterial(value)) throw new TypeError('Admission public keys must be public keys, not private material');
    if (isKeyObject(value)) return value;
    if (typeof value === 'string') return createPublicKey(value);
    if (!isConfigObject(value) || typeof value.kty !== 'string') return null;
    if (!onlyFields(value, JWK_FIELDS) || value.kty !== 'OKP' || value.crv !== 'Ed25519' || typeof value.x !== 'string' ||
        (Object.hasOwn(value, 'alg') && value.alg !== 'EdDSA') || (Object.hasOwn(value, 'use') && value.use !== 'sig') ||
        (Object.hasOwn(value, 'key_ops') && (!Array.isArray(value.key_ops) || value.key_ops.length !== 1 || value.key_ops[0] !== 'verify'))) {
      throw new TypeError('Admission public keys must be Ed25519 JWKs');
    }
    return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: value.x }, format: 'jwk' });
  } catch (error) {
    // A malformed PEM or JWK fails in `node:crypto` with its own message; it becomes the same TypeError here so that a
    // broken published key is one configuration failure, not several shapes of one.
    throw error instanceof TypeError ? error : new TypeError('Admission public keys must be Ed25519 JWKs');
  }
}

// A rotation is planned, not instantaneous: the relay publishes the next key under its own kid while the current one
// still signs, so a worker accepts either for the overlap. That only works if every key is addressable by kid and no
// kid is repeated.
function loadPublicKeys(source) {
  const entries = [];
  if (Array.isArray(source)) for (const item of source) entries.push([isObject(item) ? item.kid : undefined, item]);
  else if (source instanceof Map) for (const [kid, item] of source) entries.push([kid, item]);
  else if (isConfigObject(source)) for (const [kid, item] of Object.entries(source)) entries.push([kid, item]);
  else throw new TypeError('Admission public keys must be an array, a Map or an object keyed by kid');
  if (entries.length === 0) throw new TypeError('Admission public keys must not be empty');
  const keys = new Map();
  for (const [outerKid, item] of entries) {
    const inner = isConfigObject(item) && (Object.hasOwn(item, 'key') || Object.hasOwn(item, 'publicKey')) ? item : null;
    const kid = outerKid ?? inner?.kid ?? (isObject(item) ? item.kid : undefined);
    if (!isKid(kid)) throw new TypeError('Admission public keys need a kid');
    if (keys.has(kid)) throw new TypeError('Duplicate admission key id');
    if (inner && inner.kid !== undefined && outerKid !== undefined && inner.kid !== outerKid) {
      throw new TypeError('Admission public key kid does not match its entry');
    }
    const key = toPublicKey(inner ? (inner.key ?? inner.publicKey) : item);
    if (!key || key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') {
      throw new TypeError('Admission public keys must be Ed25519');
    }
    keys.set(kid, key);
  }
  return keys;
}

// A private JWK carries `d`, which a public key may not, so it is parsed here rather than through `toPublicKey`.
function toPrivateKey(value) {
  try {
    if (isKeyObject(value)) return value;
    if (typeof value === 'string') return createPrivateKey(value);
    if (!isConfigObject(value) || value.kty !== 'OKP' || value.crv !== 'Ed25519' || typeof value.d !== 'string') return null;
    return createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', x: value.x, d: value.d }, format: 'jwk' });
  } catch {
    throw new TypeError('The admission signing key must be an Ed25519 private key');
  }
}

function loadPrivateKey(value) {
  const inner = isConfigObject(value) && (Object.hasOwn(value, 'key') || Object.hasOwn(value, 'privateKey'))
    ? (value.key ?? value.privateKey)
    : value;
  const key = toPrivateKey(inner);
  if (!key || key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') {
    throw new TypeError('The admission signing key must be an Ed25519 private key');
  }
  return { key, kid: isConfigObject(value) ? value.kid : undefined };
}

const spki = key => key.export({ format: 'der', type: 'spki' });

/**
 * Build the admission authority. `publicKeys` are the keys a verifier accepts, addressable by kid so a planned rotation
 * can overlap; `privateKey` is only needed to mint and is absent in a worker that only verifies. `now` is injected so a
 * token's window is decided by one clock, and so tests can pin it.
 *
 * Construction is where a misconfiguration must fail: an unparsable or non-Ed25519 key, a repeated kid, an empty key
 * set, or a signing key that is not published all throw here rather than turning into a token no verifier accepts.
 */
export function createAdmission({ privateKey, publicKeys, kid, now = Date.now } = {}) {
  if (typeof now !== 'function') throw new TypeError('Admission now must be a function');
  if (publicKeys === undefined) throw new TypeError('Admission public keys must not be empty');
  const keys = loadPublicKeys(publicKeys);
  const clock = () => {
    const at = now();
    if (!Number.isSafeInteger(at) || at < 0) throw new TypeError('Admission clock must return safe integer milliseconds');
    return at;
  };

  let signingKey = null;
  let mintKid = null;
  if (privateKey !== undefined) {
    const loaded = loadPrivateKey(privateKey);
    signingKey = loaded.key;
    // The kid in the token is the kid the verifier has to look up, so minting under a kid that is not published would
    // produce a token that cannot verify. Deriving it from the published set also means the relay cannot sign under a
    // key nobody pins.
    const material = spki(createPublicKey(signingKey));
    const matching = [...keys].filter(([, key]) => spki(key).equals(material)).map(([id]) => id);
    const claimed = kid ?? loaded.kid;
    if (claimed !== undefined) {
      if (!isKid(claimed) || !keys.has(claimed) || !matching.includes(claimed)) {
        throw new TypeError('The admission signing key must match a published public key');
      }
      mintKid = claimed;
    } else if (matching.length === 1) {
      mintKid = matching[0];
    } else {
      throw new TypeError(matching.length === 0
        ? 'The admission signing key matches no published public key'
        : 'The admission signing key matches more than one published kid');
    }
  }

  // The one place a signature is produced, for both purposes: the payload is signed exactly as it is sent, under the kid
  // the verifier will look up.
  function issue(payload) {
    if (!signingKey) throw new TypeError('A verifying-only admission authority cannot mint');
    const bytes = Buffer.from(payload, 'ascii');
    return `${mintKid}.${bytes.toString('base64url')}.${sign(null, bytes, signingKey).toString('base64url')}`;
  }

  /**
   * Mint one admission token: `<kid>.<base64url(canonical payload)>.<base64url(sig)>`. Minting is deterministic for the
   * same claims at the same clock instant, so a retried admission produces the same token rather than two. Whether two
   * identical admissions collapse is the turn store's decision, not this module's.
   */
  function mint({ turn, owner, agent, input, ttlMs = DEFAULT_TTL_MS } = {}) {
    if (!signingKey) throw new TypeError('A verifying-only admission authority cannot mint');
    // These are caller bugs, not token failures: a relay that mints from a malformed claim should stop, not produce a
    // token that every worker refuses for a reason nobody reads.
    if (!isId(turn) || !isOwner(owner) || !isId(agent)) throw new TypeError('Admission claims must be identifiers');
    if (typeof input !== 'string' || Buffer.byteLength(input, 'utf8') > MAX_INPUT_BYTES) {
      throw new TypeError('Admission input must be a bounded string');
    }
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_TTL_MS) {
      throw new RangeError(`Admission lifetime must be between 1 and ${MAX_TTL_MS} ms`);
    }
    const at = clock();
    return issue(encode({
      v: VERSION, purpose: PURPOSE, kid: mintKid, turn, owner, agent, input: digestOf(input), iat: at, exp: at + ttlMs,
    }));
  }

  /**
   * Mint one approval: the owner sanctioned this exact action. `digest` is the caller's sha256 over the action it is about
   * to perform, and the verifier recomputes it from the request, so an approval for pairing one device cannot be replayed
   * to pair another, revoke a different one, or publish bytes the owner never saw (design §4 "Approval", §7).
   */
  function mintApproval({ owner, agent, action, digest, ttlMs = DEFAULT_TTL_MS } = {}) {
    if (!signingKey) throw new TypeError('A verifying-only admission authority cannot mint');
    if (!isOwner(owner) || !isId(agent) || !isAction(action)) {
      throw new TypeError('Approval claims must be an action, an owner and an agent');
    }
    if (!isDigest(digest)) throw new TypeError('Approval digest must be a sha256 hex digest of the exact action');
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_TTL_MS) {
      throw new RangeError(`Approval lifetime must be between 1 and ${MAX_TTL_MS} ms`);
    }
    const at = clock();
    return issue(encodeApproval({
      v: VERSION, purpose: APPROVAL_PURPOSE, kid: mintKid, action, owner, agent, digest, iat: at, exp: at + ttlMs,
    }));
  }

  /**
   * Verify one token against the request it arrived with, in this order and no other: shape, known kid, signature over
   * the exact payload bytes, version and purpose, the validity window, then the turn, the agent and the input digest.
   * The signature comes before any claim is believed, and the request is matched only after the claims are proven.
   *
   * Returns `{ owner, kid, exp }` or throws a 403. A refusal is deliberately the same shape for every reason so that a
   * probe cannot tell an unknown kid from a wrong turn from a token that belongs to another owner.
   */
  function verifyToken({ token, turn, agent, input, purpose = PURPOSE, skewMs = DEFAULT_SKEW_MS } = {}) {
    if (!Number.isSafeInteger(skewMs) || skewMs < 0 || skewMs > MAX_SKEW_MS) {
      throw new RangeError(`Admission skew must be between 0 and ${MAX_SKEW_MS} ms`);
    }
    if (typeof purpose !== 'string' || !PURPOSE_TEXT.test(purpose)) throw new TypeError('Admission purpose is invalid');
    const claims = openToken({ token, keys, clock, purpose, parse: parseClaims, skewMs });

    // The request is matched last, and a missing or malformed expected value refuses instead of skipping the check.
    if (!isId(turn) || claims.turn !== turn) refuse('turn');
    if (!isId(agent) || claims.agent !== agent) refuse('agent');
    if (typeof input !== 'string' || Buffer.byteLength(input, 'utf8') > MAX_INPUT_BYTES || digestOf(input) !== claims.input) {
      refuse('input');
    }
    return { owner: claims.owner, kid: claims.kid, exp: claims.exp };
  }

  /**
   * Mint one device assertion: the same envelope as an approval, under the device purpose, bound to one subject, one agent,
   * one operation and one turn. `owner` is always a device principal - an assertion naming a browser owner would be a wider
   * token than the relay ingress has any reason to mint - and the expiry is short because it only has to survive one hop.
   */
  function mintDevice({ owner, agent, action, turnId, ttlMs = DEFAULT_TTL_MS } = {}) {
    if (!signingKey) throw new TypeError('A verifying-only admission authority cannot mint');
    if (deviceSubject(owner) === undefined || !isId(agent) || !isDeviceAction(action) || !isId(turnId)) {
      throw new TypeError('A device assertion needs a device principal, an agent, an operation and a turn');
    }
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_TTL_MS) {
      throw new RangeError(`Assertion lifetime must be between 1 and ${MAX_TTL_MS} ms`);
    }
    const at = clock();
    return issue(encodeApproval({
      v: VERSION, purpose: DEVICE_PURPOSE, kid: mintKid, action, owner, agent,
      digest: deviceDigest({ owner, agent, action, turnId }), iat: at, exp: at + ttlMs,
    }));
  }

  /**
   * Verify a device assertion against the request it arrived with: the same envelope checks as an approval, then the
   * operation, the agent and the digest recomputed from *this* request's turn id. The subject is read out of claims that
   * are already proven, so a caller cannot present an assertion for one device and act as another.
   *
   * Returns `{ owner, subject, kid, exp, action }` or throws the same 403 every other refusal uses.
   */
  function verifyDevice({ token, action, agent, turnId, skewMs = DEFAULT_SKEW_MS } = {}) {
    if (!Number.isSafeInteger(skewMs) || skewMs < 0 || skewMs > MAX_SKEW_MS) {
      throw new RangeError(`Admission skew must be between 0 and ${MAX_SKEW_MS} ms`);
    }
    const claims = openToken({ token, keys, clock, purpose: DEVICE_PURPOSE, parse: parseApprovalClaims, skewMs });
    if (!isDeviceAction(action) || claims.action !== action) refuse('action');
    if (!isId(agent) || claims.agent !== agent) refuse('agent');
    const subject = deviceSubject(claims.owner);
    if (subject === undefined) refuse('owner');
    if (!isId(turnId) || claims.digest !== deviceDigest({ owner: claims.owner, agent: claims.agent, action: claims.action, turnId })) {
      refuse('turn');
    }
    return { owner: claims.owner, subject, kid: claims.kid, exp: claims.exp, action: claims.action };
  }

  /**
   * Verify one approval against the exact action the caller is about to perform. Same envelope checks as an admission and
   * the same 403 for every refusal, then the action, the agent, the owner when the caller names one, and the digest.
   *
   * `owner` is optional because a principal without a session (a runtime companion presenting its pairing material)
   * cannot assert one; an absent owner means "not asserted here", never "any owner", and the caller still checks the
   * returned owner against the owners it serves. The digest is part of the signed claims, so an approval for one action
   * cannot authorise another.
   */
  function verifyApproval({ token, action, agent, owner, digest, skewMs = DEFAULT_SKEW_MS } = {}) {
    if (!Number.isSafeInteger(skewMs) || skewMs < 0 || skewMs > MAX_SKEW_MS) {
      throw new RangeError(`Approval skew must be between 0 and ${MAX_SKEW_MS} ms`);
    }
    const claims = openToken({ token, keys, clock, purpose: APPROVAL_PURPOSE, parse: parseApprovalClaims, skewMs });
    if (!isAction(action) || claims.action !== action) refuse('action');
    if (!isId(agent) || claims.agent !== agent) refuse('agent');
    if (owner !== undefined && (!isOwner(owner) || claims.owner !== owner)) refuse('owner');
    if (!isDigest(digest) || claims.digest !== digest) refuse('digest');
    return { owner: claims.owner, kid: claims.kid, exp: claims.exp, action: claims.action };
  }

  return { kid: mintKid, mint, mintApproval, mintDevice, verify: verifyToken, verifyApproval, verifyDevice };
}
