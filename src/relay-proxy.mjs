import { ADMISSION_HEADER, APPROVAL_HEADER, DEVICE_GET, DEVICE_HEADER, DEVICE_SUBMIT } from './authority.mjs';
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
//   pairing material.
// * **Fail closed on silence.** An unreachable worker is a 503, never an empty success and never a queued write.

const MAX_DEVICE_BODY = 32 * 1024;
const MAX_RUNTIME_BODY = 64 * 1024;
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
 * The pairing approval is minted here - the relay is the only component that knows who is asking - and the worker
 * verifies it against the exact action it is about to perform.
 *
 * `mint({owner, agent, action, digest})` returns an approval token; `forward(agent, request)` proxies; `ownerAllowed(name)`
 * says whether this owner is the runtime agent's own.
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
    let headers;
    let body = read.bytes;
    if (path === '/v1/runtime/enroll') {
      // Pairing is the privileged action: the relay proves the owner sanctioned *this* pairing material, and the worker
      // verifies that approval against the body it is about to act on. The code is what names the owner.
      const claimed = parseJson(body);
      if (!exact(claimed, ENROL_FIELDS) || typeof claimed.code !== 'string' || !PAIRING_KEY.test(claimed.code) ||
          typeof claimed.name !== 'string' || !RUNTIME_NAME.test(claimed.name) ||
          typeof claimed.key !== 'string' || !PAIRING_KEY.test(claimed.key)) {
        return rejectIn(res, 400, 'bad_request');
      }
      const entry = pairing(claimed.code);
      // An unknown or expired code is the same answer the relay gave before it held any device state: the pairing cannot
      // be completed. No approval is minted, so nothing reaches the worker at all.
      if (!entry) return rejectIn(res, 401, 'Request rejected');
      headers = {
        [APPROVAL_HEADER]: mint({
          owner: entry.owner, agent, action: ENROL_ACTION,
          digest: enrolDigest({ agent, code: claimed.code, name: claimed.name, key: claimed.key }),
        }),
      };
    }
    let answer;
    try {
      answer = await forward(agent, {
        method: 'POST', path, body, contentType: read.type,
        // The companion's own key travels unchanged; it is the pairing credential, and the worker is what checks it.
        ...(path === '/v1/runtime/enroll'
          ? { headers }
          : { authorization: req.headersDistinct.authorization?.[0] }),
      });
    } catch (error) {
      return structured(error, res, () => rejectIn(res, 503, 'Service unavailable'));
    }
    // A spent code is spent: the pairing is over, and a replay is refused by the worker rather than re-approved here.
    if (path === '/v1/runtime/enroll' && answer.status === 200) pairings.delete(parseJson(body).code);
    return pass(res, answer);
  }

  // The agent's own execution, relayed. The relay decides nothing about it beyond which agent may ask: the admission
  // token that arrives is verified by the worker against its own turn store, and the turn's liveness is the worker's own
  // row - there is no relay lease to consult (design §1, §4).
  async function execute(req, res, caller) {
    if (caller !== agent) throw fail(403);
    const read = await readBody(req, MAX_RUNTIME_BODY);
    if (read.error) throw fail(read.error);
    let answer;
    try {
      answer = await forward(agent, { method: 'POST', path: '/v1/runtime/execute', body: read.bytes, contentType: read.type });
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
