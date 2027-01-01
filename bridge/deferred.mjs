// Receiver-side result fence. No ingress, discovery, retry, or destination API.
import { createHmac, createHash, createPublicKey, KeyObject, randomUUID, sign, verify } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initiativePeer, outcomes, validate } from './initiative.mjs';

const failure = () => Error('Deferred settlement refused');
function requireProof(ok) { if (!ok) throw failure(); }
const digest = value => createHash('sha256').update(value).digest('hex');
const fields = ['home', 'binding', 'generation', 'audience', 'thread', 'event', 'initiative'];

// Expiry rejects the attempt; it cannot retract an in-flight exchange.
async function bounded(ms, run) {
  let timer;
  try {
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(failure()), ms); });
    return await Promise.race([run(), deadline]);
  } finally { clearTimeout(timer); }
}

// A trusted joint authority must serialize BOTH revocation sources with
// dispatch start. It invokes start once, synchronously inside its fence and
// releases before awaiting I/O. The scope nonce identifies the exact proof:
// protect the entire native predicate, including both endpoints' eligibility,
// not just grant existence. Signatures alone are not this authority. start()
// can be irreversible; a subsequent error or invalid return is uncertain.
function dispatch(fence, scope, run) {
  let open = true, started;
  try {
    const result = fence(Object.freeze(scope), () => {
      requireProof(open);
      open = false;
      started = run();
      started.catch(() => {}); // fence cleanup can fail after dispatch begins
    });
    if (result instanceof Promise) result.catch(() => {}); // never await deferred authority
    requireProof(result === undefined && started instanceof Promise);
    return started;
  } finally { open = false; }
}

// Both independent signers must reconstruct the challenge and verify current
// authority from their own records. A reference is a locator, never a grant.
// Only a keyed commitment crosses the proof boundary, never the configured
// account/chat or the controller's private assignment proof.
export function routeTag(key, { home, account, recipient, routeGeneration, revision }) {
  const values = [home, account, recipient, routeGeneration, revision];
  requireProof(Buffer.isBuffer(key) && key.length === 32 &&
    values.every(v => typeof v === 'string' && v.trim()));
  return createHmac('sha256', key).update(JSON.stringify(['personal-route/v1', ...values])).digest('hex');
}

export function proofBytes({ role, revision, refs, code, nonce, issued, route }) {
  return Buffer.from(JSON.stringify(['personal-result/v1', role, revision,
    ...fields.map(k => refs[k]), 'result', code, nonce, issued, ...(route === undefined ? [] : [route])]));
}

export function openDeferred(home, revision, {
  path, homeKey, controllerKey, proveHome, proveController, permitted, resultKey, exchange, dispatchFence, controllerRoute,
}) {
  requireProof(typeof path === 'string' && isAbsolute(path) &&
    [proveHome, proveController, permitted, exchange, dispatchFence].every(fn => typeof fn === 'function') &&
    [homeKey, controllerKey].every(k => k instanceof KeyObject && k.type === 'public' && k.asymmetricKeyType === 'ed25519') &&
    !homeKey.equals(controllerKey));
  const peer = initiativePeer({ home, key: resultKey });
  const db = new DatabaseSync(path);
  let claim, settle;
  try {
    // Uncertain from the first commit: a dead writer never frees the event.
    db.exec(`PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS personal_results (
        event TEXT PRIMARY KEY, status TEXT NOT NULL CHECK(status IN ('uncertain','sent'))
      ) WITHOUT ROWID`);
    claim = db.prepare("INSERT INTO personal_results VALUES(?, 'uncertain') ON CONFLICT DO NOTHING");
    settle = db.prepare("UPDATE personal_results SET status='sent' WHERE event=? AND status='uncertain'");
  } catch {
    db.close();
    throw failure();
  }
  function local() { requireProof(db.isOpen && permitted(home, 'adult', revision) === true); }
  async function authorize(refs, code) {
    local();
    const issued = Date.now(), nonce = randomUUID();
    const binding = controllerRoute === undefined ? {} : { route:controllerRoute() };
    if (controllerRoute !== undefined) requireProof(typeof binding.route === 'string' && /^[a-f0-9]{64}$/.test(binding.route));
    for (const [role, key, prove] of [['home', homeKey, proveHome], ['controller', controllerKey, proveController]]) {
      const challenge = Object.freeze({ role, revision, refs, code, nonce, issued, ...binding });
      const signature = await bounded(5000, () => prove(challenge));
      requireProof(Buffer.isBuffer(signature) && signature.length === 64 &&
        verify(null, proofBytes(challenge), key, signature));
    }
    local();
    const elapsed = Date.now() - issued;
    requireProof(elapsed >= 0 && elapsed <= 5000);
    return { nonce, issued, ...binding };
  }
  return Object.freeze({
    async settle(input, code) {
      try {
        const refs = Object.freeze({ ...input });
        const delivery = Object.freeze({ refs, phase: 'result', code });
        validate(delivery, home);
        requireProof(/^[a-f0-9]{64}$/.test(refs.event));
        const event = digest(refs.event);
        await authorize(refs, code);
        local();
        requireProof(claim.run(event).changes === 1);
        const proof = await authorize(refs, code);
        local();
        requireProof(await bounded(30000, () => dispatch(dispatchFence,
          { ...delivery, ...proof, revision, boundary:'exchange' }, () => {
            local();
            const age = Date.now() - proof.issued;
            requireProof(age >= 0 && age <= 5000);
            return peer.send(delivery, exchange);
          })) === 'sent');
        local();
        requireProof(settle.run(event).changes === 1);
        return 'sent';
      } catch { throw failure(); }
    },
    close() { if (db.isOpen) db.close(); },
  });
}

