import { ADMISSION_HEADER, APPROVAL_HEADER, DEVICE_GET, DEVICE_HEADER, DEVICE_SUBMIT } from './authority.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { DEVICE_ROUTE, authenticateDevice, loadDeviceGrants, loadDeviceKeys } from './device-auth.mjs';
import { devicePrincipal } from './principal.mjs';
import { ENROL_ACTION, REVOKE_ACTION, RUNTIME_NAME, enrolDigest, revokeDigest } from './runtime-action.mjs';

// The two entrypoints that are now proxies (design §3, §10/S1). The relay holds no device grant, no pairing code, no
// runtime registry and no turn row: it verifies a device credential against configured values, decides whether this route
// may be addressed at all, and forwards the request - same origin, same path, same method, same body - to the worker that
// owns the state. What crosses is not the device's credential but two relay-signed tokens: an assertion of what the relay
// admitted (this subject, agent, operation and turn) and, for a submission, the admission a privileged operation inside
// that turn needs. The worker verifies them with public keys and answers with its own wire, which is what a device and a
// companion see.
//
// Three things this module is deliberate about:
//
// * **Compatibility, not a new API.** Every path, method, status and body a client could already receive is preserved,
//   including the refusals the relay makes on its own (a bad device token, a spent pairing code, an unreachable worker).
// * **The relay is still a ceiling.** The device ingress keeps the operator's configured key set and grants, so a device
//   the config does not name never reaches a pod, and a credential never crosses to one: a compromised pod holds a
//   signature it could not have minted, for one agent and one turn, instead of a bearer it could replay elsewhere. The
//   pairing approval can only be minted for the owner who started the pairing, for this agent, and bound to the exact
//   pairing material — and only after that owner has confirmed the claim the worker recorded for it (design §14.22).
// * **Fail closed on silence.** An unreachable worker is a 503, never an empty success and never a queued write.
// * **The relay is the authority for a pairing.** A worker's `200` on an enrolment is not an approval: it is reported to
//   the companion only when this process approved that very claim itself and holds the result, and a `200` nobody approved
//   is refused and logged once. The claim id an owner acts on is minted here, not accepted from the worker, so a stale
//   browser click can only decide the claim it was shown.

const MAX_DEVICE_BODY = 32 * 1024;
const MAX_RUNTIME_BODY = 64 * 1024;
// The owner's decision on a claim this relay recorded, addressed by the id it minted for that claim.
const PENDING_APPROVE_ROUTE = /^\/api\/runtimes\/pending\/([0-9a-f-]{36})\/approve$/;
const PENDING_DENY_ROUTE = /^\/api\/runtimes\/pending\/([0-9a-f-]{36})\/deny$/;
const PENDING_PATH = '/api/runtimes/pending';
const PAIRING_ID = /^[0-9a-f-]{36}$/;
// The runtime routes as the relay serves them. `execute` is worker-authenticated; `enroll`, `poll` and `result` are not,
// because their callers are a companion with no session and a device with no worker token.
const COMPANION_ROUTE = /^\/v1\/runtime\/(enroll|poll|result)$/;
const REVOKE_ROUTE = /^\/api\/runtimes\/([0-9a-f-]{36})\/revoke$/;
const ENROL_FIELDS = ['code', 'name', 'key'];
const AGENT = /^[A-Za-z0-9_-]{1,128}$/;
const TURN_ID = /^[A-Za-z0-9_-]{1,128}$/;
// The Device API's own text bound, restated here because the relay refuses an over-long submission before it mints for it.
const MAX_SUBMISSION_TEXT = 4000;
const PAIRING_KEY = /^[A-Za-z0-9_-]{43}$/;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, fields) => isObject(value) && Object.keys(value).length === fields.length &&
  fields.every(field => Object.hasOwn(value, field));
const hasBody = req => req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length']) > 0;

