// Test controls only; no network, credential, service or runtime imports.
import { openLedger } from './ledger.mjs';

export const receipt = Object.freeze({ status: 'received' });
export const unavailable = Object.freeze({ status: 'unavailable' });
const entity = 'binary_sensor.example';
const target = Object.freeze({ authority: 'state.invalid', peer: 'synthetic-state-peer', method: 'GET', path: `/api/states/${entity}` });
const item = Object.freeze({ authority: 'item.invalid', peer: 'synthetic-item-peer', account: 'example-account', version: 1 });

export function controls() {
  const proposers = new Map(), owners = new Map(), grants = new Map(), proofs = new Map();
  let now = 100;
  return {
    requester(key, scopes) { proposers.set(key, [...scopes]); },
    owner(key, id) { owners.set(key, Object.freeze({ id })); },
    removeOwner(key) { owners.delete(key); },
    policy(scope, generation, over = {}) {
      grants.set(scope, Object.freeze({ scope, generation, revision: 1, enabled: true,
        home: `home-${scope}`, owner: `owner-${scope}`, target, item, inventory: 1, output: 'on/off', ...over }));
    },
    proposer(key) {
      const scopes = proposers.get(key);
      return scopes?.length === 1 ? grants.get(scopes[0]) : undefined;
    },
    resolveOwner: (key) => owners.get(key),
    grant: (scope) => grants.get(scope),
    clock: () => now,
    advance(seconds) { now += seconds; },
    // Independent test surface supplies a proof of explicit confirmation of the displayed bytes.
    assert(key, review, challenge, decision = 'confirm') {
      if (!owners.has(key)) throw Error('not an owner');
      const proof = Symbol();
      proofs.set(proof, { key, credential: owners.get(key), review, challenge, decision });
      return proof;
    },
    take(proof) {
      const claim = proofs.get(proof);
      proofs.delete(proof);
      return claim;
    },
  };
}

function state(response) {
  const body = response?.body;
  if (response?.status !== 200 || response.type !== 'application/json' || typeof body !== 'string' || Buffer.byteLength(body) > 1024) return;
  let value;
  try { value = JSON.parse(body); } catch { return; }
  // JSON.parse validates syntax first. Then spot duplicate decoded keys at every object depth.
  const tokens = body.match(/"(?:[^"\\]|\\.)*"|[{}\[\]:]/gs) ?? [];
  const frames = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '{') frames.push(new Set());
    else if (token === '[') frames.push(null);
    else if (token === '}' || token === ']') frames.pop();
    else if (token.startsWith('"') && tokens[i + 1] === ':') {
      const key = JSON.parse(token), keys = frames.at(-1);
      if (keys.has(key)) return;
      keys.add(key);
    }
  }
  if (value?.entity_id === entity && ['on', 'off'].includes(value.state)) return value.state;
}

export function openBroker(path, witness, authority, mock) {
  const ledger = openLedger(path, witness);
  const challenges = new Map(), admitted = new Map();
  const current = (grant) => grant?.enabled && authority.grant(grant.scope) === grant &&
    grant.target === target && grant.item === item && grant.output === 'on/off';
  function owned(key, scope) {
    const grant = authority.grant(scope);
    return current(grant) && authority.resolveOwner(key)?.id === grant.owner ? grant : undefined;
  }
  function live(key, credential, grant, row, stage) {
    if (!ledger.ready() || admitted.get(grant.scope) !== grant || authority.resolveOwner(key) !== credential || owned(key, grant.scope) !== grant || authority.clock() >= row.expires) return false;
    const now = ledger.find(grant.scope, grant.generation);
    return now?.trace === row.trace && now.stage === stage && !now.revoked;
  }
  return {
    stop() { challenges.clear(); admitted.clear(); ledger.close(); },
    propose(key, operation, body) {
      try {
        const grant = authority.proposer(key);
        if (operation === 'ha-state-v1' && typeof body === 'string' && body.length <= 64 &&
            /^[\t\n\r ]*\{[\t\n\r ]*\}[\t\n\r ]*$/u.test(body) && current(grant) && ledger.ready()) {
          if (ledger.propose(grant.scope, grant.generation, authority.clock() + 30)) {
            admitted.set(grant.scope, grant);
          }
        }
      } catch { /* No proposer diagnostics or state-dependent response. */ }
      return receipt;
    },
    review(key, scope) {
      try {
        const grant = owned(key, scope);
        if (!grant || !ledger.ready()) return unavailable;
        const row = ledger.find(scope, grant.generation);
        const credential = authority.resolveOwner(key);
        if (!row || !live(key, credential, grant, row, 'pending')) return unavailable;
        const review = JSON.stringify({ protocol: 'ha-state-v1', audience: grant.owner, requester: grant.scope,
          home: grant.home, untrustedProposal: true, operation: 'read-state', target: grant.target,
          item: grant.item, inventory: grant.inventory, secretAccess: true, output: grant.output,
          revision: grant.revision, generation: grant.generation, trace: row.trace, expires: row.expires });
        const challenge = Symbol();
        challenges.set(row.trace, { key, credential, grant, review, challenge });
        return Object.freeze({ review, challenge });
      } catch { return unavailable; }
    },
    revoke(key, scope) {
      try {
        if (!ledger.ready()) return;
        const grant = owned(key, scope);
        const row = grant && ledger.find(scope, grant.generation);
        if (row) { challenges.delete(row.trace); ledger.revoke(row.trace); }
      } catch { /* Fail closed. */ }
    },
    async confirm(key, scope, proof) {
      try {
        const grant = owned(key, scope), claim = authority.take(proof);
        const row = grant && ledger.find(scope, grant.generation);
        const bound = row && challenges.get(row.trace);
        const valid = bound && claim && bound.grant === grant && key === bound.key && key === claim.key &&
          bound.credential === claim.credential &&
          bound.challenge === claim.challenge && bound.review === claim.review &&
          (claim.decision === 'confirm' || claim.decision === 'deny') &&
          live(key, bound.credential, grant, row, 'pending');
        if (!valid) return unavailable;
        challenges.delete(row.trace);
        if (claim.decision === 'deny') {
          // An exact authenticated owner denial is terminal and durable; a
          // forged or mismatched denial returns above without revoking.
          ledger.revoke(row.trace);
          return unavailable;
        }
        ledger.transition(row.trace, 'pending', 'consumed', 'owner');
        let stage = 'consumed';
        const check = () => live(key, bound.credential, grant, row, stage);
        function withhold() { ledger.transition(row.trace, stage, 'withheld'); return unavailable; }
        await mock.pause('before-secret');
        if (!check()) return withhold();
        mock.openSecret();
        await mock.pause('before-item');
        if (!check()) return withhold();
        const observedItem = await mock.readItem(grant.item);
        if (!check() || observedItem !== grant.item) return withhold();
        await mock.pause('before-dispatch');
        if (!check()) return withhold();
        ledger.transition(row.trace, stage, 'dispatched');
        stage = 'dispatched';
        if (!check()) return withhold();
        const response = await mock.readState(grant.target);
        if (!check()) return withhold();
        const bit = state(response);
        await mock.pause('before-release');
        if (!check() || bit === undefined) return withhold();
        ledger.transition(row.trace, stage, 'settled');
        // Synchronous projection to this confirmation only, after the settlement checkpoint.
        if (!live(key, bound.credential, grant, row, 'settled')) return unavailable;
        return Object.freeze({ state: bit });
      } catch {
        // A fault after consumption must not leave a running writer capable of new work.
        ledger.close();
        return unavailable;
      }
    },
  };
}
