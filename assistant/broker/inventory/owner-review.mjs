// Offline model only. These inert facts describe one protected invocation,
// not evidence accepted from an agent or a format for a real authenticator.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal, types } from 'node:util';
import { initializeRecovery, openRecovery } from './recovery-witness.mjs';
import { boundHome } from './synthetic.mjs';
import { required } from '../workload/synthetic.mjs';

export const readiness = Object.freeze({ ready: false, provision: false, reason: 'protected host attestation absent' });
export const invocation = Object.freeze({
  home: 'first', generation: 1, owner: 'owner', signIn: 'today-1', project: 'private', grid: 'grid-1',
  agent: 'lead', session: 'session-1', main: '1', conversation: '1', task: 'task-7', run: 'run-1',
  invocation: 'invocation-1', permissionRevision: 1, operation: 'check-status',
});
const target = Object.freeze({
  action: 'GET', destination: 'https://status.invalid/v1/health', peer: 'synthetic-peer-1',
  parameters: 'no query, body or redirects; 204 only', audience: 'first/owner only',
  approvalOrigin: 'https://owner.invalid', protocol: 'offline-ask-v1',
});
function check(ok) { if (!ok) throw Error('unavailable'); }

// A protected dispatcher independently supplies the action facts. Neither an
// owner proof nor the worker's invocation provides the dispatch identity.
export const dispatchFacts = Object.freeze({ ...target, invocation: invocation.invocation,
  actionRevision: 1, permissionRevision: invocation.permissionRevision, live: true });
const scopeOf = ref => JSON.stringify([invocation, dispatchFacts, ref]);
export const initializeTrial = ({ file, witness, ref }) => initializeRecovery(file, witness, scopeOf(ref));

// A single trusted local control record models separate host, dispatcher,
// owner and decision sources. Read only data properties: no getter, proxy or user code
// may run between the last inventory callback and the conditional transition.
function data(object, key) {
  check(object && typeof object === 'object' && !types.isProxy(object));
  const field = Object.getOwnPropertyDescriptor(object, key);
  check(field && Object.hasOwn(field, 'value'));
  return field.value;
}
function matches(actual, expected) {
  if (typeof expected !== 'object' || expected === null) return actual === expected;
  check(actual && typeof actual === 'object' && !types.isProxy(actual) &&
    Object.getPrototypeOf(actual) === Object.prototype);
  const keys = Object.keys(expected);
  return Reflect.ownKeys(actual).length === keys.length && keys.every(k => matches(data(actual, k), expected[k]));
}

export function independentTrial({ file, recovery, inventory, ref, control, pause = async () => {} }) {
  check(boundHome(inventory) === invocation.home);
  const { state, step, confirm, close } = openRecovery(recovery, file, scopeOf(ref));
  function retire() {
    try {
      const at = state();
      if (at === 'review') step(at, 'retired');
      if (at === 'spent' || at === 'dispatch') step(at, 'unknown');
      return state();
    } catch { return 'unknown'; } // stale or inconsistent stores stay quarantined
  }
  let pending, start, shown = false, effects = 0;
  function caller() {
    check(matches(data(control, 'host'), { scope: invocation, live: required, todayIntent: true }));
    check(matches(data(control, 'action'), dispatchFacts));
  }
  function owner() {
    check(matches(data(control, 'owner'), { home: invocation.home, person: invocation.owner, origin: target.approvalOrigin,
      independentSession: 'owner-1', generation: invocation.generation, live: true }));
  }
  function exact(item) {
    return { ...invocation, ...target, actionRevision: dispatchFacts.actionRevision, ref, name: item.name, version: item.version,
      policy: item.policy, source: item.source, revision: item.revision };
  }
  function begin(...args) {
    check(!args.length && state() === 'ready');
    caller();
    return inventory.ownerFence(ref, undefined, invocation.generation, (item, fence) => {
      caller();
      if (item.policy === 'Deny') {
        fence();
        caller();
        step('ready', 'denied');
        return { status: 'denied', reason: 'Policy denies use. See Settings → Secrets.' };
      }
      check(item.policy === 'Ask' || item.policy === 'Allow');
      const issued = data(control, 'time');
      check(Number.isSafeInteger(issued) && issued >= 0 && Number.isSafeInteger(issued + 30000));
      start = performance.now();
      const snapshot = Object.freeze({ ...exact(item), issued, expires: issued + 30000, request: randomUUID() });
      const final = fence();
      verify(snapshot, final);
      step('ready', 'review');
      pending = snapshot;
      return { status: item.policy === 'Ask' ? 'owner-review' : 'eligible' };
    });
  }
  function verify(snapshot, item) {
    caller();
    const { request, issued, expires } = snapshot;
    check(equal(snapshot, { ...exact(item), request, issued, expires }));
    const at = data(control, 'time');
    check(Number.isSafeInteger(at) && at >= issued && at < expires && performance.now() - start < 30000);
  }
  function review(...args) {
    check(!args.length && pending?.policy === 'Ask' && state() === 'review');
    owner();
    try {
      return inventory.ownerFence(ref, pending.revision, invocation.generation, (_item, fence) => {
        const final = fence();
        verify(pending, final);
        owner();
        check(state() === 'review');
        shown = true;
        return pending;
      });
    } catch {
      pending = undefined;
      retire();
      throw Error('unavailable');
    }
  }
  async function finish(...args) {
    check(!args.length && pending && state() === 'review');
    const snapshot = pending;
    pending = undefined;
    function advance(from, to) {
      return inventory.ownerFence(ref, snapshot.revision, invocation.generation, (_item, fence) => {
        // The rescan can change any observation. Finish it FIRST. Only
        // synchronous data comparisons and local SQLite follow this point.
        const final = fence();
        let denied = false;
        if (snapshot.policy === 'Ask') {
          check(shown);
          owner();
          const proof = data(control, 'proof');
          const choice = data(proof, 'choice');
          check((choice === 'approve' || (choice === 'deny' && from === 'review')) &&
            matches(proof, { choice, review: snapshot, independentSession: 'owner-1', verified: true, present: true }));
          denied = choice === 'deny';
        }
        verify(snapshot, final);
        if (denied) { step('review', 'denied'); return false; }
        step(from, to);
        if (to === 'dispatch') {
          // The writes can consume the remaining TTL or a new writer can
          // take over. Hold the witness lock while counting the only effect.
          confirm('dispatch', () => {
            verify(snapshot, final);
            effects++;
          });
        }
        return true;
      });
    }
    try {
      if (!advance('review', 'spent')) return { status: 'denied' };
      await pause('spent');
      advance('spent', 'dispatch');
      await pause('dispatch');
      advance('dispatch', 'done');
      return { status: 'simulated' };
    } catch {
      return { status: retire() === 'unknown' ? 'unknown' : 'refused' };
    }
  }
  return { worker: Object.freeze({ begin }), owner: Object.freeze({ review }),
    finish, state, effects: () => effects, close };
}
