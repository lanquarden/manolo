import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual as same } from 'node:util';
import { initiativeHome, opaque } from './index.mjs';

const generation = 'grant-1';
const origin = (overrides = {}) => ({
  home: 'h1',
  binding: 'b1',
  generation: 'g1',
  audience: 'a1',
  thread: 't1',
  event: 'e1',
  ...overrides,
});
const nativeRef = (overrides = {}) => ({
  session: 'session-1',
  conversation: 'conversation-1',
  requestId: 'request-1',
  entry: 10,
  answer: 12,
  ...overrides,
});
const slugFor = refs => createHash('sha256').update(JSON.stringify({
  home: refs.home,
  binding: refs.binding,
  generation: refs.generation,
  audience: refs.audience,
  thread: refs.thread,
  event: refs.event,
  initiative: refs.initiative,
})).digest('hex');
const taskRef = (refs, overrides = {}) => ({
  grid: 'thing-b',
  request: `manolo:grid:${generation}:${slugFor(refs)}`,
  session: 'session-b',
  conversation: 'conversation-b',
  generation,
  ...overrides,
});
const evidenceRef = (refs, overrides = {}) => ({
  session: 'session-b',
  conversation: 'conversation-b',
  requestId: `manolo:grid:${generation}:${slugFor(refs)}`,
  entry: 20,
  answer: 22,
  ...overrides,
});

