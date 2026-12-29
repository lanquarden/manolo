import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { person, thingsStore } from '@earendil-works/pi-roam/v1/testing';
import { provision } from './peer.mjs';

// A server-process reference in this disposable harness, not a string token,
// plugin path, environment switch, listener or worker-visible capability.
const slot = Symbol.for('manolo.synthetic.test.peer');
const shim = `export const enabled = true;
export const site = () => globalThis[Symbol.for('manolo.synthetic.test.peer')];\n`;
export function trialFile(path, bytes, trial) {
  if (path !== 'broker-site.ts') return bytes;
  assert.equal(
    bytes.toString().split('export const enabled = ')[1],
    'false;\nexport const site = (): undefined => undefined;\n',
  );
  return trial ? Buffer.from(shim) : bytes;
}
export async function assertArtifact(component, dir, trial) {
  for (const { path, content } of component.files) {
    assert.deepEqual(await readFile(join(dir, path)), trialFile(path, Buffer.from(content, 'base64'), trial));
    if (path.startsWith('broker'))
      assert.doesNotMatch(
        Buffer.from(content, 'base64').toString(),
        /child_process|process\.env|node:net|node:worker_threads|synthetic.test.peer|fake-/,
      );
  }
}
export async function cleanup() {
  await globalThis[slot]?.close();
  delete globalThis[slot];
}
export async function checkBroker({
  page,
  dir,
  server,
  client,
  by,
  app,
  ctx,
  lead,
  agent,
  thing,
  workspace,
  grid,
  temp,
  trial,
}) {
  const { StatusAgent, StatusOwner, signedOwner } = await import(join(dir, 'broker.ts'));
  // Test sign-ins attach a signIn to every person; cover the missing-sign-in case directly.
  assert.equal(signedOwner(by.person, by, by), false);
  assert.equal(signedOwner(by.person, by, { kind: 'server' }), false);
  const worker = await server.client({ kind: 'worker', session: agent.id }, ctx);
  if (!trial) {
    await assert.rejects(worker.get(StatusAgent, {}, ctx));
    await assert.rejects(client.get(StatusOwner, {}, ctx));
    assert.equal(await app.getByText('Synthetic status trial').count(), 0);
    console.log('PASS published broker inert');
    return;
  }
  const binding = {
    home: 'red',
    owner: by.person,
    project: workspace,
    grid: thing,
    session: agent.id,
    main: '1',
    generation: 'trial1',
    accountRef: 'broker-red-v1',
  };
  const dbDir = join(temp, 'broker');
  await mkdir(dbDir);
  const policy = { enabled: true, ttl: 30000, bindings: [{ home: 'red', accountRef: 'broker-red-v1' }] };
  globalThis[slot] = await provision(dbDir, binding, { policy });
  // Exercise the real handler before opening a server root. Stock test clients
  // issue sign-ins automatically, even for an otherwise unsigned principal.
  const { serveStatus } = await import(join(dir, 'broker-server.ts'));
  let unsigned;
  serveStatus({
    serve(contract, create) {
      if (contract === StatusOwner) unsigned = create({}, by, {}, { registry: () => ({}) });
    },
  });
  assert.throws(
    () => unsigned.review({ revokeOnly: false }, { principal: by }),
    /Synthetic status unavailable/,
  );
  assert.throws(
    () => unsigned.review({ revokeOnly: true }, { principal: by }),
    /Synthetic status unavailable/,
  );
  assert.throws(
    () => unsigned.decide({ review: 'unsigned', decision: 'approve' }, { principal: by }),
    /Synthetic status unavailable/,
  );
  const sibling = await server.client({ kind: 'worker', session: lead.id }, ctx);
  const other = await person(server, { name: 'Other owner' }, ctx);
  const store = await thingsStore(server.host, ctx);
  await store.setOwner({ person: other.person, owner: true }, ctx);
  const foreign = await server.client(other, ctx);
  const owner = await client.get(StatusOwner, {}, ctx);
  const bridge = await worker.get(StatusAgent, {}, ctx);
  await assert.rejects(worker.get(StatusOwner, {}, ctx));
  await assert.rejects(client.get(StatusAgent, {}, ctx));
  await assert.rejects(async () => (await sibling.get(StatusAgent, {}, ctx)).request({}, ctx));
  await assert.rejects(async () => bridge.request({ owner: by.person, home: 'blue' }, ctx));
  await app.getByText('Synthetic status trial', { exact: true }).click();
  const button = (name) => app.getByRole('button', { name, exact: true }).click();
  // Start the first request with an actual scripted model through code mode.
  await app.locator('label select').selectOption({ label: 'Personal team · Assistant' });
  await app.getByLabel('Message').fill('Request a simulated health check.');
  await button('Send');
  const db = new DatabaseSync(join(dbDir, 'ledger.sqlite'), { readOnly: true, timeout: 1000 });
  const events = () => db.prepare('SELECT * FROM audit ORDER BY seq').all();
  for (let i = 0; i < 100 && !events().some((e) => e.event === 'requested'); i++)
    await new Promise((r) => setTimeout(r, 100));
  assert.ok(events().some((e) => e.event === 'requested'));
  await assert.rejects(async () =>
    (await foreign.get(StatusOwner, {}, ctx)).review({ revokeOnly: false }, ctx),
  );
  await button('Review status request');
  const review = await app.locator('pre').filter({ hasText: 'https://status.invalid/v1/health' }).innerText();
  const { id } = JSON.parse(review);
  assert.match(review, new RegExp(agent.id));
  assert.equal((await bridge.execute({ id }, ctx)).status, 'denied');
  await assert.rejects(owner.decide({ review: review.replace('red', 'blue'), decision: 'approve' }, ctx));
  await button('Deny or revoke status');
  await app.getByText('Revoked', { exact: true }).waitFor();
  assert.equal((await bridge.execute({ id }, ctx)).status, 'denied');
  const suspended = await bridge.request({}, ctx);
  await button('Review status request');
  await button('Approve status once');
  await app.getByText('Approved once', { exact: true }).waitFor();
  await grid.setSettings({ frozen: true }, ctx);
  await assert.rejects(bridge.execute(suspended, ctx));
  await page.reload();
  await app.getByText('Synthetic status trial', { exact: true }).click();
  await button('Find status to revoke');
  await button('Deny or revoke status');
  await app.getByText('Revoked', { exact: true }).waitFor();
  await grid.setSettings({ frozen: false }, ctx);
  assert.equal((await bridge.execute(suspended, ctx)).status, 'denied');
  const ticket = await bridge.request({}, ctx);
  await button('Review status request');
  await button('Approve status once');
  await app.getByText('Approved once', { exact: true }).waitFor();
  await assert.rejects(async () => (await sibling.get(StatusAgent, {}, ctx)).execute(ticket, ctx));
  assert.equal((await bridge.execute(ticket, ctx)).status, 'ok');
  assert.equal((await bridge.execute(ticket, ctx)).status, 'denied');
  assert.equal(events().filter((e) => e.event === 'consumed').length, 1);
  assert.doesNotMatch(JSON.stringify(events()) + (await app.innerText()), /fake-red-|op:\/\//);
  const outstanding = await bridge.request({}, ctx);
  const snapshot = await owner.review({ revokeOnly: false }, ctx);
  await owner.decide({ review: snapshot.review, decision: 'approve' }, ctx);
  await store.setOwner({ person: by.person, owner: false }, ctx);
  await assert.rejects(bridge.execute(outstanding, ctx));
  await assert.rejects(owner.review({ revokeOnly: false }, ctx));
  db.close();
  console.log('PASS scripted worker → Today rejection and approval → one synthetic status');
}
