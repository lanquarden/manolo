import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  ADMISSION_HEADER, APPROVAL_HEADER, DEVICE_GET, DEVICE_HEADER, DEVICE_SUBMIT, MAX_SKEW_MS, MAX_TTL_MS,
} from './authority.mjs';
import { DEVICE_ROUTE, loadDeviceGrants } from './device-auth.mjs';
import { devicePrincipal } from './principal.mjs';
import { ENROL_ACTION, REVOKE_ACTION, RUNTIME_NAME, enrolDigest, revokeDigest } from './runtime-action.mjs';

// The Device API and runtime execution, inside the worker (design §2, §4, §9/S1). Both were the relay's: the relay held
// the device grants, the runtime registry and the pairing code, and answered `/v1/runtime/execute` on the worker's behalf.
// They are the agent's own state now, so they live where the turn they act on lives, and the relay forwards to this
// module instead of answering for it (`src/relay-proxy.mjs`): the same origins, the same paths and the same wire.
//
// Three things this module is careful about, because they were the reason the relay had to mediate at all:
//
// * **The device credential does not cross the relay's hop.** A device presents its own JWT to the relay origin, where it
//   is verified against the configured issuer and grant; what reaches this process is an assertion of *what the relay
//   admitted* - this subject, this agent, this operation and this turn - verified with public keys. Forwarding the
//   credential instead let a compromised worker replay one device bearer against any other agent where the same subject
//   held a grant, which is exactly what a pod-local check cannot prevent.
// * **Owner authority at execution.** The token proves who admitted which input, so an execute is refused unless a real
//   admission token for *this* turn, this agent and the text this worker actually admitted is presented. The in-pod tool
//   presents the token stored with the row at admission; the HTTP route presents the one on the request. Either way the
//   check is the same, and local liveness is answered from this worker's own turn store (§1 "pod-local liveness").
// * **A per-invocation receipt.** A replay inside the token's lifetime would otherwise run the same command twice on a
//   household machine, so the invocation is recorded durably *before* it is dispatched and a second copy is refused.
// * **Never replay a handoff.** A command handed to a companion whose connection then failed may already have run. The
//   device stays busy until its result or its deadline, and no poller is ever given that command again - not even the
//   same companion reconnecting. `unknown` is the only honest answer, and the tool above says so as well.
//
// What is deliberately *not* claimed: everything here runs in the agent's own process, on a volume its `bash` can rewrite,
// so it is a guard rail and not an independent control (§13.15). The pairing approval below is the only owner sanction,
// and the true enforcement of a device ceiling is the relay's device ingress plus this config. This module states that
// rather than adding a check that only looks like one.

// The controller limit on what a companion may be asked to run. Both files of a pairing are base64url keys of fixed
// length, and a name is what an operator recognises in a list. Bounds are the relay's, kept identical on purpose.
const RUNTIME_KEY = /^[A-Za-z0-9_-]{43}$/;
const MAX_RUNTIMES = 8;
const MAX_TIMEOUT_MS = 120_000;
const POLL_RESPONSE_SLACK_MS = 2500;
const ENROL_TTL_MS = 10 * 60_000;
// Two actions, two meanings. The digest a pairing approval covers is the pairing material the worker is about to act on,
// so an approval for one device cannot pair another; for a revocation it is the device id (`src/runtime-action.mjs`).

// The Device API's own bounds, unchanged from the relay's deleted Device API: this is the same wire contract on a new
// listener, and a client that worked against the relay must not have to learn a second set of limits.
const ID_TEXT = '[A-Za-z0-9_-]{1,128}';
const ID = new RegExp(`^${ID_TEXT}$`);
const MAX_SUBMISSION_BYTES = 32 * 1024;
const MAX_SUBMISSION_TEXT = 4000;

