import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { controller } from './seat/controller.mjs';
import { trial } from './seat/trial.mjs';

test('drain once, reject stale leases, fail closed with outstanding work', async () => {
  const { owner, id, agent } = controller({ silence: 150 });
  const pending = agent('check');
  const { command } = owner(id, 'pulse');
  assert.equal(owner(id, 'take', 0).mode, 'draining');
  assert.equal(await agent('open'), 'denied');
  assert.equal(owner(id, 'ack', 0, command.key, 'yes').mode, 'private');
  assert.equal(await pending, 'denied');
  assert.equal(owner(id, 'return', 1).mode, 'agent');
  assert.equal(owner(id, 'take', 2).mode, 'private');
  assert.equal(owner(id, 'return', 1), null);
  assert.equal(owner(id, 'return', 3).mode, 'agent');
  const lost = agent('open');
  await sleep(250);
  assert.equal(await lost, 'denied');
  assert.equal(owner(id, 'pulse'), null);
});

test('Manolo gateway + two Chromium homes: private login, explicit return and stop', async t => {
  const run = await trial();
  t.after(run.close);
  const [a,b] = await Promise.all(['red','blue'].map(run.owner));
  const red = run.agent('red'), blue = run.agent('blue');
  assert.deepEqual(await Promise.all([red('open'), blue('open')]), ['opened', 'opened']);
  const post = (page, id) => page.evaluate(async seat => (await fetch('/seat/control', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify([seat, 'stop', 0, '', '']) })).status, id);
  assert.equal(await post(b, run.id('red')), 403);
  await a.click('#take');
  await a.getByText(/Only you/).waitFor();
  assert.equal(await b.locator('input').isDisabled(), true);
  const outbound = [];
  a.on('request', request => outbound.push(request.postData()?.includes('demo-only') ?? false));
  await a.fill('input', 'demo-only');
  await a.click('#login');
  await a.getByText('Signed in', { exact: true }).waitFor();
  for (const action of ['check','open','screenshot','trace','cookies','input','evaluate','https://example.com']) {
    assert.equal(await red(action), 'denied');
  }
  assert.equal(await blue('check'), 'signed-out');
  await sleep(250);
  assert.ok(outbound.length > 0);
  assert.ok(!outbound.includes(true));
  await a.click('#back');
  await a.getByText('Agent controls').waitFor();
  assert.deepEqual(await Promise.all([red('check'), red('open')]), ['signed-in','denied']);
  assert.equal(await red('cookies'), 'denied');
  await a.click('#stop');
  await a.getByText(/Stopped/).waitFor();
  await sleep(250);
  assert.equal(await red('check'), 'denied');
  run.revoke('blue');
  await b.getByText(/Stopped/).waitFor();
  assert.equal(await blue('check'), 'denied');
});

test('lost private tab never resumes; foreign network and duplicate viewer blocked', async t => {
  const run = await trial();
  t.after(run.close);
  const a = await run.owner('red');
  const agent = run.agent('red');
  assert.equal(await agent('open'), 'opened');
  await a.click('#take');
  await a.getByText(/Only you/).waitFor();
  assert.equal(await a.evaluate(() => fetch('https://outside.invalid/').then(() => true, () => false)), false);
  const duplicate = await run.owner('red');
  await duplicate.waitForURL('**/?app=pi.coding.app');
  assert.equal(await duplicate.locator('#take').count(), 0);
  await a.close();
  await sleep(5200);
  assert.equal(await agent('check'), 'denied');
});
