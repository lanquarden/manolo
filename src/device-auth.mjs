import { createPublicKey, verify } from 'node:crypto';

// Device authentication, shared by the two processes that need it (design §3, §4 "Where each control is enforced"). A
// device presents a JWT from its issuer; the subject is a device principal, never an owner by itself, and the caller maps
// it to `device:<subject>` which is the owner the turn store files the turn under.
//
// It lives in one module because the relay's device ingress is the configured ceiling and the worker's Device surface is
// the store that answers: a token one accepts must be a token the other accepts, and the grammar, the bounds and the
// error behaviour are the Device API's, unchanged. Neither side holds the issuer's private key - publishing keys here and
// signing there is the whole point - and `loadDeviceKeys` accepts only public JWKs.

const ID_TEXT = '[A-Za-z0-9_-]{1,128}';
const ID = new RegExp(`^${ID_TEXT}$`);
// The Device API's route, exactly: an agent, its turns, and optionally one client-chosen turn id. No trailing slash, no
// query, no percent-decoding, so a caller cannot spell a route two ways.
export const DEVICE_ROUTE = new RegExp(`^/v1/agents/(${ID_TEXT})/turns(?:/(${ID_TEXT}))?$`);
const DEVICE_KID = /^[A-Za-z0-9._-]{1,128}$/;
const BEARER_JWT = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/i;
const MAX_JWT_BYTES = 8192;
const DEVICE_JWK_FIELDS = ['kid', 'kty', 'crv', 'x', 'alg', 'use', 'key_ops'];

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isConfigObject = value => isObject(value) && [null, Object.prototype].includes(Object.getPrototypeOf(value));
const isId = value => typeof value === 'string' && ID.test(value);
const isKid = value => typeof value === 'string' && DEVICE_KID.test(value);
const isNonemptyString = value => typeof value === 'string' && value.trim().length > 0;
const onlyFields = (object, fields) => Object.keys(object).every(field => fields.includes(field));

function decodeSegment(segment) {
  if (typeof segment !== 'string' || !/^[A-Za-z0-9_-]+$/.test(segment)) throw new Error('Invalid base64url');
  const bytes = Buffer.from(segment, 'base64url');
  if (bytes.toString('base64url') !== segment) throw new Error('Noncanonical base64url');
  return bytes;
}

// The issuer's public keys, configured as JWKs. Issuer private keys were never present on this side and must not be
// introduced: publishing and verifying are different jobs, and a verifier that could sign would be a second authority.
export function loadDeviceKeys(keys) {
  if (!Array.isArray(keys) || keys.length === 0) throw new TypeError('Device keys must be a nonempty JWK array');
  const byKid = new Map();
  for (const jwk of keys) {
    if (!isConfigObject(jwk) || !onlyFields(jwk, DEVICE_JWK_FIELDS) ||
        !['kid', 'kty', 'crv', 'x'].every(field => Object.hasOwn(jwk, field)) ||
        !isKid(jwk.kid) || byKid.has(jwk.kid) || jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' ||
        (Object.hasOwn(jwk, 'alg') && jwk.alg !== 'EdDSA') || (Object.hasOwn(jwk, 'use') && jwk.use !== 'sig') ||
        (Object.hasOwn(jwk, 'key_ops') && (!Array.isArray(jwk.key_ops) || jwk.key_ops.length !== 1 || jwk.key_ops[0] !== 'verify'))) {
      throw new TypeError('Invalid or duplicate Ed25519 public JWK');
    }
    try {
      if (decodeSegment(jwk.x).length !== 32) throw new Error('Invalid Ed25519 key length');
      byKid.set(jwk.kid, createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: jwk.x }, format: 'jwk' }));
    } catch {
      throw new TypeError('Invalid Ed25519 public JWK');
    }
  }
  return byKid;
}

// `{ [subject]: { [agent]: ['submit', 'get'] } }`, each action opted into on its own. A subject with no entry for an
// agent has no access to it at all, and an unknown action is a configuration error rather than a silently ignored line.
export function loadDeviceGrants(grants) {
  if (!isConfigObject(grants)) throw new TypeError('Device grants must be an object');
  return new Map(Object.entries(grants).map(([subject, agents]) => {
    if (!isId(subject) || !isConfigObject(agents)) throw new TypeError('Invalid device subject or agent grants');
    return [subject, new Map(Object.entries(agents).map(([agent, actions]) => {
      if (!isId(agent) || !Array.isArray(actions) || actions.length === 0 || actions.length > 2) {
        throw new TypeError('Invalid device agent or actions');
      }
      const allowed = new Set();
      for (const action of actions) {
        if (!['submit', 'get'].includes(action) || allowed.has(action)) throw new TypeError('Invalid or duplicate device action');
        allowed.add(action);
      }
      return [agent, allowed];
    }))];
  }));
}

// Everything about the token is checked against configured values - the issuer, the audience, a published kid - and the
// payload is only read after its signature verifies over the exact `header.payload` bytes.
export function authenticateDevice(req, keys, issuer, audience) {
  // Node's ordinary headers view can discard a duplicate Authorization header.
  const auth = req.headersDistinct.authorization;
  if (auth?.length !== 1 || auth[0].length > MAX_JWT_BYTES + 'Bearer '.length) return undefined;
  const match = BEARER_JWT.exec(auth[0]);
  if (!match) return undefined;
  const [, headerPart, claimsPart, signaturePart] = match;
  try {
    const header = JSON.parse(utf8.decode(decodeSegment(headerPart)));
    if (!isObject(header) || !onlyFields(header, ['alg', 'kid', 'typ']) ||
        !Object.hasOwn(header, 'alg') || header.alg !== 'EdDSA' || !Object.hasOwn(header, 'kid') || !isKid(header.kid) ||
        (Object.hasOwn(header, 'typ') && header.typ !== 'JWT')) return undefined;
    const key = keys.get(header.kid);
    if (!key) return undefined;
    const signature = decodeSegment(signaturePart);
    if (signature.length !== 64 || !verify(null, Buffer.from(`${headerPart}.${claimsPart}`, 'ascii'), key, signature)) return undefined;

    const claims = JSON.parse(utf8.decode(decodeSegment(claimsPart)));
    if (!isObject(claims) || !['iss', 'aud', 'sub', 'exp'].every(field => Object.hasOwn(claims, field))) return undefined;
    const { iss, aud, sub, exp, nbf } = claims;
    const now = Math.floor(Date.now() / 1000);
    if (iss !== issuer || !isId(sub) || !Number.isSafeInteger(exp) || exp <= now) return undefined;
    if (aud !== audience && !(Array.isArray(aud) && aud.every(isNonemptyString) && aud.includes(audience))) return undefined;
    if (Object.hasOwn(claims, 'nbf') && (!Number.isSafeInteger(nbf) || nbf > now)) return undefined;
    return sub;
  } catch {
    return undefined;
  }
}