function fixture(t, { db = 'path', limits, home = 'h1' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'initiative-home-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'home.sqlite');
  const state = {
    grant: true,
    owner: true,
    native: true,
    task: true,
    outcome: true,
    settlement: true,
    expectedNative: nativeRef(),
    calls: [],
    witnessCalls: 0,
    lastSettlementArgc: 0,
    onVerifyNative: null,
    onVerifyTask: null,
    onVerifyOutcome: null,
    onAuthorize: null,
    onAuthorizeOwner: null,
    authorizeHandler: null,
    verifySettlementHandler: null,
  };
  function callbacks() {
    return {
      authorize: async (refs, context) => {
        state.calls.push(['authorize', refs, context]);
        assert.equal(Object.isFrozen(refs), true);
        assert.equal(refs.home, home);
        if (state.authorizeHandler) return (await state.authorizeHandler(refs, context)) === true;
        if (state.onAuthorize) {
          const value = await state.onAuthorize(refs, context);
          if (value === false) return false;
          if (value === true) return true;
        }
        return state.grant;
      },
      authorizeOwner: async (viewer, initiative, scopeHome) => {
        state.calls.push(['authorizeOwner', viewer, initiative, scopeHome]);
        assert.equal(Object.isFrozen(initiative) || typeof initiative === 'string', true);
        assert.equal(scopeHome, home);
        if (state.onAuthorizeOwner) {
          const value = await state.onAuthorizeOwner(viewer, initiative, scopeHome);
          if (value === false) return false;
          if (value === true) return true;
        }
        return state.owner && viewer === 'owner' && opaque(initiative);
      },
      verifyNative: async (refs, value) => {
        state.calls.push(['verifyNative', refs, value]);
        assert.equal(Object.isFrozen(refs), true);
        assert.equal(Object.isFrozen(value), true);
        if (state.onVerifyNative) {
          const valueOverride = await state.onVerifyNative(refs, value);
          if (valueOverride === false) return false;
        }
        return state.native &&
          value.session === state.expectedNative.session &&
          value.conversation === state.expectedNative.conversation &&
          value.requestId === state.expectedNative.requestId &&
          value.entry === state.expectedNative.entry &&
          value.answer === state.expectedNative.answer;
      },
      verifyTask: async (refs, value) => {
        state.calls.push(['verifyTask', refs, value]);
        assert.equal(Object.isFrozen(refs), true);
        assert.equal(Object.isFrozen(value), true);
        if (state.onVerifyTask) {
          const valueOverride = await state.onVerifyTask(refs, value);
          if (valueOverride === false) return false;
        }
        return state.task;
      },
      verifyOutcome: async (refs, task, code, evidence) => {
        state.calls.push(['verifyOutcome', refs, task, code, evidence]);
        assert.equal(Object.isFrozen(refs), true);
        assert.equal(Object.isFrozen(task), true);
        assert.equal(Object.isFrozen(evidence), true);
        if (state.onVerifyOutcome) {
          const valueOverride = await state.onVerifyOutcome(refs, task, code, evidence);
          if (valueOverride === false) return false;
        }
        return state.outcome && ['vpn.ok', 'vpn.down', 'vpn.unknown'].includes(code);
      },
      verifySettlement: function verifySettlement(refs, phase, disposition, code) {
        state.lastSettlementArgc = arguments.length;
        state.calls.push(['verifySettlement', refs, phase, disposition, code, arguments.length]);
        state.witnessCalls++;
        assert.equal(Object.isFrozen(refs), true);
        if (state.verifySettlementHandler)
          return state.verifySettlementHandler(refs, phase, disposition, code);
        return state.settlement === true;
      },
    };
  }
  function open() {
    return initiativeHome({
      home,
      db: db === 'path' ? path : new DatabaseSync(path),
      ...callbacks(),
      ...(limits ? { limits } : {}),
    });
  }
  return { state, path, open, callbacks, dir, home };
}

test('happy path strict fresh true, duplicates false, and restart preserves state', async t => {
  const f = fixture(t);
  let h = f.open();
  const first = await h.claimOrigin(origin());
  assert.equal(opaque(first.initiative), true);
  assert.deepEqual(await h.claimOrigin(origin()), first);
  const refs = { ...origin(), initiative: first.initiative };
  assert.deepEqual(await h.projectWork('owner', first.initiative), {
    initiative: first.initiative,
    operation: 'vpn.read',
    status: 'received',
  });
  assert.equal(await h.permitted(refs), true);
  assert.equal(await h.permitted({ ...refs, audience: 'other' }), false);
  assert.equal(await h.linkNative(refs, nativeRef()), true);
  assert.equal(await h.linkNative(refs, nativeRef()), false);
  assert.equal(await h.claimDelivery(refs, 'ack'), true);
  assert.equal(await h.claimDelivery(refs, 'ack'), false);
  assert.equal(await h.settleDelivery(refs, 'ack', 'sent'), true);
  assert.equal(await h.settleDelivery(refs, 'ack', 'sent'), false);
  assert.equal(await h.settleDelivery(refs, 'ack', 'uncertain'), false);
  assert.equal((await h.projectWork('owner', first.initiative)).status, 'acknowledged');
  assert.equal(await h.reserveWork(refs, 'vpn.read'), true);
  assert.equal(await h.reserveWork(refs, 'vpn.read'), false);
  assert.equal((await h.projectWork('owner', first.initiative)).status, 'working');
  assert.deepEqual(await h.readWork(refs), { operation: 'vpn.read' });
  assert.equal(await h.linkTask(refs, taskRef(refs)), true);
  assert.equal(await h.linkTask(refs, taskRef(refs)), false);
  assert.deepEqual(await h.readWork(refs), { operation: 'vpn.read', task: taskRef(refs) });
  assert.equal(await h.recordOutcome(refs, 'vpn.down', evidenceRef(refs)), true);
  assert.equal(await h.recordOutcome(refs, 'vpn.down', evidenceRef(refs)), false);
  assert.equal(await h.recordOutcome(refs, 'vpn.ok', evidenceRef(refs)), false);

  h.close();
  h = f.open();
  assert.equal(await h.permitted(refs), true);
  assert.equal(await h.claimDelivery(refs, 'result', 'vpn.ok'), false);
  assert.equal(await h.claimDelivery(refs, 'result', 'vpn.down'), true);
  assert.equal(await h.claimDelivery(refs, 'result', 'vpn.down'), false);
  assert.equal(await h.settleDelivery(refs, 'result', 'sent'), false);
  assert.equal(await h.settleDelivery(refs, 'result', 'sent', 'vpn.ok'), false);
  assert.equal(await h.settleDelivery(refs, 'result', 'sent', 'vpn.down'), true);
  assert.equal(await h.settleDelivery(refs, 'result', 'sent', 'vpn.down'), false);
  h.close();
  h = f.open();
  assert.deepEqual(await h.projectWork('owner', first.initiative), {
    initiative: first.initiative,
    operation: 'vpn.read',
    status: 'complete',
    outcome: 'vpn.down',
  });
  assert.equal((await h.claimOrigin(origin())).initiative, first.initiative);
  assert.equal(await h.settleDelivery(refs, 'result', 'sent', 'vpn.down'), false);
  h.close();
});

test('restart between every claim and effect keeps exact state and never replays', async t => {
  const f = fixture(t);
  let h = f.open();
  const first = await h.claimOrigin(origin());
  const refs = { ...origin(), initiative: first.initiative };
  h.close(); h = f.open();
  assert.deepEqual(await h.claimOrigin(origin()), first);
  assert.equal(await h.linkNative(refs, nativeRef()), true);
  h.close(); h = f.open();
  assert.equal(await h.linkNative(refs, nativeRef()), false);
  assert.equal(await h.claimDelivery(refs, 'ack'), true);
  h.close(); h = f.open();
  assert.equal(await h.claimDelivery(refs, 'ack'), false);
  assert.equal(await h.settleDelivery(refs, 'ack', 'sent'), true);
  h.close(); h = f.open();
  assert.equal(await h.settleDelivery(refs, 'ack', 'sent'), false);
  assert.equal(await h.reserveWork(refs, 'vpn.read'), true);
  h.close(); h = f.open();
  assert.equal(await h.reserveWork(refs, 'vpn.read'), false);
  assert.equal(await h.linkTask(refs, taskRef(refs)), true);
  h.close(); h = f.open();
  assert.equal(await h.linkTask(refs, taskRef(refs)), false);
  assert.equal(await h.recordOutcome(refs, 'vpn.down', evidenceRef(refs)), true);
  h.close(); h = f.open();
  assert.equal(await h.recordOutcome(refs, 'vpn.down', evidenceRef(refs)), false);
  for (const field of Object.keys(refs))
    assert.equal(await h.claimDeferredResult({ ...refs, [field]: 'other' }), null);
  for (const proof of ['grant', 'native', 'task', 'outcome']) {
    f.state[proof] = false;
    assert.equal(await h.readVerifiedOutcome(refs), null);
    assert.equal(await h.claimDeferredResult(refs), null);
    f.state[proof] = true;
  }
  assert.equal(await h.readVerifiedOutcome(refs), 'vpn.down');
  f.state.onVerifyOutcome = () => { f.state.grant = false; };
  assert.equal(await h.readVerifiedOutcome(refs), null);
  f.state.onVerifyOutcome = null;
  f.state.grant = true;
  const claims = await Promise.all([h.claimDeferredResult(refs), h.claimDeferredResult(refs)]);
  assert.deepEqual(claims.sort(), [null, 'vpn.down']);
  h.close(); h = f.open();
  assert.equal(await h.claimDeferredResult(refs), null);
  assert.equal(await h.claimDelivery(refs, 'result', 'vpn.down'), false);
  assert.equal(await h.settleDelivery(refs, 'result', 'sent', 'vpn.down'), true);
  h.close(); h = f.open();
  assert.equal(await h.settleDelivery(refs, 'result', 'sent', 'vpn.down'), false);
  assert.deepEqual(await h.readWork(refs), { operation: 'vpn.read', task: taskRef(refs) });
  assert.deepEqual(await h.projectWork('owner', first.initiative), {
    initiative: first.initiative,
    operation: 'vpn.read',
    status: 'complete',
    outcome: 'vpn.down',
  });
  h.close();
});

test('out-of-order steps and uncertain ack never replay or release work', async t => {
  const f = fixture(t);
  let h = f.open();
  const { initiative } = await h.claimOrigin(origin());
  const refs = { ...origin(), initiative };
  assert.equal(await h.reserveWork(refs, 'vpn.read'), false);
  assert.equal(await h.linkTask(refs, taskRef(refs)), false);
  assert.equal(await h.recordOutcome(refs, 'vpn.down', evidenceRef(refs)), false);
  assert.equal(await h.claimDelivery(refs, 'result', 'vpn.down'), false);
  assert.equal(await h.readWork(refs), null);
  assert.equal(await h.linkNative(refs, nativeRef()), true);
  assert.equal(await h.claimDelivery(refs, 'ack'), true);
  assert.equal(await h.reserveWork(refs, 'vpn.read'), false);
  assert.equal(await h.readWork(refs), null);
  assert.equal(await h.settleDelivery(refs, 'ack', 'uncertain'), false);
  assert.equal(await h.settleDelivery(refs, 'ack', 'sent'), false);
  assert.equal(await h.reserveWork(refs, 'vpn.read'), false);
  assert.equal(await h.linkTask(refs, taskRef(refs)), false);
  assert.equal(await h.recordOutcome(refs, 'vpn.down', evidenceRef(refs)), false);
  assert.equal(await h.claimDelivery(refs, 'result', 'vpn.down'), false);
  h.close();
  h = f.open();
  assert.equal(await h.reserveWork(refs, 'vpn.read'), false);
  assert.equal(await h.readWork(refs), null);
  assert.deepEqual(await h.projectWork('owner', initiative), {
    initiative,
    operation: 'vpn.read',
    status: 'uncertain',
  });
  h.close();

  // A result claim before any outcome must not consume the one allowed claim.
  const g = fixture(t, { home: 'h2' });
  const other = g.open();
  const second = await other.claimOrigin(origin({ home: 'h2', event: 'e2' }));
  const secondRefs = { ...origin({ home: 'h2', event: 'e2' }), initiative: second.initiative };
  assert.equal(await other.linkNative(secondRefs, nativeRef()), true);
  assert.equal(await other.claimDelivery(secondRefs, 'ack'), true);
  assert.equal(await other.settleDelivery(secondRefs, 'ack', 'sent'), true);
  assert.equal(await other.reserveWork(secondRefs, 'vpn.read'), true);
  assert.equal(await other.linkTask(secondRefs, taskRef(secondRefs)), true);
  assert.equal(await other.claimDelivery(secondRefs, 'result', 'vpn.down'), false);
  assert.equal(await other.recordOutcome(secondRefs, 'vpn.down', evidenceRef(secondRefs)), true);
  assert.equal(await other.claimDelivery(secondRefs, 'result', 'vpn.unknown'), false);
  assert.equal(await other.claimDelivery(secondRefs, 'result', 'vpn.down'), true);
  g.state.verifySettlementHandler = () => true;
  assert.equal(await other.settleDelivery(secondRefs, 'result', 'sent', 'vpn.down'), true);
  other.close();
});

test('revocation and native/task proof rechecks block writes at each boundary', async t => {
  const f = fixture(t);
  const h = f.open();
  const { initiative } = await h.claimOrigin(origin());
  const refs = { ...origin(), initiative };

  // Revoked before admission: no native link, no delivery claim.
  f.state.grant = false;
  assert.equal(await h.linkNative(refs, nativeRef()), false);
  assert.equal(await h.claimDelivery(refs, 'ack'), false);
  assert.equal(await h.permitted(refs), false);
  assert.equal(await h.readWork(refs), null);
  f.state.grant = true;

  // Revocation discovered by async native proof is rechecked before insert.
  f.state.onVerifyNative = () => { f.state.grant = false; };
  assert.equal(await h.linkNative(refs, nativeRef()), false);
  f.state.onVerifyNative = null;
  f.state.grant = true;
  assert.equal(await h.linkNative(refs, nativeRef()), true);

  // Native access loss interrupts ack claim without leaving a claim row.
  f.state.onVerifyNative = () => { f.state.grant = false; };
  assert.equal(await h.claimDelivery(refs, 'ack'), false);
  f.state.onVerifyNative = null;
  f.state.grant = true;
  assert.equal(await h.claimDelivery(refs, 'ack'), true);

  // Lost settlement proof leaves the claim unresolved; revocation during
  // settlement fails; duplicate settle does not consume the witness again.
  const witnessBefore = f.state.witnessCalls;
  f.state.settlement = false;
  assert.equal(await h.settleDelivery(refs, 'ack', 'sent'), false);
  assert.equal(f.state.witnessCalls, witnessBefore + 1);
  assert.equal(await h.readWork(refs), null);
  assert.equal(await h.reserveWork(refs, 'vpn.read'), false);
  f.state.settlement = true;
  f.state.onAuthorize = (current, context) => {
    if (context.kind === 'settlement') f.state.grant = false;
  };
  assert.equal(await h.settleDelivery(refs, 'ack', 'sent'), false);
  f.state.onAuthorize = null;
  f.state.grant = true;
  assert.equal(await h.settleDelivery(refs, 'ack', 'sent'), true);
  const witnessAfter = f.state.witnessCalls;
  assert.equal(await h.settleDelivery(refs, 'ack', 'sent'), false);
  assert.equal(f.state.witnessCalls, witnessAfter);

  // Native access loss before work reservation blocks execution scope.
  f.state.onVerifyNative = () => { f.state.native = false; };
  assert.equal(await h.readWork(refs), null);
  assert.equal(await h.reserveWork(refs, 'vpn.read'), false);
  f.state.onVerifyNative = null;
  f.state.native = true;
  assert.equal(await h.reserveWork(refs, 'vpn.read'), true);

  // Revocation during task proof blocks linkTask and leaves no row.
  f.state.onVerifyTask = () => { f.state.grant = false; };
  assert.equal(await h.linkTask(refs, taskRef(refs)), false);
  f.state.onVerifyTask = null;
  f.state.grant = true;
  assert.equal(await h.linkTask(refs, taskRef(refs)), true);

  // Revocation during outcome proof blocks recordOutcome and leaves no row.
  f.state.onVerifyOutcome = () => { f.state.grant = false; };
  assert.equal(await h.recordOutcome(refs, 'vpn.down', evidenceRef(refs)), false);
  f.state.onVerifyOutcome = null;
  f.state.grant = true;
  assert.equal(await h.recordOutcome(refs, 'vpn.down', evidenceRef(refs)), true);

  // Stale task proof blocks result reservation/release.
  f.state.task = false;
  assert.equal(await h.claimDelivery(refs, 'result', 'vpn.down'), false);
  assert.equal(await h.readWork(refs), null);
  f.state.task = true;
  assert.deepEqual(await h.readWork(refs), { operation: 'vpn.read', task: taskRef(refs) });

  // Native access loss blocks result release even with a valid outcome.
  f.state.onVerifyNative = () => { f.state.native = false; };
  assert.equal(await h.claimDelivery(refs, 'result', 'vpn.down'), false);
  f.state.onVerifyNative = null;
  f.state.native = true;

  // Revocation during result-claim outcome recheck blocks the claim.
  f.state.onVerifyOutcome = () => { f.state.grant = false; };
  assert.equal(await h.claimDelivery(refs, 'result', 'vpn.down'), false);
  f.state.onVerifyOutcome = null;
  f.state.grant = true;
  assert.equal(await h.claimDelivery(refs, 'result', 'vpn.down'), true);
  assert.equal(await h.settleDelivery(refs, 'result', 'sent', 'vpn.down'), true);

  // Owner web projection rechecks ownership and live task/outcome rights.
  f.state.owner = false;
  assert.equal(await h.projectWork('owner', initiative), null);
  f.state.owner = true;
  f.state.onVerifyOutcome = () => { f.state.owner = false; };
  assert.equal(await h.projectWork('owner', initiative), null);
  f.state.onVerifyOutcome = null;
  f.state.owner = true;
  f.state.onVerifyTask = () => { f.state.owner = false; };
  assert.equal(await h.projectWork('owner', initiative), null);
  f.state.onVerifyTask = null;
  f.state.owner = true;
  assert.equal(await h.projectWork('other', initiative), null);
  assert.equal((await h.projectWork('owner', initiative)).status, 'complete');
  h.close();
});

test('settlement witness is synchronous, phase-bound, one-shot and refuses promises', async t => {
  const f = fixture(t);
  const h = f.open();
  const { initiative } = await h.claimOrigin(origin());
  const refs = { ...origin(), initiative };
  assert.equal(await h.linkNative(refs, nativeRef()), true);
  // Settlement before an ack claim is refused and consumes no witness.
  assert.equal(await h.settleDelivery(refs, 'ack', 'sent'), false);
  assert.equal(f.state.witnessCalls, 0);
  assert.equal(await h.claimDelivery(refs, 'ack'), true);

  let live = true;
  const seen = [];
  f.state.verifySettlementHandler = function witness(refsArg, phase, disposition, code) {
    seen.push({ refs: refsArg, phase, disposition, code, argc: f.state.lastSettlementArgc, live });
    return live;
  };
  // The witness is invoked synchronously inside the call, before any await.
  const pending = h.settleDelivery(refs, 'ack', 'sent');
  assert.equal(seen.length, 1);
  live = false;
  assert.equal(await pending, true);
  assert.equal(seen[0].argc, 3);
  assert.equal(seen[0].phase, 'ack');
  assert.equal(seen[0].disposition, 'sent');
  assert.equal(seen[0].code, undefined);
  assert.equal(seen[0].live, true);
  assert.deepEqual(seen[0].refs, refs);
  assert.equal(await h.settleDelivery(refs, 'ack', 'sent'), false);
  assert.equal(seen.length, 1);
  assert.equal(await h.settleDelivery(refs, 'ack', 'sent', 'vpn.down'), false);
  assert.equal(await h.settleDelivery(refs, 'bogus', 'sent'), false);
  assert.equal(seen.length, 1);
  h.close();

  // Result settlement requires the exact fourth code argument; promises,
  // wrong codes, missing codes and duplicates never advance the claim.
  const r = fixture(t);
  const hr = r.open();
  const claimed = await hr.claimOrigin(origin());
  const resultRefs = { ...origin(), initiative: claimed.initiative };
  assert.equal(await hr.linkNative(resultRefs, nativeRef()), true);
  assert.equal(await hr.claimDelivery(resultRefs, 'ack'), true);
  assert.equal(await hr.settleDelivery(resultRefs, 'ack', 'sent'), true);
  assert.equal(await hr.reserveWork(resultRefs, 'vpn.read'), true);
  assert.equal(await hr.linkTask(resultRefs, taskRef(resultRefs)), true);
  assert.equal(await hr.recordOutcome(resultRefs, 'vpn.down', evidenceRef(resultRefs)), true);
  assert.equal(await hr.claimDelivery(resultRefs, 'result', 'vpn.down'), true);
  const resultSeen = [];
  r.state.verifySettlementHandler = function witness(refsArg, phase, disposition, code) {
    resultSeen.push({ phase, disposition, code, argc: r.state.lastSettlementArgc });
    return true;
  };
  assert.equal(await hr.settleDelivery(resultRefs, 'result', 'sent'), false);
  assert.equal(await hr.settleDelivery(resultRefs, 'result', 'sent', 'vpn.ok'), false);
  assert.equal(resultSeen.length, 0);
  r.state.verifySettlementHandler = async () => true;
  assert.equal(await hr.settleDelivery(resultRefs, 'result', 'sent', 'vpn.down'), false);
  assert.equal(resultSeen.length, 0);
  assert.equal(await hr.readWork(resultRefs) === null, false);
  r.state.verifySettlementHandler = function witness(refsArg, phase, disposition, code) {
    resultSeen.push({ phase, disposition, code, argc: r.state.lastSettlementArgc });
    return true;
  };
  assert.equal(await hr.settleDelivery(resultRefs, 'result', 'sent', 'vpn.down'), true);
  assert.deepEqual(resultSeen, [{ phase: 'result', disposition: 'sent', code: 'vpn.down', argc: 4 }]);
  assert.equal(await hr.settleDelivery(resultRefs, 'result', 'sent', 'vpn.down'), false);
  assert.equal(resultSeen.length, 1);
  assert.equal(await hr.settleDelivery({ ...resultRefs, event: 'other' }, 'result', 'sent', 'vpn.down'), false);
  assert.equal(resultSeen.length, 1);
  hr.close();

  // Concurrent settlement: one fresh transition wins, the other observes the
  // committed claim state and fails without replay.
  const c = fixture(t);
  const hc = c.open();
  const c1 = await hc.claimOrigin(origin());
  const cref = { ...origin(), initiative: c1.initiative };
  assert.equal(await hc.linkNative(cref, nativeRef()), true);
  assert.equal(await hc.claimDelivery(cref, 'ack'), true);
  c.state.verifySettlementHandler = () => true;
  const pair = await Promise.all([
    hc.settleDelivery(cref, 'ack', 'sent'),
    hc.settleDelivery(cref, 'ack', 'sent'),
  ]);
  assert.deepEqual(pair.sort(), [false, true]);
  hc.close();
});

test('uncertain settlement records without witness or authorization and never advances', async t => {
  const f = fixture(t);
  const h = f.open();
  const { initiative } = await h.claimOrigin(origin());
  const refs = { ...origin(), initiative };
  assert.equal(await h.linkNative(refs, nativeRef()), true);
  assert.equal(await h.claimDelivery(refs, 'ack'), true);
  f.state.grant = false;
  f.state.verifySettlementHandler = () => {
    throw Error('witness must not be consulted for uncertainty');
  };
  const before = f.state.witnessCalls;
  assert.equal(await h.settleDelivery(refs, 'ack', 'uncertain'), false);
  assert.equal(f.state.witnessCalls, before);
  assert.equal(await h.settleDelivery(refs, 'ack', 'sent'), false);
  assert.equal(f.state.witnessCalls, before);
  assert.deepEqual(await h.projectWork('owner', initiative), {
    initiative,
    operation: 'vpn.read',
    status: 'uncertain',
  });
  f.state.grant = true;
  assert.equal(await h.reserveWork(refs, 'vpn.read'), false);
  h.close();

  // A result uncertainty still requires its exact persisted code and records
  // without witness; verified completion remains visible to authorized web.
  const g = fixture(t);
  const hg = g.open();
  const second = await hg.claimOrigin(origin({ event: 'e2' }));
  const srefs = { ...origin({ event: 'e2' }), initiative: second.initiative };
  assert.equal(await hg.linkNative(srefs, nativeRef()), true);
  assert.equal(await hg.claimDelivery(srefs, 'ack'), true);
  assert.equal(await hg.settleDelivery(srefs, 'ack', 'sent'), true);
  assert.equal(await hg.reserveWork(srefs, 'vpn.read'), true);
  assert.equal(await hg.linkTask(srefs, taskRef(srefs)), true);
  assert.equal(await hg.recordOutcome(srefs, 'vpn.down', evidenceRef(srefs)), true);
  assert.equal(await hg.claimDelivery(srefs, 'result', 'vpn.down'), true);
  g.state.grant = false;
  const gBefore = g.state.witnessCalls;
  assert.equal(await hg.settleDelivery(srefs, 'result', 'uncertain'), false);
  assert.equal(g.state.witnessCalls, gBefore);
  assert.equal(await hg.readWork(srefs), null);
  assert.equal(await hg.settleDelivery(srefs, 'result', 'uncertain', 'vpn.ok'), false);
  assert.equal(await hg.settleDelivery(srefs, 'result', 'uncertain', 'vpn.down'), false);
  assert.equal(g.state.witnessCalls, gBefore);
  assert.equal((await hg.projectWork('owner', second.initiative)).outcome, 'vpn.down');
  hg.close();
});

test('inputs are snapshotted and frozen before awaits; later mutation cannot substitute values', async t => {
  const f = fixture(t);
  const h = f.open();

  const observation = origin();
  const pendingOrigin = h.claimOrigin(observation);
  observation.event = 'mutated';
  observation.thread = 'mutated';
  const { initiative } = await pendingOrigin;
  const refs = { ...origin(), initiative };
  assert.equal(await h.permitted(refs), true);
  assert.equal((await h.claimOrigin(origin())).initiative, initiative);

  const native = nativeRef();
  const pendingNative = h.linkNative(refs, native);
  native.entry = 999;
  native.requestId = 'mutated-request';
  refs.event = 'mutated-event';
  assert.equal(await pendingNative, true);
  const stableRefs = { ...origin(), initiative };
  assert.equal(await h.claimDelivery(stableRefs, 'ack'), true);

  const deliveryRefs = { ...stableRefs };
  const pendingClaim = h.claimDelivery(deliveryRefs, 'ack');
  deliveryRefs.event = 'mutated-event';
  assert.equal(await pendingClaim, false); // already claimed, not substituted
  const pendingAck = h.claimDelivery({ ...stableRefs, event: 'e9' }, 'ack');
  assert.equal(await pendingAck, false);
  assert.equal(await h.settleDelivery(stableRefs, 'ack', 'sent'), true);

  // Mutate after call but before the await in reserveWork/settle.
  const mutableSettleRefs = { ...stableRefs };
  assert.equal(await h.reserveWork(stableRefs, 'vpn.read'), true);
  const task = taskRef(stableRefs);
  const pendingTask = h.linkTask(stableRefs, task);
  task.request = 'mutated-request';
  task.conversation = 'mutated-conversation';
  assert.equal(await pendingTask, true);
  assert.deepEqual(await h.readWork(stableRefs), { operation: 'vpn.read', task: taskRef(stableRefs) });

  const evidence = evidenceRef(stableRefs);
  const pendingOutcome = h.recordOutcome(stableRefs, 'vpn.down', evidence);
  evidence.entry = 999;
  evidence.requestId = 'mutated-request';
  assert.equal(await pendingOutcome, true);
  const db = new DatabaseSync(f.path, { readOnly: true });
  const outcome = db.prepare('SELECT evidence_request_id, evidence_entry, evidence_answer FROM outcomes').get();
  const nativeRow = db.prepare('SELECT request_id, entry, answer FROM native_links').get();
  const taskRow = db.prepare('SELECT request, conversation FROM tasks').get();
  db.close();
  assert.deepEqual({ ...outcome }, { evidence_request_id: evidenceRef(stableRefs).requestId, evidence_entry: 20, evidence_answer: 22 });
  assert.deepEqual({ ...nativeRow }, { request_id: nativeRef().requestId, entry: 10, answer: 12 });
  assert.deepEqual({ ...taskRow }, { request: taskRef(stableRefs).request, conversation: taskRef(stableRefs).conversation });

  const settleRefs = { ...stableRefs };
  assert.equal(await h.claimDelivery(stableRefs, 'result', 'vpn.down'), true);
  const pendingResultSettle = h.settleDelivery(settleRefs, 'result', 'sent', 'vpn.down');
  settleRefs.event = 'mutated-event';
  assert.equal(await pendingResultSettle, true);
  // Mutable originals were never stored or projected.
  assert.deepEqual(await h.readWork(stableRefs), { operation: 'vpn.read', task: taskRef(stableRefs) });
  h.close();
});

test('task/evidence invariants, invalid shapes, conflicts and tenant isolation', async t => {
  const f = fixture(t);
  const h = f.open();
  const canary = 'PRIVATE_CANARY_TEXT';
  await assert.rejects(h.claimOrigin({ ...origin(), text: canary }), /Invalid origin/);
  await assert.rejects(h.claimOrigin(origin({ event: 'bad event' })), /Invalid origin/);
  await assert.rejects(h.claimOrigin(origin({ home: 'other-home' })), /unauthorized/i);
  const { initiative } = await h.claimOrigin(origin());
  const refs = { ...origin(), initiative };
  await assert.rejects(h.claimOrigin(origin({ thread: 't2' })), /Conflicting/);

  for (const bad of [
    { ...refs, v: 1 },
    { ...refs, home: 'bad home' },
    { ...refs, event: '' },
    null,
    'refs',
  ]) {
    assert.equal(await h.permitted(bad), false);
    assert.equal(await h.linkNative(bad, nativeRef()), false);
    assert.equal(await h.readWork(bad), null);
  }
  for (const badNative of [
    { ...nativeRef(), text: canary },
    { ...nativeRef(), entry: '10' },
    { ...nativeRef(), answer: 10 },
    { ...nativeRef(), answer: 9 },
    { ...nativeRef(), entry: 1.5 },
    { ...nativeRef(), requestId: `bad ${canary}` },
    { ...nativeRef(), answer: Number.MAX_SAFE_INTEGER + 1 },
    { ...nativeRef(), session: '' },
  ]) {
    assert.equal(await h.linkNative(refs, badNative), false);
  }
  assert.equal(await h.linkNative(refs, nativeRef()), true);
  const second = await h.claimOrigin(origin({ event: 'e2', thread: 't2' }));
  const secondRefs = { ...origin({ event: 'e2', thread: 't2' }), initiative: second.initiative };
  assert.equal(await h.linkNative(secondRefs, nativeRef()), false);

  assert.equal(await h.claimDelivery(refs, 'ack'), true);
  assert.equal(await h.settleDelivery(refs, 'ack', 'sent'), true);
  assert.equal(await h.reserveWork(refs, 'vpn.read'), true);
  const validSlug = slugFor(refs);
  for (const badTask of [
    { ...taskRef(refs), text: canary },
    { ...taskRef(refs), grid: taskRef(refs).request, request: 'task-request-1' },
    { ...taskRef(refs), request: `manolo:grid:${generation}:${'A'.repeat(64)}` },
    { ...taskRef(refs), request: `manolo:grid:other:${validSlug}` },
    { ...taskRef(refs), request: `manolo:grid:${generation}:${'b'.repeat(64)}` },
    { ...taskRef(refs), request: `manolo:grid:${generation}:${validSlug.slice(1)}` },
    { ...taskRef(refs), request: `manolo:grid:${generation}:${validSlug}:extra` },
  ]) {
    assert.equal(await h.linkTask(refs, badTask), false);
  }
  assert.equal(await h.linkTask(refs, taskRef(refs)), true);
  assert.equal(await h.recordOutcome(refs, 'not-a-code', evidenceRef(refs)), false);
  for (const badEvidence of [
    { ...evidenceRef(refs), text: canary },
    { ...evidenceRef(refs), entry: 22, answer: 22 },
    { ...evidenceRef(refs), answer: '22' },
    { ...evidenceRef(refs), session: 'other-session' },
    { ...evidenceRef(refs), conversation: 'other-conversation' },
    { ...evidenceRef(refs), requestId: 'other-request' },
  ]) {
    assert.equal(await h.recordOutcome(refs, 'vpn.down', badEvidence), false);
  }
  assert.equal(await h.recordOutcome(refs, 'vpn.down', evidenceRef(refs)), true);

  const db = new DatabaseSync(f.path, { readOnly: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
  const dump = tables.map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM ${name}`).all())).join('\n');
  db.close();
  assert.doesNotMatch(dump, new RegExp(canary));
  assert.doesNotMatch(dump, /vpn request|prompt|transcript/i);

  // Same local IDs in another fixture/home are independent.
  const g = fixture(t, { home: 'h2' });
  const other = g.open();
  const otherOrigin = await other.claimOrigin(origin({ home: 'h2' }));
  assert.notEqual(otherOrigin.initiative, initiative);
  assert.equal(await other.projectWork('owner', initiative), null);
  assert.equal(await other.permitted({ ...refs, home: 'h2' }), false);
  assert.equal(await other.readWork({ ...refs, home: 'h2' }), null);
  assert.equal(await other.permitted({ ...origin({ home: 'h2' }), initiative: otherOrigin.initiative }), true);
  assert.deepEqual(await h.projectWork('owner', second.initiative), {
    initiative: second.initiative,
    operation: 'vpn.read',
    status: 'received',
  });

  // The owner projection exposes only the documented minimal fields.
  const projection = await h.projectWork('owner', initiative);
  assert.deepEqual(Object.keys(projection).sort(), ['initiative', 'operation', 'outcome', 'status']);
  assert.doesNotMatch(JSON.stringify(projection), /session-|conversation-|request-|event|binding|thread/);
  h.close();
});

test('owner discovery is a bounded home-local index with projectWork rechecked per row', async t => {
  const f = fixture(t);
  const h = f.open();
  const ids = [];
  for (const event of ['e1', 'e2', 'e3']) {
    const { initiative } = await h.claimOrigin(origin({ event }));
    ids.push(initiative);
  }
  assert.deepEqual((await h.listWork('owner')).map(row => row.initiative), [...ids].reverse());
  assert.deepEqual(await h.listWork('owner', { limit: 2 }), [
    { initiative: ids[2], operation: 'vpn.read', status: 'received' },
    { initiative: ids[1], operation: 'vpn.read', status: 'received' },
  ]);
  assert.deepEqual((await h.listWork('owner', { limit: 1 })).map(row => row.initiative), [ids[2]]);

  // Inaccessible rows are dropped independently; no candidate ID or count leaks.
  f.state.onAuthorizeOwner = (_viewer, initiative) => (initiative === ids[1] ? false : undefined);
  assert.deepEqual((await h.listWork('owner')).map(row => row.initiative), [ids[2], ids[0]]);
  f.state.onAuthorizeOwner = null;

  // Non-owners and malformed bounds discover nothing.
  assert.deepEqual(await h.listWork('other'), []);
  for (const bad of [
    { limit: 0 },
    { limit: 65 },
    { limit: 1.5 },
    { limit: '2' },
    { limit: null },
    null,
    [],
    { limit: 1, extra: true },
  ]) {
    assert.deepEqual(await h.listWork('owner', bad), []);
  }
  assert.deepEqual(await h.listWork('owner', undefined).then(rows => rows.length), 3);

  // Other homes sharing storage cannot see these candidate IDs.
  const g = fixture(t, { home: 'h2' });
  const other = g.open();
  assert.deepEqual(await other.listWork('owner'), []);
  other.close();
  h.close();
});

test('owner discovery rechecks a final viewer fence after assembling rows', async t => {
  const f = fixture(t);
  const h = f.open();
  const ids = [];
  for (const event of ['e1', 'e2']) {
    const { initiative } = await h.claimOrigin(origin({ event }));
    ids.push(initiative);
  }
  const seen = new Set();
  f.state.onAuthorizeOwner = (_viewer, initiative) => {
    if (seen.has(initiative)) return undefined;
    seen.add(initiative);
    if (seen.size === 2) f.state.owner = false;
    return undefined;
  };
  // The newest row completes while access is live; a later row's proof
  // revokes owner access. The final viewer-wide fence must drop the assembled
  // row rather than release it.
  assert.deepEqual(await h.listWork('owner'), []);
  assert.equal(seen.size, 2);
  f.state.onAuthorizeOwner = null;
  f.state.owner = true;
  assert.deepEqual((await h.listWork('owner')).map(row => row.initiative), [...ids].reverse());
  h.close();
});

test('shared index keeps home-scoped owner projection, settlement and colliding IDs separate', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'initiative-shared-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'shared.sqlite');
  const make = home => {
    const state = { owner: `owner-${home}`, witness: true };
    const api = initiativeHome({
      home,
      db: path,
      authorize: async refs => refs.home === home,
      authorizeOwner: async (who, _initiative, scopeHome) => who === state.owner && scopeHome === home,
      verifyNative: async (_refs, native) => same(native, nativeRef()),
      verifyTask: async (current, task) => same(task, taskRef(current)),
      verifyOutcome: async (current, _task, code, evidence) =>
        code === 'vpn.down' && same(evidence, evidenceRef(current)),
      verifySettlement: () => state.witness,
    });
    return { api, state };
  };
  const a = make('ha');
  const b = make('hb');
  t.after(() => { a.api.close(); b.api.close(); });
  const shared = { binding: 'b', generation: 'g', audience: 'a', thread: 't', event: 'e' };
  const ca = await a.api.claimOrigin({ ...shared, home: 'ha' });
  const cb = await b.api.claimOrigin({ ...shared, home: 'hb' });
  assert.notEqual(ca.initiative, cb.initiative);
  const aRefs = { ...shared, home: 'ha', initiative: ca.initiative };
  const bRefs = { ...shared, home: 'hb', initiative: cb.initiative };
  assert.equal(await a.api.linkNative(aRefs, nativeRef()), true);
  assert.equal(await b.api.linkNative(bRefs, nativeRef()), true);
  assert.equal(await b.api.claimDelivery(bRefs, 'ack'), true);

  // Nia reproduction: A's valid owner cannot read B's initiative in a shared
  // database, and A cannot settle B's delivery.
  assert.equal(await a.api.projectWork('owner-ha', cb.initiative), null);
  assert.equal(await a.api.settleDelivery(bRefs, 'ack', 'sent'), false);
  assert.equal(await a.api.settleDelivery(bRefs, 'ack', 'uncertain'), false);
  assert.equal((await b.api.projectWork('owner-hb', cb.initiative)).status, 'received');
  assert.equal(await b.api.settleDelivery(bRefs, 'ack', 'sent'), true);

  assert.equal(await a.api.settleDelivery(aRefs, 'ack', 'sent'), false);
  assert.equal(await a.api.claimDelivery(aRefs, 'ack'), true);
  assert.equal(await a.api.settleDelivery(aRefs, 'ack', 'sent'), true);

  for (const [entry, refs] of [[a, aRefs], [b, bRefs]]) {
    assert.equal(await entry.api.reserveWork(refs, 'vpn.read'), true);
    assert.equal(await entry.api.linkTask(refs, taskRef(refs)), true);
    assert.equal(await entry.api.recordOutcome(refs, 'vpn.down', evidenceRef(refs)), true);
    assert.equal((await entry.api.projectWork(entry.state.owner, refs.initiative)).outcome, 'vpn.down');
  }
  assert.equal(await a.api.projectWork('owner-hb', cb.initiative), null);
  assert.equal(await b.api.projectWork('owner-ha', ca.initiative), null);
  assert.equal(await a.api.permitted(bRefs), false);
  assert.equal(await a.api.readWork(bRefs), null);
  assert.equal(await a.api.settleDelivery(bRefs, 'result', 'sent', 'vpn.down'), false);

  // Bounded discovery also stays home-scoped in a shared database.
  assert.deepEqual((await a.api.listWork('owner-ha')).map(row => row.initiative), [ca.initiative]);
  assert.deepEqual((await b.api.listWork('owner-hb')).map(row => row.initiative), [cb.initiative]);
  assert.deepEqual(await a.api.listWork('owner-hb'), []);
  assert.deepEqual(await b.api.listWork('owner-ha'), []);
});

test('concurrent claims re-authorize raced duplicates and quarantine conflicting reuse', async t => {
  // Exact duplicate: both callers pass the six-field origin check, one wins,
  // the raced caller must still pass the seven-field authorization check.
  {
    const f = fixture(t);
    const h = f.open();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let waiting = 0;
    let allowFull = false;
    f.state.authorizeHandler = async (refs, context) => {
      if (context.kind === 'origin' && refs.initiative === undefined) {
        waiting++;
        if (waiting === 2) release();
        await gate;
        return true;
      }
      return refs.initiative !== undefined && allowFull;
    };
    const p1 = h.claimOrigin(origin());
    const p2 = h.claimOrigin(origin());
    const results = await Promise.allSettled([p1, p2]);
    const fulfilled = results.filter(result => result.status === 'fulfilled');
    const rejected = results.filter(result => result.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, 'ERR_INITIATIVE_UNAUTHORIZED');
    assert.equal(fulfilled[0].value.initiative.length, 36);
    const db = new DatabaseSync(f.path, { readOnly: true });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM origins').get().n, 1);
    db.close();

    // With seven-field authorization allowed, both exact duplicates return
    // the single committed initiative.
    const g = fixture(t);
    const hg = g.open();
    let releaseG;
    const gateG = new Promise(resolve => { releaseG = resolve; });
    let waitingG = 0;
    g.state.authorizeHandler = async (refs, context) => {
      if (context.kind === 'origin' && refs.initiative === undefined) {
        waitingG++;
        if (waitingG === 2) releaseG();
        await gateG;
        return true;
      }
      return refs.initiative !== undefined;
    };
    const both = await Promise.all([hg.claimOrigin(origin()), hg.claimOrigin(origin())]);
    assert.equal(both[0].initiative, both[1].initiative);
    hg.close();
    h.close();
  }
  // Conflicting reuse with the same home/event is quarantined, not duplicated.
  {
    const f = fixture(t);
    const h = f.open();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let waiting = 0;
    f.state.authorizeHandler = async (refs, context) => {
      if (context.kind === 'origin' && refs.initiative === undefined) {
        waiting++;
        if (waiting === 2) release();
        await gate;
        return true;
      }
      return refs.initiative !== undefined;
    };
    const first = h.claimOrigin(origin());
    const second = h.claimOrigin(origin({ thread: 't2' }));
    const results = await Promise.allSettled([first, second]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const rejected = results.find(result => result.status === 'rejected');
    assert.equal(rejected.reason.code, 'ERR_INITIATIVE_CONFLICT');
    const db = new DatabaseSync(f.path, { readOnly: true });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM origins').get().n, 1);
    db.close();
    h.close();
  }
});

test('pressure rejects before acceptance; unknown versions fail; injected db stays open', async t => {
  const f = fixture(t, { limits: { maxOrigins: 2, maxPerThread: 1 } });
  const h = f.open();
  const one = await h.claimOrigin(origin());
  await assert.rejects(h.claimOrigin(origin({ event: 'e2' })), { code: 'ERR_INITIATIVE_PRESSURE' });
  const two = await h.claimOrigin(origin({ event: 'e3', thread: 't2' }));
  await assert.rejects(h.claimOrigin(origin({ event: 'e4', thread: 't3' })), { code: 'ERR_INITIATIVE_PRESSURE' });
  assert.deepEqual(await h.claimOrigin(origin()), one);
  assert.notEqual(two.initiative, one.initiative);
  const db = new DatabaseSync(f.path, { readOnly: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM origins').get().n, 2);
  db.close();
  h.close();

  const dir = mkdtempSync(join(tmpdir(), 'initiative-version-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const futurePath = join(dir, 'future.sqlite');
  const future = new DatabaseSync(futurePath);
  future.exec('CREATE TABLE store_meta (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL); INSERT INTO store_meta VALUES(1, 2);');
  future.close();
  const base = {
    home: 'h1',
    authorize: async () => true,
    authorizeOwner: async () => true,
    verifyNative: async () => true,
    verifyTask: async () => true,
    verifyOutcome: async () => true,
    verifySettlement: () => true,
  };
  assert.throws(() => initiativeHome({ ...base, db: futurePath }), { code: 'ERR_INITIATIVE_VERSION' });

  // Injected DatabaseSync is caller-owned: module close must not close it.
  const injectedPath = join(dir, 'injected.sqlite');
  const raw = new DatabaseSync(injectedPath);
  const injected = initiativeHome({ ...base, db: raw });
  injected.close();
  assert.deepEqual({ ...raw.prepare('SELECT 1 AS ok').get() }, { ok: 1 });
  raw.close();
  for (const invalid of [{ home: undefined }, { home: 'bad home' }, { home: 'h1', authorize: undefined }, { home: 'h1', verifySettlement: undefined }]) {
    assert.throws(() => initiativeHome({ ...base, ...invalid, db: join(dir, 'unused.sqlite') }));
  }
});

test('route authorization seam checks six-field origin before claim and seven refs after', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'initiative-route-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const verified = Object.freeze(origin());
  let refs;
  const authorizeOrigin = async current => same(current, verified);
  const permitted = async current => !!refs && same(current, refs) && await authorizeOrigin(verified);
  const room = initiativeHome({
    home: 'h1',
    db: join(dir, 'route.sqlite'),
    authorize: async (current, context) => {
      assert.ok(context?.kind);
      assert.equal(context.home, 'h1');
      return current.initiative === undefined ? authorizeOrigin(current) : permitted(current);
    },
    authorizeOwner: async () => true,
    verifyNative: async () => true,
    verifyTask: async () => true,
    verifyOutcome: async () => true,
    verifySettlement: () => true,
  });
  t.after(() => room.close());
  const claimed = await room.claimOrigin(verified);
  refs = Object.freeze({ ...verified, initiative: claimed.initiative });
  assert.deepEqual(await room.claimOrigin(verified), claimed);
  assert.equal(await room.permitted(refs), true);
  assert.equal(await room.permitted({ ...refs, audience: 'wrong' }), false);
  assert.equal(await room.linkNative(refs, nativeRef()), true);
  assert.equal(await room.linkNative(refs, nativeRef()), false);
});

// Each connection represents a trusted server adapter for one authenticated
// agent. No identifier or scope supplied by an agent is a claim credential.
function actionFixture(t) {
  const f = fixture(t);
  const actions = new Map();
  const receipts = new Map();
  function open(agent, home = 'h1', legacy = false) {
    const callbacks = f.callbacks();
    const ledger = initiativeHome({
      ...callbacks, home, db: f.path,
      authorizeOwner: async (viewer, initiative, scope) => scope === home && viewer === 'owner' && opaque(initiative),
      authorize: async (refs, context) => {
        if (refs.home !== home || context.home !== home) return false;
        if (refs.initiative && receipts.get(refs.initiative)?.session !== agent) return false;
        return f.state.grant;
      },
      verifyNative: async (refs, native) => {
        await f.state.onVerifyNative?.(refs, native);
        return f.state.native && same(receipts.get(refs.initiative), native);
      },
      ...(!legacy && { resolveAction(refs, native, intent) {
        if (!Object.isFrozen(refs) || !Object.isFrozen(native) || intent !== 'vpn.read' || native.session !== agent)
          return null;
        return actions.get(refs.initiative);
      } }),
    });
    t.after(() => ledger.close());
    return ledger;
  }
  async function ready(agent, event, home = 'h1', key = 'private-action') {
    const h = open(agent, home);
    const input = origin({ home, event, audience: `private-${agent}`, thread: `thread-${agent}` });
    const refs = { ...input, ...await h.claimOrigin(input) };
    const entry = 10 + receipts.size * 3;
    const native = nativeRef({ session: agent, requestId: `request-${event}`, entry, answer: entry + 2 });
    receipts.set(refs.initiative, native);
    actions.set(refs.initiative, { key, target: 'private-target', revision: 'r1' });
    assert.equal(await h.linkNative(refs, native), true);
    assert.equal(await h.claimDelivery(refs, 'ack'), true);
    assert.equal(await h.settleDelivery(refs, 'ack', 'sent'), true);
    return { h, refs, agent };
  }
  return { ...f, actions, open, ready };
}

test('two agents, distinct private origins, one explicit action: one claim across connections and reopen', async t => {
  const f = actionFixture(t);
  const contenders = [await f.ready('a', 'one'), await f.ready('b', 'two')];
  let waiting = 0;
  const both = Promise.withResolvers();
  f.state.onVerifyNative = async () => {
    if (++waiting === 2) both.resolve();
    await both.promise;
  };
  const results = await Promise.all(contenders.map(({ h, refs }) => h.reserveWork(refs, 'vpn.read')));
  assert.deepEqual([...results].sort(), [false, true]);
  f.state.onVerifyNative = null;
  const winner = contenders[results.indexOf(true)], loser = contenders[results.indexOf(false)];
  for (const { h } of contenders) h.close(); // lost response before task linkage
  const a = f.open(winner.agent), b = f.open(loser.agent);
  for (const [h, refs] of [[a, winner.refs], [b, loser.refs]])
    assert.equal(await h.reserveWork(refs, 'vpn.read'), false);
  assert.equal(await b.readWork(loser.refs), null);
  assert.equal(await b.readWork(winner.refs), null);
  assert.equal(await b.reserveWork(winner.refs, 'vpn.read'), false);
  assert.equal(await b.linkTask(loser.refs, taskRef(loser.refs)), false);
  const pinned = f.actions.get(winner.refs.initiative);
  pinned.target = 'changed';
  assert.equal(await a.linkTask(winner.refs, taskRef(winner.refs)), false);
  assert.equal(await a.readWork(winner.refs), null);
  pinned.target = 'private-target';
  assert.equal(await a.linkTask(winner.refs, taskRef(winner.refs)), true);
  f.state.onVerifyOutcome = () => { pinned.revision = 'r2'; };
  assert.equal(await a.recordOutcome(winner.refs, 'vpn.ok', evidenceRef(winner.refs)), false);
  f.state.onVerifyOutcome = null;
  pinned.revision = 'r1';
  assert.equal(await b.recordOutcome(loser.refs, 'vpn.ok', evidenceRef(winner.refs)), false);
  assert.equal(await a.recordOutcome(winner.refs, 'vpn.ok', evidenceRef(loser.refs)), false);
  f.state.grant = false;
  assert.equal(await a.recordOutcome(winner.refs, 'vpn.ok', evidenceRef(winner.refs)), false);
  f.state.grant = true;
  assert.equal(await a.recordOutcome(winner.refs, 'vpn.ok', evidenceRef(winner.refs)), true);
  assert.equal(await a.recordOutcome(winner.refs, 'vpn.down', evidenceRef(winner.refs)), false);
  assert.equal(await b.claimDelivery(loser.refs, 'result', 'vpn.ok'), false);
  f.state.onVerifyOutcome = () => { pinned.revision = 'changed-after-proof'; };
  assert.equal(await a.readVerifiedOutcome(winner.refs), null);
  f.state.onVerifyOutcome = null;
  pinned.revision = 'r3';
  assert.equal(await a.claimDelivery(winner.refs, 'result', 'vpn.ok'), false);
  pinned.revision = 'r1';
  assert.equal(await a.claimDeferredResult(winner.refs), 'vpn.ok');
  pinned.revision = 'changed-after-claim';
  assert.equal(await a.settleDelivery(winner.refs, 'result', 'sent', 'vpn.ok'), false);
  assert.equal(await a.settleDelivery(winner.refs, 'result', 'uncertain', 'vpn.ok'), false);
  pinned.revision = 'r1';
  assert.equal(await a.claimDeferredResult(winner.refs), null);
  assert.equal(await a.claimDelivery(winner.refs, 'result', 'vpn.ok'), false);
  assert.equal(await b.projectWork('guest', winner.refs.initiative), null);
  assert.deepEqual(await b.projectWork('owner', loser.refs.initiative), {
    initiative: loser.refs.initiative, operation: 'vpn.read', status: 'acknowledged',
  });
  assert.deepEqual(await a.projectWork('owner', winner.refs.initiative), {
    initiative: winner.refs.initiative, operation: 'vpn.read', status: 'complete', outcome: 'vpn.ok',
  });
  // Neither changing the loser's key nor reopening without a resolver releases a retry.
  f.actions.get(loser.refs.initiative).key = 'new-key';
  assert.equal(await b.reserveWork(loser.refs, 'vpn.read'), false);
  assert.equal(await f.open(loser.agent, 'h1', true).reserveWork(loser.refs, 'vpn.read'), false);
});

test('same key conflicts stay closed; distinct keys and homes do not deduplicate identical intent', async t => {
  const f = actionFixture(t);
  const first = await f.ready('a', 'one');
  assert.equal(await first.h.reserveWork(first.refs, 'vpn.read'), true);
  for (const field of ['target', 'revision']) {
    const { h, refs } = await f.ready('b', field);
    f.actions.get(refs.initiative)[field] = 'different';
    assert.equal(await h.reserveWork(refs, 'vpn.read'), false);
    assert.equal(await h.readWork(refs), null);
  }
  const distinct = await f.ready('b', 'other', 'h1', 'explicitly-distinct');
  assert.equal(await distinct.h.reserveWork(distinct.refs, 'vpn.read'), true);
  const remote = await f.ready('a', 'one', 'h2');
  assert.equal(await remote.h.reserveWork(remote.refs, 'vpn.read'), true);
  assert.equal(await remote.h.projectWork('owner', first.refs.initiative), null);
  assert.equal(await remote.h.readWork(first.refs), null);
  const rows = await first.h.listWork('owner');
  assert.equal(rows.length, 4);
  assert.doesNotMatch(JSON.stringify(rows), /private-|explicitly-distinct|request-|thread-|different/);
});

test('key is not a grant: deny spoofing, missing identity, proof failure and in-flight changes', async t => {
  const f = actionFixture(t);
  const { h, refs } = await f.ready('a', 'one');
  const action = f.actions.get(refs.initiative);
  assert.equal(await f.open('other').reserveWork(refs, 'vpn.read'), false);
  assert.equal(await h.reserveWork({ ...refs, key: action.key }, 'vpn.read'), false);
  assert.equal(await h.reserveWork(refs, 'vpn.read', action), false);
  assert.equal(await h.reserveWork(refs, 'vpn.write'), false);
  assert.equal(await h.reserveWork({ ...refs, audience: 'other' }, 'vpn.read'), false);
  for (const invalid of [undefined, {}, { ...action, key: 'bad key' }, { ...action, grant: true }]) {
    f.actions.set(refs.initiative, invalid);
    assert.equal(await h.reserveWork(refs, 'vpn.read'), false);
  }
  f.actions.set(refs.initiative, action);
  f.state.native = false;
  assert.equal(await h.reserveWork(refs, 'vpn.read'), false);
  f.state.native = true;
  f.state.onVerifyNative = () => { action.revision = 'r2'; };
  assert.equal(await h.reserveWork(refs, 'vpn.read'), false);
  f.state.onVerifyNative = () => { f.state.grant = false; };
  assert.equal(await h.reserveWork(refs, 'vpn.read'), false);
  f.state.onVerifyNative = null;
  f.state.grant = true;
  assert.equal(await h.readWork(refs), null);
  assert.equal(await h.reserveWork(refs, 'vpn.read'), true);
});

test('a previously opened per-origin writer cannot bypass keyed mode; no implicit backfill', async t => {
  const f = actionFixture(t);
  const legacy = f.open('a', 'h1', true);
  const { h, refs } = await f.ready('a', 'one');
  assert.equal(await legacy.reserveWork(refs, 'vpn.read'), false);
  assert.equal(await h.reserveWork(refs, 'vpn.read'), true);
  const old = fixture(t);
  const plain = old.open();
  const prior = { ...origin(), ...await plain.claimOrigin(origin()) };
  assert.equal(await plain.linkNative(prior, nativeRef()), true);
  assert.equal(await plain.claimDelivery(prior, 'ack'), true);
  assert.equal(await plain.settleDelivery(prior, 'ack', 'sent'), true);
  assert.equal(await plain.reserveWork(prior, 'vpn.read'), true);
  plain.close();
  const db = new DatabaseSync(old.path);
  t.after(() => db.close());
  assert.throws(() => initiativeHome({ home: old.home, db, ...old.callbacks(), resolveAction: () => null }),
    { code: 'ERR_INITIATIVE_ACTION_MODE' });
});

test('async action resolvers deny without leaking a rejection or consuming a claim', async t => {
  const f = actionFixture(t);
  const { h, refs } = await f.ready('a', 'one');
  const identity = f.actions.get(refs.initiative);
  const reject = async () => { throw new Error('synthetic-private-resolver-failure'); };
  for (const resolve of [() => Promise.resolve(identity), reject]) {
    f.actions.set(refs.initiative, resolve());
    assert.equal(await h.reserveWork(refs, 'vpn.read'), false);
    await new Promise(resolve => setImmediate(resolve)); // pass the unhandled rejection checkpoint
  }
  f.actions.set(refs.initiative, identity);
  assert.equal(await h.reserveWork(refs, 'vpn.read'), true);
  f.actions.set(refs.initiative, reject());
  assert.equal(await h.readWork(refs), null);
  await new Promise(resolve => setImmediate(resolve));
});
