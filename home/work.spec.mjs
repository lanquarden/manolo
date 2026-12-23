import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkValue } from '@earendil-works/pi-roam/v1';
import { admitOwner, Http } from '@earendil-works/pi-roam/v1/server';
import { Home, HomeApp, HomeView } from './plugin/contract.ts';
import server from './plugin/server.ts';
import { home } from './plugin/work.ts';

const project = { workspace: 'place', session: 'session', machine: 'ssh', folder: '/work', base: 'a'.repeat(40) };
const final = { state: 'idle', answers: [{ author: { kind: 'person', person: 'owner' }, text: 'Change done.', at: 123 }] };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'home-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['state', 'evidence']) mkdirSync(join(dir, name));
  const configure = config => writeFileSync(join(dir, 'project.json'), JSON.stringify(config));
  const options = { dir, owner: 'owner', observe: async session => {
    assert.equal(session, project.session);
    return final;
  } };
  const call = async (action, changes) => {
    const result = await home({ ...options, ...changes }, action);
    assert.equal(checkValue(HomeView, result), undefined);
    return result;
  };
  const keep = async () => {
    const { status, project, checkpoint } = await call();
    assert.equal(status, 'ready');
    return { op: 'keep', revision: project.revision, checkpoint };
  };
  return { dir, call, configure, keep };
}
const answer = ({ taskId, offer }) => ({ op: 'answer', taskId, offer, approve: true });
const offline = { observe: async () => { throw Error('unreachable'); } };

test('stock facet registers owner-only, rejects unsigned requests; household needs no engineering files', async t => {
  assert.equal(HomeApp, 'manolo.home.start');
  let registered, probe;
  server.setup({ serve: (contract, factory, options) => {
    assert.equal(contract, Home);
    assert.equal(options.admit, admitOwner);
    registered = factory({}, {}, {}, { registry: () => ({}) });
  } }, { contribute: (contract, { routes }) => {
    assert.equal(contract, Http);
    probe = routes['GET /__manolo/health/manolo.home'];
  } });
  assert.deepEqual(await probe.handler(), { kind: 'json', value: { ok: true } });
  assert.throws(() => registered.read({ principal: { kind: 'person' } }), /Sign in/);
  const { call, configure, keep } = fixture(t);
  assert.equal((await call()).status, 'unconfigured');
  configure(project);
  assert.equal((await call(undefined, offline)).status, 'blocked');
  for (const observation of [{ state: 'idle', answers: [] }, final]) {
    assert.equal((await call(undefined, { owner: 'other', observe: async () => observation })).status, 'blocked');
  }
  assert.equal((await call(undefined, { observe: async () => ({ state: 'working', answers: [] }) })).status, 'working');
  const request = await keep();
  configure({ ...project, machine: 'different' });
  assert.equal((await call(request)).status, 'blocked');
  assert.equal((await call()).taskId, '');
});

test('real process loss after park, decision and effect: fresh process reads one immutable receipt', async t => {
  const { dir, call, configure, keep } = fixture(t);
  configure(project);
  const request = await keep();
  function crash(point, action) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import {home} from ${JSON.stringify(new URL('./plugin/work.ts', import.meta.url).href)};
      await home({dir:${JSON.stringify(dir)},owner:'owner',observe:async()=>(${JSON.stringify(final)}),
        afterCommit: stage => { if (stage === '${point}') process.exit(77); }}, ${JSON.stringify(action)});
    `]);
    assert.equal(child.status, 77, child.stderr.toString());
  }
  assert.equal((await call(request, offline)).status, 'blocked');
  assert.equal((await call()).taskId, '');
  crash('park', request);
  configure({ ...project, session: 'another', machine: 'elsewhere' });
  const parked = await call();
  assert.equal(parked.status, 'waiting');
  assert.equal(parked.project.machine, project.machine);
  assert.deepEqual(await call(request), parked);
  assert.equal((await call(answer(parked), { owner: 'other' })).taskId, '');
  for (const patch of [{ action: 'other operation' }, { id: 'other' }, { expiresAt: 1 }]) {
    assert.equal((await call({ ...answer(parked), offer: { ...parked.offer, ...patch } })).status, 'blocked');
  }
  assert.deepEqual(await call(), parked);
  crash('decision', answer(parked));
  assert.equal((await call(undefined, offline)).status, 'blocked');
  const drift = { ...final, answers: [{ ...final.answers[0], at: 124 }] };
  assert.equal((await call(undefined, { observe: async () => drift })).status, 'blocked');
  crash('effect');
  const done = await call(undefined, offline);
  assert.equal(done.status, 'finished');
  assert.ok(done.receipt);
  assert.deepEqual(await call(answer(parked)), done);
  assert.equal((await call({ ...answer(parked), approve: false })).status, 'blocked');
  assert.deepEqual(await call(), done);
  const evidence = { taskId: done.taskId, base: project.base, commit: 'b'.repeat(40), verdict: 'no_go', checks: 'verdict:fail:verdict_no_go', draft: '', nextAllowedAction: 'address_review_findings' };
  for (const patch of [{ taskId: 'other' }, { base: 'other' }, { checks: false }, { nextAllowedAction: undefined }, {}]) {
    writeFileSync(join(dir, 'evidence', done.taskId + '.json'), JSON.stringify({ ...evidence, ...patch }));
    const view = await call();
    assert.deepEqual(view.evidence, Object.keys(patch).length ? done.evidence : evidence);
    assert.equal(view.receipt, done.receipt);
  }
});

test('concurrent approvals and reads produce a single effect', async t => {
  const { call, configure, keep } = fixture(t);
  configure(project);
  const decision = answer(await call(await keep()));
  const [first, second] = await Promise.all([call(decision), call(decision)]);
  assert.equal(first.status, 'working');
  assert.deepEqual(first, second);
  const [left, right] = await Promise.all([call(), call()]);
  assert.ok(left.receipt);
  assert.equal(left.receipt, right.receipt);
});

test('expired offers cannot progress; cancellation during wait and in-flight verification wins', async t => {
  for (const stage of ['expired', 'waiting', 'working', 'rejected']) {
    const { call, configure, keep } = fixture(t);
    configure(project);
    const waiting = await call(await keep());
    const cancel = { op: 'cancel', taskId: waiting.taskId };
    if (stage === 'expired') {
      assert.equal((await call(answer(waiting), { now: () => waiting.offer.expiresAt })).status, 'blocked');
    } else if (stage === 'working') {
      assert.equal((await call(answer(waiting))).status, 'working');
      const pending = Promise.withResolvers();
      const running = call(undefined, { observe: () => pending.promise });
      assert.equal((await call(cancel, offline)).status, 'cancelled');
      pending.resolve(final);
      assert.equal((await running).status, 'cancelled');
    } else if (stage === 'rejected') {
      assert.equal((await call({ ...answer(waiting), approve: false })).status, 'cancelled');
    }
    assert.equal((await call(cancel, offline)).status, 'cancelled');
    await call(answer(waiting));
    const view = await call();
    assert.equal(view.status, 'cancelled');
    assert.equal(view.receipt, '');
  }
});
