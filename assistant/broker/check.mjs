import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { person, thingsStore } from '@earendil-works/pi-roam/v1/testing';
import { fixture } from './fixture.mjs';
import { cpSync } from 'node:fs';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';

let broker;
export async function assertArtifact(component, dir) {
  for (const { path, content } of component.files) {
    const bytes = Buffer.from(content, 'base64');
    assert.deepEqual(await readFile(join(dir, path)), bytes);
    if (path.startsWith('broker'))
      assert.doesNotMatch(
        bytes.toString(),
        /connect\.token|child_process|node:worker_threads|synthetic.test.peer|fake-/,
      );
  }
}
export async function cleanup() {
  await broker?.close();
}
async function ownerPage(browser) {
  const { cert, key, ca } = broker.client.owner;
  const previous = getCACertificates('default');
  // Playwright's client certificate transport is Node TLS. Trust only this
  // disposable issuer while constructing its exact-origin secure context.
  setDefaultCACertificates([ca.toString()]);
  let context;
  try {
    context = await browser.newContext({
      clientCertificates: [{ origin: broker.scope.approval, cert, key }],
    });
  } finally {
    setDefaultCACertificates(previous);
  }
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'usb',
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await cdp.send('WebAuthn.addCredential', { authenticatorId, credential: broker.virtual });
  return page;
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
    assert.equal(await app.getByText('One-time status check').count(), 0);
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
  broker = await fixture(binding);
  await broker.start();
  cpSync(broker.home, process.env.MANOLO_STATUS_DIR, { recursive: true });
  const independent = await ownerPage(page.context().browser());
  // Exercise the real handler before opening a server root. Stock test clients
  // issue sign-ins automatically, even for an otherwise unsigned principal.
  const { serveStatus } = await import(join(dir, 'broker-server.ts'));
  let unsigned;
  serveStatus({
    serve(contract, create) {
      if (contract === StatusOwner) unsigned = create({}, by, {}, { registry: () => ({}) });
    },
  });
  assert.throws(() => unsigned.review({ revokeOnly: false }, { principal: by }), /Status unavailable/);
  assert.throws(() => unsigned.review({ revokeOnly: true }, { principal: by }), /Status unavailable/);
  assert.throws(
    () => unsigned.decide({ review: 'unsigned', decision: 'intent' }, { principal: by }),
    /Status unavailable/,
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
  await app.getByText('One-time status check', { exact: true }).click();
  const button = (name) => app.getByRole('button', { name, exact: true }).click();
  // Start the first request with an actual scripted model through code mode.
  await app.locator('label select').selectOption({ label: 'Personal team · Assistant' });
  await app.getByLabel('Message').fill('Request a simulated health check.');
  await button('Send');
  const events = broker.events;
  for (let i = 0; i < 100 && !events().some((e) => e.event === 'requested'); i++)
    await new Promise((r) => setTimeout(r, 100));
  assert.ok(events().some((e) => e.event === 'requested'));
  await assert.rejects(async () =>
    (await foreign.get(StatusOwner, {}, ctx)).review({ revokeOnly: false }, ctx),
  );
  await button('Review status request');
  const review = await app.locator('pre').filter({ hasText: broker.scope.destination }).innerText();
  const { id } = JSON.parse(review);
  assert.match(review, new RegExp(agent.id));
  assert.equal((await bridge.execute({ id }, ctx)).status, 'denied');
  await assert.rejects(owner.decide({ review: review.replace('red', 'blue'), decision: 'intent' }, ctx));
  await button('Deny or revoke status');
  await app.getByText('Revoked', { exact: true }).waitFor();
  assert.equal((await bridge.execute({ id }, ctx)).status, 'denied');
  async function confirm() {
    const before = broker.calls.connect;
    await button('Prepare one-time approval');
    const link = app.getByRole('link', { name: 'Open independent approval' });
    const url = await link.getAttribute('href');
    const expected = await app.locator('pre').filter({ hasText: broker.scope.destination }).innerText();
    assert.equal(url, broker.scope.approval + '/#' + JSON.parse(expected).id);
    await independent.goto('about:blank');
    const response = await independent.goto(url);
    assert.equal(response.status(), 200);
    assert.equal(response.headers()['cache-control'], 'no-store');
    await independent
      .locator('#action')
      .filter({ hasText: broker.scope.destination })
      .waitFor({ timeout: 5000 });
    assert.equal(await independent.locator('#action').innerText(), expected);
    await independent.getByRole('button', { name: 'Approve once with passkey' }).click();
    await independent.getByText('Approved once', { exact: true }).waitFor({ timeout: 8000 });
    assert.equal(broker.calls.connect, before);
  }
  const suspended = await bridge.request({}, ctx);
  await button('Review status request');
  await confirm();
  await grid.setSettings({ frozen: true }, ctx);
  await assert.rejects(bridge.execute(suspended, ctx));
  await page.reload();
  await app.getByText('One-time status check', { exact: true }).click();
  await button('Find status to revoke');
  await button('Deny or revoke status');
  await app.getByText('Revoked', { exact: true }).waitFor();
  await grid.setSettings({ frozen: false }, ctx);
  assert.equal((await bridge.execute(suspended, ctx)).status, 'denied');
  const independentRevoke = await bridge.request({}, ctx);
  await button('Review status request');
  await confirm();
  await independent.goto('about:blank');
  await independent.goto(broker.scope.approval);
  await independent.getByRole('button', { name: 'Deny or revoke' }).click();
  await independent.getByText('Revoked', { exact: true }).waitFor();
  assert.equal((await bridge.execute(independentRevoke, ctx)).status, 'denied');
  const ticket = await bridge.request({}, ctx);
  await button('Review status request');
  await confirm();
  await assert.rejects(async () => (await sibling.get(StatusAgent, {}, ctx)).execute(ticket, ctx));
  assert.equal((await bridge.execute(ticket, ctx)).status, 'ok');
  assert.equal((await bridge.execute(ticket, ctx)).status, 'denied');
  assert.equal(events().filter((e) => e.event === 'consumed').length, 1);
  assert.doesNotMatch(JSON.stringify(events()) + (await app.innerText()), /fake-red-|op:\/\//);
  const outstanding = await bridge.request({}, ctx);
  await button('Review status request');
  await confirm();
  const homeText = await app.innerText();
  await store.setOwner({ person: by.person, owner: false }, ctx);
  await assert.rejects(bridge.execute(outstanding, ctx));
  await assert.rejects(owner.review({ revokeOnly: false }, ctx));
  // Both WhatsApp and Discord reserve the same permanent Channels tombstone
  // before worker sealing. Even an already-approved ticket is now unusable.
  await store.setOwner({ person: by.person, owner: true }, ctx);
  const { GrantStore } = await import(join(dir, 'coordination-store.ts'));
  await server.host.root(async (root) => {
    const grants = await root.get(GrantStore, {});
    await grants.excludeChannel({ session: agent.id, primary: lead.id, reserve: true, discord: 'fixture' }, root);
  }, ctx);
  await assert.rejects(bridge.execute(outstanding, ctx), /Private channel/);
  await assert.rejects(bridge.request({}, ctx), /Private channel/);
  const restored = await client.get(StatusOwner, {}, ctx);
  await assert.rejects(restored.review({ revokeOnly: false }, ctx), /Private channel/);
  const blocked = await restored.review({ revokeOnly: true }, ctx);
  assert.equal((await restored.decide({ review: blocked.review, decision: 'revoke' }, ctx)).status, 'revoked');
  assert.deepEqual(broker.calls, { connect: 1, target: 1, correct: true });
  assert.doesNotMatch(
    JSON.stringify(events()) + homeText + (await independent.locator('body').innerText()) + broker.logs,
    /sentinel-|connect\.token/,
  );
  await independent.context().close();
  console.log(
    'PASS scripted worker → Today rejection and approval → independent mTLS + UV → external synthetic status',
  );
}