// A proxy refusal, in the vocabulary the surface it answers already used. The worker's own vocabulary is passed through
// untouched; these are only the answers the relay makes without asking the worker.
const rejectIn = (res, status, error, headers) => write(res, status, { error }, headers);
// A refusal the relay made *about* a worker, rather than one it made on its own: `forward` throws with a `statusCode` and,
// when the refusal has a body of its own, that body. A `503 protocol_skew` names both numbers and must reach the device or
// the companion intact - collapsing it to a generic 503 would tell the caller nothing it could act on, which is the whole
// point of the refusal. Anything without a structured body stays the surface's own answer.
function structured(error, res, fallback) {
  if (Number.isInteger(error?.statusCode) && error?.body !== undefined) {
    return write(res, error.statusCode, error.body);
  }
  return fallback();
}

function write(res, status, body, headers) {
  if (res.destroyed) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(JSON.stringify(body));
}

// The worker's answer, forwarded as it arrived: its status, its body and the two headers a client acts on.
// What a worker's answer may reach a browser as (design §3 "Stateless proxy": allowlisted routes, methods and content
// types, `nosniff`, never worker content as `text/html`). The worker's `content-type` is a claim about bytes this process
// has not interpreted, so it is never echoed: the type is chosen here, from this list, and the canonical spelling is what a
// client sees. Everything else - `text/html` first of all - becomes an opaque download with `content-disposition:
// attachment`, which is the only shape in which a worker-controlled body cannot be parsed as a document on the shell's own
// origin. JSON keeps its charset because the browser needs it to decode a body that is not ASCII; the images are the ones a
// turn's transcript can hold; octet-stream is the escape hatch for bytes.
const SERVED = Object.freeze([
  [/^application\/json(?:; ?charset=utf-8)?$/, 'application/json; charset=utf-8'],
  [/^image\/png$/, 'image/png'],
  [/^image\/jpeg$/, 'image/jpeg'],
  [/^image\/webp$/, 'image/webp'],
  [/^image\/gif$/, 'image/gif'],
  [/^application\/octet-stream$/, 'application/octet-stream'],
]);
const OPAQUE = 'application/octet-stream';

// The worker's answer, forwarded as it arrived: its status, its body, and the two headers a client acts on. Nothing is
// re-derived here - that is the point of a proxy - except the content type, which is a security decision rather than a
// passthrough (see `SERVED`).
function pass(res, answer) {
  if (res.destroyed) return;
  const header = name => answer.headers.get(name);
  const declared = (header('content-type') ?? '').trim().toLowerCase();
  const type = SERVED.find(([pattern]) => pattern.test(declared))?.[1];
  res.writeHead(answer.status, {
    'content-type': type ?? OPAQUE,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(type === undefined && { 'content-disposition': 'attachment' }),
    ...(header('www-authenticate') && { 'www-authenticate': header('www-authenticate') }),
    ...(header('allow') && { allow: header('allow') }),
  });
  res.end(answer.body);
}

// The request body, bounded before it is forwarded. `json` is false for the Device API, whose body the worker validates:
// this reads bytes, it does not interpret them.
async function readBody(req, max) {
  const types = req.headersDistinct['content-type'];
  const type = types?.length === 1 ? types[0] : undefined;
  if (type === undefined || type.split(';')[0].trim().toLowerCase() !== 'application/json') return { error: 415 };
  if (Number(req.headers['content-length']) > max) return { error: 413 };
  let size = 0;
  const chunks = [];
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > max) return { error: 413 };
      chunks.push(chunk);
    }
  } catch {
    return { error: 400 };
  }
  return { bytes: Buffer.concat(chunks), type };
}

function parseJson(bytes) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}

/**
 * The Device API's ingress. `forward(agent, request)` sends the request to that agent's worker and returns
 * `{status, headers, body}`. The device credential, the route, the method and the grant are decided here exactly as the
 * relay's Device API decided them, so a device that worked before this cutover sees the same answers. The worker answers
 * on the second hop with a token-verified answer, not a second verification of the same credential.
 */