// The runtime routes, whatever listener they end up on. `execute` is worker-authenticated; `enroll`, `poll` and `result`
// are not, because their callers are a companion that has no session and a device with no worker token.
const RUNTIME_ROUTE = /^\/v1\/runtime\/(enroll|poll|result)$/;
const REVOKE_ROUTE = /^\/api\/runtimes\/([0-9a-f-]{36})\/revoke$/;
const EXECUTE_FIELDS = ['turn', 'target', 'command', 'cwd', 'timeoutMs'];
// A receipt only has to outlive the token that could authorise a replay. After the longest lifetime plus the widest skew
// no token can verify at all, so a receipt older than that protects nothing and is dropped instead of accumulating.
const RECEIPT_TTL_MS = MAX_TTL_MS + MAX_SKEW_MS;
const MAX_RECEIPTS = 4096;

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isConfigObject = value => isObject(value) && [null, Object.prototype].includes(Object.getPrototypeOf(value));
const isId = value => typeof value === 'string' && ID.test(value);
const isNonemptyString = value => typeof value === 'string' && value.trim().length > 0;
const onlyFields = (object, fields) => Object.keys(object).every(field => fields.includes(field));
const exact = (object, ...fields) => isObject(object) && Object.keys(object).length === fields.length &&
  fields.every(field => Object.hasOwn(object, field));
const hasBody = req => req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length']) > 0;
const sha = value => createHash('sha256').update(value).digest('hex');
// The digest a caller mints an approval for, and the receipt that closes a replay inside the token's lifetime. The two
// privileged actions and their contract live in `src/runtime-action.mjs`, because the relay mints what this verifies.
const actionDigest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
// Re-exported where the contract's verifier lives, so a caller that verifies an approval and a test that mints one name
// the same module.
export { ENROL_ACTION, REVOKE_ACTION, RUNTIME_NAME, enrolDigest, revokeDigest };

const fail = statusCode => Object.assign(new Error('Request rejected'), { statusCode });

// The device route. The grammar and the bounds are the Device API's, shared with the relay's ingress (`src/device-auth.mjs`)
// so the two surfaces cannot disagree about what a device route is - but the credential the device presented is the
// relay's to verify, and this process sees the assertion it minted.

function respond(req, res, status, body, headers) {
  if (res.destroyed) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(hasBody(req) && !req.readableEnded && { connection: 'close' }),
    ...headers,
  });
  res.end(JSON.stringify(body));
}

// The device submission body, unchanged from the relay's Device API: a client-chosen turn id and the text, nothing else.
async function readSubmission(req) {
  const types = req.headersDistinct['content-type'];
  if (types?.length !== 1 || types[0].split(';')[0].trim().toLowerCase() !== 'application/json') return { error: 415 };
  if (Number(req.headers['content-length']) > MAX_SUBMISSION_BYTES) return { error: 413 };
  let size = 0;
  const chunks = [];
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > MAX_SUBMISSION_BYTES) return { error: 413 };
      chunks.push(chunk);
    }
    const body = JSON.parse(utf8.decode(Buffer.concat(chunks)));
    if (isObject(body) && onlyFields(body, ['id', 'text']) && Object.hasOwn(body, 'id') && Object.hasOwn(body, 'text') &&
        isId(body.id) && isNonemptyString(body.text) && body.text.length <= MAX_SUBMISSION_TEXT) return body;
  } catch {
    // Malformed JSON, invalid UTF-8, or an incomplete body never reaches a hook.
  }
  return { error: 400 };
}

/**
 * Stand up the device and runtime surfaces on a worker.
 *
 * `device` is `{ grants, submit, get }`: the grant list is this worker's own ceiling, and the two hooks own persistence.
 * `submit(subject, agent, id, text, { admission })` admits a turn under `device:<subject>`, storing the admission token
 * the relay minted with it so a privileged operation inside that turn has one, and `get` returns that turn's
 * `{status, text?}` or nothing. A config that also carries `issuer`, `audience` and `keys` - the relay's own fields - is
 * accepted and not read here: verifying a device credential is the relay's job, and a second key set in the pod would be a
 * second authority rather than a second check. `store` is this worker's turn store, which is what answers local liveness
 * for an execution and supplies the input text an admission token was signed over. `runtime` enables the runtime routes;
 * the worker only offers them when it is the configured runtime agent.
 */