const diagnostic = 'Please check my VPN.';
const acknowledgment = 'I received your VPN request. I’ll report the read-only findings here.';
export function acknowledgmentBytes({ revision, conversation, sender, nonce, issued, route }, refs) {
  return Buffer.from(JSON.stringify(['personal-ack/v1', revision, conversation, sender,
    ...fields.map(k => refs[k]), 'vpn.read', nonce, issued, route]));
}

// Programmatic controller port. Never route challenge or delivery requests
// through the operator listener. Only the installed roster selects the chat.
export function controllerReturns({ home, chat, account, revision, cutoff, ledger, current, send, block,
  adapters: { homeKey, controllerKey, resultKey, admit, proveHome, dispatchFence } }) {
  requireProof(ledger.returns && homeKey instanceof KeyObject && homeKey.type === 'public' &&
    controllerKey instanceof KeyObject && controllerKey.type === 'private' &&
    homeKey.asymmetricKeyType === 'ed25519' && controllerKey.asymmetricKeyType === 'ed25519' &&
    !homeKey.equals(createPublicKey(controllerKey)) &&
    [admit, proveHome, dispatchFence].every(fn => typeof fn === 'function'));
  const peer = initiativePeer({ home, key: resultKey });
  const controllerRoute = () => routeTag(resultKey, {
    home, account, recipient:chat, routeGeneration:current(), revision,
  });
  const scope = (refs, grant) => [account, chat, revision, cutoff, grant, ...fields.map(k => refs[k])];
  function live(refs, claimed = false) {
    const grant = current();
    requireProof(typeof grant === 'string' && grant.length > 0);
    const pin = scope(refs, grant);
    requireProof((claimed ? ledger.returns.matches : ledger.returns.available)(refs.event, chat, pin));
    return pin;
  }
  return {
    diagnostic, controllerRoute,
    async prepare(event, { conversation, sender }, grant) {
      const issued = Date.now();
      requireProof(current() === grant);
      const route = controllerRoute();
      const challenge = Object.freeze({ home, revision, route, event, conversation, sender, issued, nonce: randomUUID() });
      const response = await bounded(24000, () => admit(challenge));
      const refs = Object.freeze({ ...response.refs });
      validate({ refs, phase:'ack' }, home);
      requireProof(refs.event === event && verify(null, acknowledgmentBytes(challenge, refs), homeKey, response.signature) &&
        Date.now() >= issued && Date.now() - issued <= 24000 && current() === grant);
      return { text: acknowledgment, submit(run) {
        return dispatch(dispatchFence, { refs, revision, route, issued, nonce:challenge.nonce, phase:'ack', boundary:'provider' }, () => {
          requireProof(current() === grant && controllerRoute() === route && Date.now() >= issued && Date.now() - issued <= 24000);
          return run();
        });
      }, commit(outgoing) {
        requireProof(current() === grant);
        ledger.returns.acknowledge(event, chat, scope(refs, grant), refs.initiative, outgoing);
      } };
    },
    proveController({ role, revision: rev, refs: input, code, issued, nonce, route }) {
      const refs = Object.freeze({ ...input });
      validate({ refs, phase:'result', code }, home);
      requireProof(route === controllerRoute() && role === 'controller' && rev === revision && Number.isSafeInteger(issued) &&
        issued <= Date.now() && Date.now() - issued <= 5000 && typeof nonce === 'string' && /^[a-f0-9-]{36}$/.test(nonce));
      live(refs);
      return sign(null, proofBytes({ role, revision, refs, code, issued, nonce, route }), controllerKey);
    },
    async release(envelope) {
      try {
        return await peer.receive(envelope, async ({ refs, phase, code }) => {
          requireProof(phase === 'result');
          live(refs);
          const issued = Date.now();
          const route = controllerRoute();
          const challenge = Object.freeze({ role:'home', route, revision, refs:Object.freeze(refs), code, issued, nonce:randomUUID() });
          const signature = await bounded(5000, () => proveHome(challenge));
          requireProof(verify(null, proofBytes(challenge), homeKey, signature));
          const ticket = ledger.returns.claim(refs.event, chat, live(refs));
          requireProof(ticket);
          try {
            const receipt = await bounded(30000, () => dispatch(dispatchFence,
              { refs, phase, code, revision, route, issued, nonce:challenge.nonce, boundary:'provider' }, () => {
                live(refs, true);
                requireProof(controllerRoute() === route && Date.now() >= issued && Date.now() - issued <= 5000);
                return send(outcomes[code]);
              }));
            live(refs, true);
            requireProof(receipt?.fromMe === true && receipt.remoteJid === chat &&
              typeof receipt.id === 'string' && receipt.id.trim() && ledger.mark(ticket, 'sent', receipt.id));
            return 'sent';
          } catch {
            block();
            ledger.mark(ticket, 'uncertain');
            throw failure();
          }
        });
      } catch { throw failure(); }
    },
  };
}