export function createDeviceIngress({ device, agents, forward, mint, admit }) {
  const keys = loadDeviceKeys(device.keys);
  const grants = loadDeviceGrants(device.grants);
  const { issuer, audience } = device;
  // The credential is only ever checked against configured values, so an empty issuer or audience would accept nothing and
  // must not start: this is the same startup check the Device API made.
  if (typeof issuer !== 'string' || issuer.trim() === '' || typeof audience !== 'string' || audience.trim() === '') {
    throw new TypeError('Device issuer and audience are required');
  }
  // A device request crosses to the pod as two relay-signed tokens and nothing else: the assertion that says what was
  // admitted, and the admission that authorises a privileged operation inside the turn it admits. A surface without a
  // minter could only forward a credential, which is exactly what this replaced.
  if (typeof mint !== 'function' || typeof admit !== 'function') {
    throw new TypeError('A device ingress needs an assertion minter and an admission minter');
  }

  return async function deviceIngress(req, res) {
    const reject = (status, error, headers) => rejectIn(res, status, error, headers);
    const subject = authenticateDevice(req, keys, issuer, audience);
    if (!subject) return reject(401, 'unauthorized', { 'www-authenticate': 'Bearer realm="Manolo Device API"' });
    const route = DEVICE_ROUTE.exec(req.url);
    if (!route) return reject(404, 'not_found');
    const [, agent, routeTurnId] = route;
    // This relay serves the agents it is configured for. A route naming any other agent is not a route here, so it never
    // becomes a request to a pod whose config the operator has not wired to accept devices.
    if (!agents.has(agent)) return reject(404, 'not_found');
    const method = routeTurnId === undefined ? 'POST' : 'GET';
    const action = method === 'POST' ? 'submit' : 'get';
    if (req.method !== method) return reject(405, 'method_not_allowed', { allow: method });
    if (!grants.get(subject)?.get(agent)?.has(action)) return reject(403, 'forbidden');

    let body;
    let turnId = routeTurnId;
    let text;
    if (action === 'submit') {
      const read = await readBody(req, MAX_DEVICE_BODY);
      if (read.error === 415) return reject(415, 'unsupported_media_type');
      if (read.error === 413) return reject(413, 'payload_too_large');
      if (read.error === 400) return reject(400, 'bad_request');
      body = read.bytes;
      // A device submission is a JSON document the worker parses and validates itself. An unparsable one is refused here
      // rather than forwarded, so a pod is never asked to answer a body that cannot be a submission. The two fields are
      // read here for one reason: the turn id and the text are what the relay's own tokens are bound to, so it cannot sign
      // for a submission it cannot read. The text bound is the Device API's own, so a submission the worker would refuse is
      // refused here instead of being minted for first.
      const submission = parseJson(body);
      if (!isObject(submission)) return reject(400, 'bad_request');
      if (typeof submission.id !== 'string' || !TURN_ID.test(submission.id) || typeof submission.text !== 'string' ||
          submission.text.length === 0 || submission.text.length > MAX_SUBMISSION_TEXT) return reject(400, 'bad_request');
      turnId = submission.id;
      text = submission.text;
    } else if (hasBody(req)) return reject(400, 'bad_request');

    const owner = devicePrincipal(subject);
    let headers;
    try {
      headers = {
        // The device's own credential does not cross this line. What does is an assertion of what the relay just admitted -
        // this subject, this agent, this operation, this turn - so a pod holds nothing it could replay at another agent.
        [DEVICE_HEADER]: mint({ owner, agent, action: action === 'submit' ? DEVICE_SUBMIT : DEVICE_GET, turnId }),
        ...(action === 'submit' && { [ADMISSION_HEADER]: admit({ owner, agent, clientId: turnId, input: text }) }),
      };
    } catch {
      // A claim this process cannot sign for is a refusal, never a request forwarded without its tokens.
      return reject(503, 'service_unavailable');
    }

    let answer;
    try {
      answer = await forward(agent, {
        method: req.method,
        path: req.url,
        headers,
        ...(body !== undefined && { contentType: req.headersDistinct['content-type'][0], body }),
      });
    } catch (error) {
      return structured(error, res, () => reject(503, 'service_unavailable'));
    }
    return pass(res, answer);
  };
}