export function createWorkerDevice({
  agent, owners, admission, store, db, device, runtime = false, now = Date.now, pollMs = 8000, signal,
  execEnabled = false, turnKey,
} = {}) {
  if (!isId(agent)) throw new TypeError('A worker device surface needs its agent id');
  if (!(owners instanceof Set)) throw new TypeError('A worker device surface needs its owner set');
  if (!admission || typeof admission.verify !== 'function' || typeof admission.verifyApproval !== 'function') {
    throw new TypeError('A worker device surface needs an admission verifier');
  }
  const clock = () => {
    const at = now();
    if (!Number.isSafeInteger(at) || at < 0) throw new TypeError('The runtime clock must return safe integer milliseconds');
    return at;
  };

  // -------------------------------------------------------------------------------------------------------------------
  // Device API
  // -------------------------------------------------------------------------------------------------------------------
  let deviceHandler = null;
  if (device !== undefined && device !== null) {
    const { submit, get } = device;
    if (typeof submit !== 'function' || typeof get !== 'function') {
      throw new TypeError('A worker device surface needs its submit and get hooks');
    }
    // Verifying a submission's admission token needs the key the token is bound to, and that key is derived where the
    // store lives - a second copy of the derivation here could drift from the one the relay mints for.
    if (typeof turnKey !== 'function') {
      throw new TypeError('A worker device surface needs the turn-key derivation an admission is bound to');
    }
    // The grant list is what this process adds to the relay's ceiling; the issuer's keys and the audience are the relay
    // ingress's, because verifying a device credential is what the relay does before it asserts anything (design §4
    // "Where each control is enforced"). A shared config file may carry both halves; only this half is read here.
    const grants = loadDeviceGrants(device.grants);

    // One assertion, one request: the subject, this agent, this operation and this turn id are all covered by the relay's
    // Ed25519 signature, so a submission's own turn id - which only its body knows - is part of what was asserted and
    // cannot be varied afterwards. That is why the body is read, under its bound and after the route and method checks,
    // before the assertion is verified: there is no earlier point at which a submit's digest could be known. A request
    // that arrives with a device bearer instead is unauthenticated here: the credential is the relay's to check, and a pod
    // that accepted it again could replay it somewhere else.
    deviceHandler = async function handleDevice(req, res) {
      try {
        const reply = (code, body, headers) => respond(req, res, code, body, headers);
        const reject = (code, error, headers) => reply(code, { error }, headers);
        const route = DEVICE_ROUTE.exec(req.url);
        if (!route) return reject(404, 'not_found');
        const [, requested, routeTurnId] = route;
        // This worker serves one agent. A grant that names another agent is a configuration this listener cannot honour,
        // so it is refused rather than forwarded to an agent whose turn store this process does not hold.
        if (requested !== agent) return reject(403, 'forbidden');
        const method = routeTurnId === undefined ? 'POST' : 'GET';
        const operation = method === 'POST' ? 'submit' : 'get';
        if (req.method !== method) return reject(405, 'method_not_allowed', { allow: method });

        let body;
        if (operation === 'submit') {
          body = await readSubmission(req);
          if (body.error === 415) return reject(415, 'unsupported_media_type');
          if (body.error === 413) return reject(413, 'payload_too_large');
          if (body.error === 400) return reject(400, 'bad_request');
        } else if (hasBody(req)) return reject(400, 'bad_request');

        const action = operation === 'submit' ? DEVICE_SUBMIT : DEVICE_GET;
        let claims;
        try {
          claims = admission.verifyDevice({
            token: req.headers[DEVICE_HEADER], action, agent,
            turnId: operation === 'submit' ? body.id : routeTurnId,
          });
        } catch {
          return reject(401, 'unauthorized', { 'www-authenticate': 'Bearer realm="Manolo Device API"' });
        }
        // This worker's own ceiling, independent of the relay's: an assertion minted for an action the operator does not
        // grant here is still refused here.
        if (!grants.get(claims.subject)?.get(agent)?.has(operation)) return reject(403, 'forbidden');

        // A submission may arrive with the admission token the relay minted at its own device ingress - it is what a
        // privileged operation inside that turn presents. It is verified here, before anything is admitted, rather than
        // stored on trust and checked lazily: a token that does not verify is a refusal, and the alternative is a turn that
        // silently has no runtime authority when its caller believes it does. A submission that carries none keeps its
        // documented meaning - a turn without that authority - because the Device API's wire is the device's, and a device
        // never supplies this header at all.
        let minted;
        if (operation === 'submit' && req.headers[ADMISSION_HEADER] !== undefined) {
          try {
            const admitted = admission.verify({
              token: req.headers[ADMISSION_HEADER], turn: turnKey(claims.subject, body.id), agent, input: body.text,
            });
            // The token names the principal it admits, and a token for another one can never be spent on this subject's
            // turn: the scope it was minted for is the scope the row is filed under.
            if (admitted.owner !== devicePrincipal(claims.subject)) return reject(403, 'forbidden');
          } catch {
            return reject(403, 'forbidden');
          }
          minted = req.headers[ADMISSION_HEADER];
        }

        let view;
        try {
          const result = operation === 'submit'
            ? await submit(claims.subject, agent, body.id, body.text, { admission: minted })
            : await get(claims.subject, agent, routeTurnId);
          if (operation === 'get' && result == null) return reject(404, 'not_found');
          const { status, text } = result;
          if (!['pending', 'done', 'failed'].includes(status) ||
              (status === 'done' && typeof text !== 'string') ||
              (status === 'failed' && text !== undefined && typeof text !== 'string')) return reject(500, 'internal_error');
          view = { status, ...(status !== 'pending' && text !== undefined && { text }) };
        } catch (error) {
          if (operation === 'submit' && error?.statusCode === 409) return reject(409, 'turn_conflict');
          if (error?.statusCode === 503) return reject(503, 'service_unavailable');
          return reject(500, 'internal_error');
        }
        return reply(200, view);
      } catch {
        if (!res.destroyed) respond(req, res, 500, { error: 'internal_error' });
      }
    };
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Runtime execution
  // -------------------------------------------------------------------------------------------------------------------
  let runtimeSurface = null;
  if (runtime) {
    if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
      throw new TypeError('Runtime execution needs a database for its device registry and receipts');
    }
    if (!store || typeof store.scopeOf !== 'function' || typeof store.row !== 'function') {
      throw new TypeError('Runtime execution needs the worker turn store for local liveness');
    }
    // Devices survive a restart; a pending enrolment does not (below). A receipt is what stops a replay, so it is durable
    // too - and it is a *receipt*, not a queue: nothing here is ever re-dispatched from it.
    //
    // Both tables are on the agent's own volume, which its `bash` can rewrite, and that is accepted rather than papered
    // over (§13.3, §13.11): a compromised agent can unpair its own devices, forge a receipt or delete one. What this buys
    // is refusal of a *replay* and refusal of a *stale* command; the controls that an agent cannot reach are the relay's
    // device ingress and the operator's config, which is why the pairing ceiling stays there (§13.15).
    db.exec(`
      CREATE TABLE IF NOT EXISTS runtime_devices (
        id TEXT PRIMARY KEY NOT NULL, agent TEXT NOT NULL, name TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE, UNIQUE(agent, name)
      );
      CREATE TABLE IF NOT EXISTS runtime_receipts (
        id TEXT PRIMARY KEY NOT NULL, turn TEXT NOT NULL, target TEXT NOT NULL,
        digest TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL
      );
    `);
    const statements = {
      find: db.prepare('SELECT id,name FROM runtime_devices WHERE agent=? AND key_hash=?'),
      all: db.prepare('SELECT id,name FROM runtime_devices WHERE agent=? ORDER BY name'),
      add: db.prepare('INSERT OR IGNORE INTO runtime_devices(id,agent,name,key_hash) VALUES(?,?,?,?)'),
      remove: db.prepare('DELETE FROM runtime_devices WHERE agent=? AND id=?'),
      // The unique digest is the whole mechanism: a second identical invocation changes no row, and the caller is refused
      // before anything reaches a device.
      receipt: db.prepare('INSERT INTO runtime_receipts(id,turn,target,digest,created_at) VALUES(?,?,?,?,?) ON CONFLICT(digest) DO NOTHING'),
      receiptFind: db.prepare('SELECT id FROM runtime_receipts WHERE digest=?'),
      expire: db.prepare('DELETE FROM runtime_receipts WHERE created_at < ?'),
      count: db.prepare('SELECT count(*) AS rows FROM runtime_receipts'),
      oldest: db.prepare('DELETE FROM runtime_receipts WHERE id IN (SELECT id FROM runtime_receipts ORDER BY created_at LIMIT ?)'),
    };
    // A pending enrolment lives in this variable and nowhere else, exactly as it did on the relay: single use, short
    // lived, and gone when the process is. A restart therefore cancels a pairing in progress and leaves paired devices
    // alone, which is today's behaviour kept deliberately.
    let enrollment;
    const polls = new Map();
    const calls = new Map();
    const list = () => statements.all.all(agent).map(({ id, name }) => ({ id, name, online: polls.has(id) || calls.has(id) }));
    const closeDevice = id => {
      polls.get(id)?.finish(null);
      calls.get(id)?.finish({ status: 'unknown' });
    };
    const close = () => {
      for (const id of new Set([...polls.keys(), ...calls.keys()])) closeDevice(id);
    };
    if (signal) signal.addEventListener('abort', close, { once: true });

    // An approval is the owner's sanction of *this* action, so every caller recomputes the digest from the request it is
    // about to perform and refuses without a matching token. A missing, malformed, wrong-purpose or differently-bound
    // approval is the same refusal: nothing here can be reached on the strength of an owner being signed in elsewhere.
    function approved(req, { action, digest, owner }) {
      let claims;
      try {
        claims = admission.verifyApproval({
          token: req.headers[APPROVAL_HEADER], action, agent, digest, ...(owner !== undefined && { owner }),
        });
      } catch {
        throw fail(403);
      }
      // The approval names the owner, so an approval minted for an owner this worker does not serve can never be spent.
      if (!owners.has(claims.owner)) throw fail(403);
      return claims.owner;
    }

    function takeReceipt({ turn, target, digest }) {
      const at = clock();
      statements.expire.run(at - RECEIPT_TTL_MS);
      const { rows } = statements.count.get();
      if (rows >= MAX_RECEIPTS) statements.oldest.run(rows - MAX_RECEIPTS + 1);
      return statements.receipt.run(randomUUID(), turn, target, digest, at).changes === 1;
    }

    // The companion's three routes. `enroll` spends the owner's approval and the pairing code together; `poll` is the long
    // poll a command is handed to; `result` answers one, and is the only thing that frees a device.
    async function companion(req, res, path) {
      const route = RUNTIME_ROUTE.exec(path);
      if (!route) throw fail(404);
      const [, operation] = route;
      if (req.method !== 'POST') throw fail(405);
      if (operation === 'enroll') {
        const body = await readJson(req, 2048);
        if (!exact(body, 'code', 'name', 'key') || typeof body.code !== 'string' || !RUNTIME_KEY.test(body.code) ||
            typeof body.name !== 'string' || !RUNTIME_NAME.test(body.name) || typeof body.key !== 'string' ||
            !RUNTIME_KEY.test(body.key)) throw fail(400);
        // Pairing is the privileged action, so the owner's approval is checked against the exact pairing material. The
        // limit is real and stated: this approval binds fields (`name`, `key`) that the relay cannot know when it mints -
        // it only mints the code - so it can only be honoured once the pairing request itself travels with the approval,
        // which is the wiring for the stage that cuts the relay over. Until then the pairing code is the control, and this
        // check refuses every enrolment that arrives without an approval rather than pretending to enforce one (§13.15).
        approved(req, { action: ENROL_ACTION, digest: enrolDigest({ agent, code: body.code, name: body.name, key: body.key }) });
        if (enrollment === undefined || clock() >= enrollment.expires ||
            !timingSafeEqual(Buffer.from(sha(body.code)), Buffer.from(enrollment.hash))) throw fail(401);
        if (list().length >= MAX_RUNTIMES) throw fail(409);
        const id = randomUUID();
        if (!statements.add.run(id, agent, body.name, sha(body.key)).changes) throw fail(409);
        // Single use: the code is spent only once the device row exists, and a failed insert leaves it usable.
        enrollment = undefined;
        return respond(req, res, 200, { id, name: body.name });
      }

      const unauthenticated = fail(401);
      const key = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
      if (!key || !statements.find.get(agent, sha(key))) throw unauthenticated;
      const body = await readJson(req, 64 * 1024);
      // Authorization can change while the request body is being read: a revocation in between must still be honoured.
      const row = statements.find.get(agent, sha(key));
      if (!row) throw unauthenticated;

      if (operation === 'result') {
        if (!exact(body, 'id', 'exitCode', 'output', 'timedOut') || typeof body.id !== 'string' ||
            (body.exitCode !== null && (!Number.isInteger(body.exitCode) || body.exitCode < 0 || body.exitCode > 0xffffffff)) ||
            typeof body.output !== 'string' || body.output.length > 8000 || typeof body.timedOut !== 'boolean') throw fail(400);
        const call = calls.get(row.id);
        if (!call || call.id !== body.id) throw fail(409);
        call.finish({ status: 'completed', exitCode: body.exitCode, output: body.output, timedOut: body.timedOut });
        return respond(req, res, 200, { ok: true });
      }

      if (!exact(body)) throw fail(400);
      // One outstanding exchange per device. A companion that reconnects while a command may be in flight is told so
      // instead of being handed work, which is what makes an ambiguous handoff safe to be ambiguous.
      if (polls.has(row.id) || calls.has(row.id)) throw fail(409);
      if (signal?.aborted || res.destroyed) throw fail(503);
      const job = await new Promise(resolve => {
        const finish = value => {
          clearTimeout(timer);
          res.off('close', closed);
          polls.delete(row.id);
          resolve(value);
        };
        const closed = () => finish(null);
        const timer = setTimeout(closed, pollMs);
        polls.set(row.id, { finish });
        res.once('close', closed);
      });
      if (!res.destroyed) respond(req, res, 200, { job });
    }

    // Owner routes. The relay asserts the owner on these (it strips anything a client sends), so the asserted owner is an
    // input here and the approval's owner has to agree with it: a valid approval for another owner is not this owner's.
    async function owner(req, res, path, asserted) {
      if (asserted === undefined || !owners.has(asserted)) throw fail(403);
      if (req.method === 'GET' && path === '/api/runtimes') return respond(req, res, 200, { runtimes: list() });
      if (req.method === 'POST' && path === '/api/runtimes/enroll') {
        if (!exact(await readJson(req, 1024))) throw fail(400);
        if (list().length >= MAX_RUNTIMES) throw fail(409);
        const code = randomBytes(32).toString('base64url');
        const expires = clock() + ENROL_TTL_MS;
        // Process-local on purpose: a pairing in progress does not survive a restart.
        enrollment = { hash: sha(code), expires };
        return respond(req, res, 200, { code, expires });
      }
      const revoke = REVOKE_ROUTE.exec(path);
      if (req.method === 'POST' && revoke) {
        if (!exact(await readJson(req, 1024))) throw fail(400);
        approved(req, { action: REVOKE_ACTION, digest: revokeDigest({ agent, id: revoke[1] }), owner: asserted });
        if (!statements.remove.run(agent, revoke[1]).changes) throw fail(404);
        closeDevice(revoke[1]);
        return respond(req, res, 200, { ok: true });
      }
      throw fail(404);
    }

    // One invocation, from either caller, and every check is here so neither caller can skip one the other makes: the
    // fields, the scope, this worker's own row, the token against that row's input, and local liveness.
    //
    // Two callers reach it. `executeRequest` is the worker-authenticated route (`POST /v1/runtime/execute`), which carries
    // the token on the request. `execute` is the in-pod `runtime_exec` tool: it holds no token of its own and presents the
    // one this worker stored when the relay admitted the turn, so the token is the admission's, not the tool's - a tool
    // that kept a token past its turn still cannot use it, because the row has moved on.
    async function perform({ turn, target, command, cwd, timeoutMs = 30_000, token, res: request }) {
      if (typeof turn !== 'string' || !/^[0-9a-f]{64}$/.test(turn) ||
          typeof target !== 'string' || !RUNTIME_NAME.test(target) || typeof command !== 'string' || !command.trim() ||
          command.length > 8000 || command.includes('\0') ||
          (cwd !== undefined && (typeof cwd !== 'string' || !cwd || cwd.length > 4096 || cwd.includes('\0'))) ||
          !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > MAX_TIMEOUT_MS) throw fail(400);

      // The turn this command is admitted for, resolved through this worker's own store. A key it does not hold, or one
      // filed under another agent, is refused before the token is even looked at.
      const scope = store.scopeOf({ turnId: turn });
      if (!scope || scope.agent !== agent || !owners.has(scope.owner)) throw fail(403);
      const row = store.row({ owner: scope.owner, agent, id: scope.id });
      if (!row) throw fail(403);
      // The stored token is read through the same scope as the row, so the only token this can present is the one minted
      // for this very turn. It is never logged, never returned, and never part of a turn read.
      const presented = token === undefined ? store.admission({ owner: scope.owner, agent, id: scope.id }) : token;
      let claims;
      try {
        // Verified against the input this worker actually admitted, not against anything the request claims: a token for
        // a different turn, a different agent or different text cannot be replayed onto this command. A token that expired
        // while the turn ran is refused here too - the turn continues, but a new privileged operation needs a new token.
        claims = admission.verify({ token: presented, turn, agent, input: row.input });
      } catch {
        throw fail(403);
      }
      if (claims.owner !== row.owner || !owners.has(claims.owner)) throw fail(403);
      // Local liveness (§1, §4): the turn must still be running here. A finished, failed or unknown turn is refused
      // because this row says so - there is no relay lease in this design to ask, and none is wanted.
      if (row.state !== 'submit' && row.state !== 'wait') throw fail(403);

      // A receipt is written before dispatch and never removed by one, so the same invocation is refused as a replay
      // whatever the device is doing now - which is the case that matters, because the first attempt's outcome may be
      // unknown.
      const digest = actionDigest(['manolo.runtime.execute', turn, target, command, cwd ?? null, timeoutMs]);
      if (statements.receiptFind.get(digest)) return { status: 'replayed' };

      const entry = list().find(candidate => candidate.name === target);
      const poll = entry && polls.get(entry.id);
      // Offline or busy is not a refusal and not a dispatch: no receipt is written, because nothing reached the device and
      // a retry of the same command is safe.
      if (!poll || signal?.aborted) return { status: 'unavailable' };

      // Persisted before dispatch, so two concurrent copies of one invocation cannot both reach the device: the loser of
      // the insert is refused.
      if (!takeReceipt({ turn, target, digest })) return { status: 'replayed' };

      const id = randomUUID();
      return new Promise(resolve => {
        const finish = value => {
          clearTimeout(timer);
          request?.off('close', lost);
          calls.delete(entry.id);
          resolve(value);
        };
        // On loss the companion may have started. Never return this call to any poller, and keep the device busy until its
        // result or this deadline even if the caller's connection broke - that is the whole of "never replay a handoff".
        // An in-pod call has no connection to lose: its only loss is this deadline.
        const lost = () => resolve({ status: 'unknown' });
        const timer = setTimeout(() => finish({ status: 'unknown' }), timeoutMs + POLL_RESPONSE_SLACK_MS);
        request?.once('close', lost);
        calls.set(entry.id, { id, finish });
        poll.finish({ id, command, ...(cwd !== undefined && { cwd }), timeoutMs });
      });
    }

    // The worker-authenticated route. It answers with this module's wire contract, unchanged: `unavailable` and a completed
    // result are 200, a replay is 409, and every refusal is the same 403.
    async function executeRequest(req, res) {
      // Gated before the body is even read, so a disabled worker dispatches nothing and says why (design §13.16).
      if (!execEnabled) return respond(req, res, 503, { error: 'runtime_exec_disabled' });
      const body = await readJson(req, 64 * 1024);
      if (!isObject(body) || !onlyFields(body, EXECUTE_FIELDS)) throw fail(400);
      const result = await perform({ ...body, token: req.headers[ADMISSION_HEADER], res });
      if (res.destroyed) return;
      if (result.status === 'replayed') return respond(req, res, 409, { error: 'runtime_invocation_replayed' });
      return respond(req, res, 200, result);
    }

    runtimeSurface = {
      companion,
      owner,
      executeRequest,
      // The in-pod tool: the same invocation and the same checks, presented with the token this worker stored at admission.
      // The gate is checked here too, so neither caller can reach a dispatch the other refuses - and it is a distinct
      // answer, not a refusal shaped like an unknown outcome, because a disabled control must say that it is disabled.
      execute: execEnabled ? perform : async () => ({ status: 'disabled' }),
      // What turn admission offers the model. The list is this worker's own pairing state, so a turn can only be told
      // about a device this process actually holds.
      targets: () => list().filter(device => device.online).map(({ name }) => name),
    };
  }

  // The two entry points a request needs, because there are two authentication regimes: a device presents a JWT and a
  // companion a runtime key, so neither can hold the worker's own token; an execution and the owner routes are
  // worker-internal and the caller has already proven the worker token before it asks. Responses are written here, with
  // this module's own wire contract, so the worker's generic error handling never reshapes a device answer.
  const answer = fn => async (req, res, ...args) => {
    try {
      return await fn(req, res, ...args);
    } catch (error) {
      if (res.destroyed || res.headersSent) return true;
      const status = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode <= 599
        ? error.statusCode : 500;
      if (status === 500) console.error('Manolo worker device request failed.');
      respond(req, res, status, { error: status >= 500 ? 'service_unavailable' : 'request rejected' },
        !req.readableEnded ? { connection: 'close' } : undefined);
      return true;
    }
  };

  return {
    // Whether the runtime routes are offered at all: a worker that is not the configured runtime agent serves none.
    runtime: Boolean(runtimeSurface),
    // The in-pod execution entry point, so the `runtime_exec` tool calls this module directly instead of a request to its
    // own listener: no HTTP hop, no second credential, and the same `perform` the worker-authenticated route runs.
    execute: runtimeSurface ? runtimeSurface.execute : undefined,
    // The online paired runtimes, for the turn admission that offers the tool and lists them in its instructions.
    targets: runtimeSurface ? runtimeSurface.targets : () => [],
    // A caller with no worker token: the Device API and the companion's long poll. Anything else is not answered here.
    anonymous: answer(async (req, res, path) => {
      if (deviceHandler && req.url.startsWith('/v1/agents/')) {
        await deviceHandler(req, res);
        return true;
      }
      if (runtimeSurface && RUNTIME_ROUTE.test(path)) {
        await runtimeSurface.companion(req, res, path);
        return true;
      }
      return false;
    }),
    // A caller that has already proven the worker token: execution and the owner's runtime routes.
    internal: answer(async (req, res, path, owner) => {
      if (!runtimeSurface) return false;
      if (path === '/v1/runtime/execute') {
        await runtimeSurface.executeRequest(req, res);
        return true;
      }
      if (path === '/api/runtimes' || path === '/api/runtimes/enroll' || REVOKE_ROUTE.test(path)) {
        await runtimeSurface.owner(req, res, path, owner);
        return true;
      }
      return false;
    }),
  };
}

// A JSON body for the runtime routes, bounded before it is parsed. Kept local because the runtime contract is the relay's
// (design §4), not the worker's turn body.
async function readJson(req, maxBytes) {
  const type = req.headersDistinct['content-type'];
  if (type?.length !== 1 || type[0].split(';')[0].trim().toLowerCase() !== 'application/json') throw fail(415);
  if (Number(req.headers['content-length']) > maxBytes) throw fail(413);
  let size = 0;
  const chunks = [];
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > maxBytes) throw fail(413);
      chunks.push(chunk);
    }
    return JSON.parse(utf8.decode(Buffer.concat(chunks)));
  } catch (error) {
    if (error?.statusCode) throw error;
    throw fail(400);
  }
}