/**
 * The runtime ingress: the companion's three routes, the owner's runtime inventory and pairing, and the agent's execute.
 * The pairing approval is minted here - the relay is the only component that knows who is asking - but only *after* the
 * owner has confirmed the device: a companion's enrolment records a claim in the worker, the owner sees the device's name
 * and key fingerprint, and the approval is minted over the recorded claim when they approve it (design §1, §4, §13.15).
 * The relay therefore never signs pairing material no owner has been shown, and the key itself never reaches a browser.
 *
 * `mint({owner, agent, action, digest})` returns an approval token; `forward(agent, request)` proxies; `ownerAllowed(name)`
 * says whether this owner is the runtime agent's own;
 */
export function createRuntimeIngress({ agent, forward, mint, ownerAllowed }) {
  // Construction is where trusted configuration is checked, exactly as it was on the runtime relay this replaces: a
  // surface that cannot reach a worker, mint an approval or tell whose owner it serves is a startup failure.
  if (typeof agent !== 'string' || !AGENT.test(agent)) throw new TypeError('A runtime ingress needs the agent id it serves');
  if (typeof forward !== 'function' || typeof mint !== 'function' || typeof ownerAllowed !== 'function') {
    throw new TypeError('A runtime ingress needs a forwarder, an approval minter and the owners it serves');
  }
  // A pairing code and the owner who asked for it. This is the one runtime record the relay keeps while a pairing is in
  // flight, and it is process-local on purpose: a pairing in progress does not survive a restart, exactly as the code it
  // belongs to did not. Nothing about a paired device - its id, its name, its key, whether it is online - is here.
  const pairings = new Map();
  const MAX_PAIRINGS = 32;
  // The claims a live code has collected, by the id **this process** minted for each: what the owner is shown and, when
  // they approve, what the approval is minted over. The digest material (`code`, `name`, `key`) is held here because it
  // exists nowhere else - the worker records the digest, not the key - and it is what the relay retries the enrolment
  // with. A claim is frozen the moment it is recorded: nothing about the material an owner is shown can change after they
  // have seen it, and the id is the relay's own rather than one the worker supplied, so a stale click cannot make this
  // process sign material for a device nobody confirmed. It expires with the code, and is never rendered with its key:
  // the browser sees `fingerprint`, a short hash of it.
  const pending = new Map();
  // The enrolment each decided claim produced, kept beside the (immutable) claim until it expires: that is what makes a
  // second approval idempotent and what lets the companion's own unchanged retry collect a pairing whose approval answer
  // was lost. Stored apart from the claim so a late `428` for the same code cannot unset a decision already made.
  const settled = new Map();
  const MAX_PENDING = 32;
  // One decision per claim at a time. Two concurrent approvals would otherwise both read "undecided", both mint, and the
  // second could replace the first's result; a refusal could likewise land in the middle of an approval the worker is
  // already acting on.
  const decisions = new Map();
  const FINGERPRINT_HEX = 16;
  // Domain-separated, so the digest a browser sees cannot be confused with any other hash this system takes of a key.
  const fingerprint = key => createHash('sha256').update(`manolo.runtime.fingerprint\u0000${key}`).digest('hex').slice(0, FINGERPRINT_HEX);

  const remember = (code, owner, expires) => {
    if (pairings.size >= MAX_PAIRINGS) pairings.delete(pairings.keys().next().value);
    pairings.set(code, { owner, expires });
  };
  const pairing = code => {
    const entry = pairings.get(code);
    if (!entry) return undefined;
    // An expired code is dropped rather than kept for a later comparison: the worker refuses it too, but the relay must
    // not mint an approval it can already see is useless.
    if (!Number.isSafeInteger(entry.expires) || entry.expires <= Date.now()) {
      pairings.delete(code);
      return undefined;
    }
    return entry;
  };
  const prunePending = () => {
    for (const [id, claim] of pending) {
      if (Number.isSafeInteger(claim.expires) && claim.expires > Date.now()) continue;
      pending.delete(id);
      settled.delete(id);
    }
  };
  // An unknown or expired id is the same answer: the claim the owner is acting on no longer exists, so nothing is signed.
  const claimById = id => {
    prunePending();
    return pending.get(id);
  };
  const resultOf = claim => (claim === undefined ? undefined : settled.get(claim.pairingId));
  const claimByCode = code => {
    prunePending();
    return [...pending.values()].find(claim => claim.code === code);
  };
  // The companion's retry is matched against the claim the relay recorded - the same code, name and key it forwarded - and
  // never against what this request says, so a retry that changes the material is not the claim that was decided.
  const claimFor = claimed => {
    const claim = claimByCode(claimed.code);
    return claim !== undefined && claim.name === claimed.name && claim.key === claimed.key ? claim : undefined;
  };
  // Decisions on one claim run one after another. `previous.then(run, run)` runs the next decision whether or not the
  // previous one refused, and the queue holds a promise that never rejects, so one failure cannot poison the next.
  const serialized = (id, run) => {
    const next = (decisions.get(id) ?? Promise.resolve()).then(run, run);
    const tail = next.then(() => {}, () => {});
    decisions.set(id, tail);
    void tail.then(() => { if (decisions.get(id) === tail) decisions.delete(id); });
    return next;
  };
  // Recorded once per code, and frozen: a second `428` for the same code keeps the claim the owner was shown rather than
  // replacing it, and nothing can change the material an approval will be minted over. Only a settled record is ever
  // dropped for room - an undecided claim is a decision the owner is being asked to make - and a full set of undecided
  // claims refuses the park instead of forgetting one of them.
  const rememberClaim = ({ entry, claimed, workerId }) => {
    prunePending();
    const existing = claimByCode(claimed.code);
    if (existing !== undefined) return existing;
    if (pending.size >= MAX_PENDING) {
      const decided = [...pending.values()].find(claim => resultOf(claim) !== undefined);
      if (decided === undefined) return undefined;
      pending.delete(decided.pairingId);
      settled.delete(decided.pairingId);
    }
    const claim = Object.freeze({
      pairingId: randomUUID(), workerId, owner: entry.owner, code: claimed.code, name: claimed.name, key: claimed.key,
      digest: enrolDigest({ agent, code: claimed.code, name: claimed.name, key: claimed.key }),
      fingerprint: fingerprint(claimed.key), expires: entry.expires,
    });
    pending.set(claim.pairingId, claim);
    return claim;
  };
  // Said once per process: a worker answering success for an unapproved enrolment is the failure this surface exists to
  // catch, and one line is what an operator needs. Never the key, never the digest, never a token.
  let refusedUnapproved = false;

  // Forwarded as the worker's own caller: this process holds the worker token, the caller of this route does not.
  const asWorker = (path, { owner, method = 'GET', body, contentType, headers } = {}) =>
    forward(agent, { method, path, owner, body, contentType, headers });

  // The online paired runtimes a turn may be offered, from the worker's own inventory. An unreachable worker yields none:
  // the turn is admitted without runtime authority rather than with a device the worker does not hold.
  async function targets(owner) {
    try {
      const answer = await asWorker('/api/runtimes', { owner, timeout: 3000 });
      if (answer.status !== 200) return [];
      const list = parseJson(answer.body)?.runtimes;
      if (!Array.isArray(list)) return [];
      return list.filter(entry => isObject(entry) && entry.online === true && typeof entry.name === 'string' &&
        RUNTIME_NAME.test(entry.name)).map(entry => entry.name).slice(0, 8);
    } catch {
      return [];
    }
  }

  // The owner's routes. The relay has already established who is asking and that this agent is theirs; this handler keeps
  // the two owner-approval-bound actions exact and forwards the rest.
  async function owner(req, res, path, asserted) {
    if (typeof asserted !== 'string' || !ownerAllowed(asserted)) throw fail(404);
    let answer;
    try {
      if (req.method === 'GET' && path === '/api/runtimes') {
        answer = await asWorker(path, { owner: asserted });
      } else if (req.method === 'GET' && path === PENDING_PATH) {
        // What the owner is being asked to confirm: the name the device claims and a short fingerprint of its key. The key
        // never crosses into the browser, so a browser compromise cannot yield a pairing credential, and the fingerprint is
        // only a way to tell two devices apart. A claim that has been decided is no longer offered, whatever its result.
        prunePending();
        return write(res, 200, [...pending.values()]
          .filter(claim => claim.owner === asserted && resultOf(claim) === undefined)
          .sort((left, right) => left.expires - right.expires)
          .map(claim => ({ pairingId: claim.pairingId, name: claim.name, fingerprint: claim.fingerprint, expiresAt: claim.expires })));
      } else if (req.method === 'POST' && (PENDING_APPROVE_ROUTE.test(path) || PENDING_DENY_ROUTE.test(path))) {
        const read = await readBody(req, 1024);
        if (read.error) throw fail(read.error);
        if (!exact(parseJson(read.bytes), [])) throw fail(400);
        // The id is the one this relay minted when it recorded the claim. An id the worker supplied names nothing here, and
        // an unknown or expired one is refused before anything is signed or forwarded.
        const id = (PENDING_APPROVE_ROUTE.exec(path) ?? PENDING_DENY_ROUTE.exec(path))[1];
        const known = claimById(id);
        // Only the owner the code was minted for can decide its claim.
        if (!known || known.owner !== asserted) throw fail(404);
        const decision = await serialized(known.pairingId, async () => {
          // Read again under the claim's own lock: the queue may have been entered before an earlier decision settled it.
          const claim = claimById(id);
          if (!claim || claim.owner !== asserted) throw fail(404);
          const enrolled = resultOf(claim);
          if (PENDING_DENY_ROUTE.test(path)) {
            // A claim that has already been approved is not pending: the device is paired, and taking it away is a
            // revocation - a different action with its own approval - not the withdrawal of a request.
            if (enrolled !== undefined) throw fail(404);
            // Refusal is final for this claim and this code: the relay forgets both first, so no approval can be minted
            // even if the worker is unreachable, and then tells the worker to drop the claim it recorded. A worker that
            // refuses (already gone, or restarted) changes nothing that matters - the pairing cannot complete either way.
            pending.delete(id);
            settled.delete(id);
            pairings.delete(claim.code);
            try {
              await asWorker(`${PENDING_PATH}/${claim.workerId}/deny`, {
                owner: asserted, method: 'POST', body: Buffer.from('{}'), contentType: 'application/json',
              });
            } catch {
              // Best effort by design: the relay's own record is already gone.
            }
            return { status: 200, body: { ok: true } };
          }
          // Approving twice is the same pairing: a claim that has already been enrolled answers with the enrolment it
          // produced and mints nothing, so a second click cannot create a second device.
          if (enrolled !== undefined) return { status: 200, body: enrolled };
          // The approval is minted over the claim the owner was shown, for the owner who asked for the code and this
          // agent, and the enrolment is retried here, by the relay, so the companion's contract does not change: it
          // presented a code and a name, and the device ends up paired with the same wire, one owner decision later.
          const approval = mint({ owner: claim.owner, agent, action: ENROL_ACTION, digest: claim.digest });
          const retried = await asWorker('/v1/runtime/enroll', {
            method: 'POST',
            body: Buffer.from(JSON.stringify({ code: claim.code, name: claim.name, key: claim.key })),
            contentType: 'application/json',
            headers: { [APPROVAL_HEADER]: approval },
          });
          if (retried.status !== 200) {
            // The worker refused the claim (expired with the code, spent, or a name/key already paired). The claim is gone
            // whatever the reason, so the owner is told the pairing is no longer pending rather than left to retry a
            // decision that can never land.
            pending.delete(id);
            settled.delete(id);
            pairings.delete(claim.code);
            throw fail(404);
          }
          const paired = parseJson(retried.body);
          if (!isObject(paired) || typeof paired.id !== 'string' || typeof paired.name !== 'string') {
            pending.delete(id);
            settled.delete(id);
            pairings.delete(claim.code);
            throw fail(503);
          }
          // The result is kept until the code expires: that is what makes a second approval idempotent, and what lets the
          // companion's own unchanged retry receive the `{id, name}` its enrolment would have returned had it been
          // approved while the request was open.
          settled.set(claim.pairingId, { id: paired.id, name: paired.name });
          // The code is spent, so no other device can present it and no second claim can be created for it.
          pairings.delete(claim.code);
          return { status: 200, body: settled.get(claim.pairingId) };
        });
        return write(res, decision.status, decision.body);
      } else if (req.method === 'POST' && path === '/api/runtimes/enroll') {
        // An empty body is the whole request, checked before anything is minted or forwarded.
        const read = await readBody(req, 1024);
        if (read.error) throw fail(read.error);
        if (!exact(parseJson(read.bytes), [])) throw fail(400);
        answer = await asWorker(path, { owner: asserted, method: 'POST', body: Buffer.from('{}'), contentType: 'application/json' });
        // The code belongs to the owner who minted it, so the approval the companion's enrolment carries can only name
        // this owner - never the companion's, which has no session at all.
        if (answer.status === 200) {
          const minted = parseJson(answer.body);
          if (typeof minted?.code === 'string' && PAIRING_KEY.test(minted.code) && Number.isSafeInteger(minted.expires)) {
            remember(minted.code, asserted, minted.expires);
          }
        }
      } else if (req.method === 'POST' && REVOKE_ROUTE.test(path)) {
        const id = REVOKE_ROUTE.exec(path)[1];
        const read = await readBody(req, 1024);
        if (read.error) throw fail(read.error);
        if (!exact(parseJson(read.bytes), [])) throw fail(400);
        // The approval names this owner, this agent and this device id, and the worker recomputes the digest from the id in
        // the route. An owner cannot mint one for an agent that is not theirs (refused above) or for a device this route
        // does not name.
        answer = await asWorker(path, {
          owner: asserted,
          method: 'POST',
          body: Buffer.from('{}'),
          contentType: 'application/json',
          headers: { [APPROVAL_HEADER]: mint({ owner: asserted, agent, action: REVOKE_ACTION, digest: revokeDigest({ agent, id }) }) },
        });
      } else {
        throw fail(404);
      }
    } catch (error) {
      if (error?.statusCode) throw error;
      throw fail(503);
    }
    return pass(res, answer);
  }

  // The companion's routes, on the runtime origin a pre-existing companion already points at.
  async function device(req, res, path) {
    if (req.method !== 'POST' || !COMPANION_ROUTE.test(path)) return rejectIn(res, 404, 'not_found');
    const read = await readBody(req, MAX_RUNTIME_BODY);
    if (read.error === 415) return rejectIn(res, 415, 'unsupported_media_type');
    if (read.error === 413) return rejectIn(res, 413, 'payload_too_large');
    if (read.error === 400) return rejectIn(res, 400, 'bad_request');
    let body = read.bytes;
    let claimed;
    let entry;
    if (path === '/v1/runtime/enroll') {
      claimed = parseJson(body);
      if (!exact(claimed, ENROL_FIELDS) || typeof claimed.code !== 'string' || !PAIRING_KEY.test(claimed.code) ||
          typeof claimed.name !== 'string' || !RUNTIME_NAME.test(claimed.name) ||
          typeof claimed.key !== 'string' || !PAIRING_KEY.test(claimed.key)) {
        return rejectIn(res, 400, 'bad_request');
      }
      // A companion whose enrolment was parked until the owner decided retries the identical request. The decision and its
      // result are replayed here - the same `{id, name}`, no second enrolment, nothing minted - which is how an unchanged
      // companion collects the 200 its enrolment would have returned had it been approved while the request was open. A
      // retry that changes the name or the key is not that claim, and falls through to the ordinary path, which refuses the
      // settled code it is carrying.
      const decided = claimFor(claimed);
      if (decided !== undefined && resultOf(decided) !== undefined) return write(res, 200, resultOf(decided));
      // An unknown or expired code is the same answer the relay gave before it held any device state: the pairing cannot be
      // completed. Nothing is forwarded, so no claim is recorded for a code the worker would refuse anyway.
      entry = pairing(claimed.code);
      if (!entry) return rejectIn(res, 401, 'Request rejected');
    }
    let answer;
    try {
      answer = await forward(agent, {
        method: 'POST', path, body, contentType: read.type,
        // The companion's own key travels unchanged; it is the pairing credential, and the worker is what checks it. The
        // enrolment itself carries no approval: nothing about this device has been shown to the owner yet, so there is
        // nothing an owner could have sanctioned. The worker records the claim and answers 428 with the id the owner's
        // decision will name.
        ...(path === '/v1/runtime/enroll' ? {} : { authorization: req.headersDistinct.authorization?.[0] }),
      });
    } catch (error) {
      return structured(error, res, () => rejectIn(res, 503, 'Service unavailable'));
    }
    if (path === '/v1/runtime/enroll' && answer.status === 428) {
      const asked = parseJson(answer.body);
      // The worker parked the claim it recorded, and this is where the relay records its own view of it: the material the
      // worker hashed, the fingerprint of the key (never the key itself, outside this process) and an id minted here. The
      // worker's own id is kept only to withdraw the claim it recorded; what the owner sees, and what a decision names, is
      // this process's. A `428` for a code that already has a claim cannot replace or unset it, so a late park cannot undo
      // a decision the owner already made.
      if (isObject(asked) && asked.status === 'approval_required' && typeof asked.pairingId === 'string' &&
          PAIRING_ID.test(asked.pairingId) && Number.isSafeInteger(entry.expires)) {
        const claim = rememberClaim({ entry, claimed, workerId: asked.pairingId });
        if (claim === undefined) return rejectIn(res, 503, 'Service unavailable');
        // A park that arrives *after* the owner decided - a request that was in flight while the approval landed - is
        // answered with the decision rather than with a notice that would leave the companion waiting on a claim that is
        // already over. It changes nothing about the claim: the material and the result are the ones already recorded.
        const paired = resultOf(claim);
        if (paired !== undefined) return write(res, 200, paired);
        return write(res, 428, { status: 'approval_required', pairingId: claim.pairingId });
      }
    }
    // A worker's `200` is not an approval. Enrolment succeeds for the companion only for a claim this relay approved itself
    // and holds the result of - the one path in which a person was shown this device's name and key fingerprint. A worker
    // that reports success for an enrolment nobody approved is refused instead of passed through, because a compromised
    // pod could otherwise activate a machine on the strength of its own answer.
    if (path === '/v1/runtime/enroll' && answer.status === 200) {
      const approved = claimFor(claimed);
      const paired = resultOf(approved);
      if (paired !== undefined) return write(res, 200, paired);
      // Once per process, and never with any key material: the fact is what an operator needs, the device is not.
      if (!refusedUnapproved) {
        refusedUnapproved = true;
        console.warn('Manolo relay: a runtime worker reported a completed enrolment this relay never approved; refusing it.');
      }
      return rejectIn(res, 503, 'Service unavailable');
    }
    return pass(res, answer);
  }

  // The agent's own execution, relayed. The relay decides nothing about it beyond which agent may ask: the admission
  // token that arrives is verified by the worker against its own turn store, and liveness is the worker's own turn
  // service - there is no relay lease to consult (design §1, §4).
  async function execute(req, res, caller) {
    if (caller !== agent) throw fail(403);
    const read = await readBody(req, MAX_RUNTIME_BODY);
    if (read.error) throw fail(read.error);
    // The caller's own admission token crosses unchanged, and is the only token the worker will verify for this request.
    // It used to be dropped here, which left the worker with nothing presented and made it fall back to the token it stored
    // when the turn was admitted - so a caller could not tell that the credential it presented had been ignored, and a
    // fresh-but-different token was never checked. Exactly one value is forwarded; an ambiguous or duplicated header is
    // forwarded as none, which the worker refuses.
    const admission = req.headersDistinct[ADMISSION_HEADER];
    let answer;
    try {
      answer = await forward(agent, {
        method: 'POST', path: '/v1/runtime/execute', body: read.bytes, contentType: read.type,
        headers: admission?.length === 1 ? { [ADMISSION_HEADER]: admission[0] } : {},
      });
    } catch (error) {
      // A structured refusal about the worker (a version skew) keeps its own status and body; anything else is the
      // runtime surface's own 503.
      if (Number.isInteger(error?.statusCode) && error?.body !== undefined) {
        throw Object.assign(fail(error.statusCode), { body: error.body });
      }
      throw fail(503);
    }
    return pass(res, answer);
  }

  return { device, owner, execute, targets };
}

const fail = statusCode => Object.assign(new Error('Request rejected'), { statusCode });
