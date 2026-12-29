import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withTicks, Workspace } from '@earendil-works/pi-roam/v1';
import { AgentConversation, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import { callAnswer, person, testModelProvider, thingsStore } from '@earendil-works/pi-roam/v1/testing';

export async function checkCoordination({
  dir,
  server,
  client,
  by,
  app,
  page,
  ctx,
  lead,
  analyst,
  thing,
  grid,
  root,
  temp,
  shared,
}) {
  const { Coordination, GridBridge } = await import(join(dir, 'coordination.ts'));
  const { GridKind } = await import(join(dir, 'contract.ts'));
  const { workspace } = await root.makeWorkspace(
    { kind: 'pi.coding.project', name: 'Second project', input: { folder: temp, private: true } },
    ctx,
  );
  async function destination(workspace) {
    const place = withTicks(await client.get(Workspace, { workspace }, ctx), 'make');
    const { thing: target } = await place.makeThing(
      { kind: GridKind.name, name: 'Remote team', input: {} },
      ctx,
    );
    const dest = withTicks(await client.get(GridKind.contract, { thing: target, workspace }, ctx), 'edit');
    const provider = await testModelProvider(
      server,
      { workspace, by, script: ['Remote result', 'Next request'] },
      ctx,
    );
    const { id: operator } = await dest.addAgent(
      { name: 'Operator', operator: true, model: { provider, model: 'faux-1', thinking: 'off' } },
      ctx,
    );
    return { target, operator, dest };
  }
  const { target, operator, dest } = await destination(workspace);
  const owner = await client.get(Coordination, {}, ctx);
  const grant = { source: thing, agent: lead.id, target, operator, delegate: false, remove: false };
  const guest = await server.client(await person(server, { name: 'Guest' }, ctx), ctx);
  await assert.rejects(guest.get(Coordination, {}, ctx));
  await assert.rejects(client.get(GridBridge, {}, ctx));
  const invalid = await destination(shared.workspace);
  await assert.rejects(owner.setGrant({ ...grant, target: invalid.target, operator: invalid.operator }, ctx));
  await assert.rejects(owner.setGrant({ ...grant, target: thing, operator: analyst.id }, ctx));
  const worker = await server.client({ kind: 'worker', session: lead.id }, ctx);
  const sibling = await server.client({ kind: 'worker', session: analyst.id }, ctx);
  const bridge = await worker.get(GridBridge, {}, ctx);
  const other = await sibling.get(GridBridge, {}, ctx);
  await assert.rejects(worker.get(Coordination, {}, ctx));
  assert.deepEqual(await bridge.list({}, ctx), []);
  const lookup = { grid: target };
  const ticket = { ...lookup, request: 'example' };
  const work = { ...ticket, task: 'Report the count' };
  await assert.rejects(bridge.inspect(lookup, ctx));
  await app.getByText('Cross-grid grants', { exact: true }).click();
  async function save(delegate) {
    await app.getByLabel('Source agent').selectOption({ label: 'Home team · Lead' });
    await app.getByLabel('Target operator').selectOption({ label: 'Remote team · Operator' });
    const box = app.getByLabel('Allow delegation');
    assert.equal(await box.isChecked(), false);
    if (delegate) await box.check();
    await app.getByRole('button', { name: 'Save grant' }).click();
    await app.getByText(delegate ? 'Read + delegate' : 'Read only', { exact: true }).waitFor();
  }
  await save(false);
  assert.deepEqual(await bridge.list({}, ctx), [
    { grid: target, name: 'Remote team', project: 'Second project', operator: 'Operator', delegate: false },
  ]);
  await assert.rejects(other.inspect(lookup, ctx));
  const status = await bridge.inspect(lookup, ctx);
  assert.equal(status.agents[0].name, 'Operator');
  assert.equal(status.openTasks, 0);
  assert.equal(status.limited, false);
  await assert.rejects(bridge.delegate(work, ctx));
  await assert.rejects(bridge.track(ticket, ctx));
  const store = await thingsStore(server.host, ctx);
  await store.setPrivate({ workspace, private: false }, ctx);
  await assert.rejects(bridge.inspect(lookup, ctx));
  await store.setPrivate({ workspace, private: true }, ctx);
  await save(true);
  await page.reload();
  await app.getByText('Cross-grid grants', { exact: true }).click();
  await app.getByText('Read + delegate', { exact: true }).waitFor();
  await dest.setSettings({ frozen: true }, ctx);
  await assert.rejects(bridge.delegate(work, ctx));
  await dest.setSettings({ frozen: false }, ctx);
  await grid.setSettings({ frozen: true }, ctx);
  assert.deepEqual(await bridge.list({}, ctx), []);
  await grid.setSettings({ frozen: false }, ctx);
  await grid.setSettings({ hourly: 1 }, ctx);
  await assert.rejects(bridge.delegate(work, ctx));
  await app.getByText('Delegation paused (hourly cap)', { exact: true }).waitFor();
  await grid.setSettings({ hourly: 0 }, ctx);
  assert.equal((await bridge.track(ticket, ctx)).state, 'unknown');
  const attempts = await Promise.all([bridge.delegate(work, ctx), bridge.delegate(work, ctx)]);
  assert.deepEqual(
    attempts.map((r) => r.state),
    ['accepted', 'accepted'],
  );
  let result;
  for (let n = 0; n < 100; n++) {
    result = await bridge.track(ticket, ctx);
    if (result.state === 'answered') break;
    await delay(100);
  }
  assert.equal(result.answer, 'Remote result');
  assert.equal((await bridge.delegate(work, ctx)).state, 'accepted');
  assert.equal((await bridge.track(ticket, ctx)).answer, 'Remote result');
  const feed = withTicks(
    await client.get(AgentConversation, { session: operator, conversation: ROOT_MAIN }, ctx),
    'read',
  );
  const history = await feed.entries({ order: 'descending', limit: 20 }, ctx);
  assert.equal(
    history.items.filter((entry) => JSON.stringify(entry.model ?? []).includes('Report the count')).length,
    1,
  );
  await dest.updateAgent({ id: operator, operator: false }, ctx);
  await assert.rejects(bridge.track(ticket, ctx));
  await app.getByRole('button', { name: 'Revoke' }).click();
  await app.getByText('No grants', { exact: true }).waitFor();
  await dest.updateAgent({ id: operator, operator: true }, ctx);
  await assert.rejects(bridge.inspect(lookup, ctx));
  await owner.setGrant({ ...grant, delegate: true }, ctx);
  assert.equal((await bridge.track(ticket, ctx)).state, 'unknown');
  await owner.setGrant({ ...grant, remove: true }, ctx);
  const alt = await person(server, { name: 'Other owner' }, ctx);
  await store.setOwner({ person: alt.person, owner: true }, ctx);
  const altClient = await server.client(alt, ctx);
  const altCoord = await altClient.get(Coordination, {}, ctx);
  await altCoord.setGrant(grant, ctx);
  await assert.rejects(owner.setGrant(grant, ctx), /Another owner/);
  await store.setOwner({ person: alt.person, owner: false }, ctx);
  assert.deepEqual(await bridge.list({}, ctx), []);
  await owner.setGrant(grant, ctx);
  assert.equal((await bridge.list({}, ctx)).length, 1);
  await owner.setGrant({ ...grant, remove: true }, ctx);
  // A real worker on a daemon turn must discover and execute the packaged tools,
  // not just satisfy the test client's RPC contract.
  const code = `const [remote] = await tools.manolo__kurowire__grid__list_grids({});
    const {agents} = await tools.manolo__kurowire__grid__inspect_grid({grid:remote.grid});
    if (agents[0].name !== 'Operator') throw Error('missing target');
    return await tools.manolo__kurowire__grid__delegate_to_grid({grid:remote.grid,request:'daemon',task:'Remote check'});`;
  const source = (await client.get(Workspace, { workspace: lead.id }, ctx)).info.value.parent;
  const provider = await testModelProvider(
    server,
    { workspace: source, by, name: 'Coordinator', script: [callAnswer('codemode', { code }), 'Done'] },
    ctx,
  );
  const coordinator = await grid.addAgent(
    { name: 'Coordinator', model: { provider, model: 'faux-1', thinking: 'off' } },
    ctx,
  );
  await owner.setGrant({ ...grant, agent: coordinator.id, delegate: true }, ctx);
  const daemon = await grid.putDaemon(
    {
      name: 'Review',
      to: coordinator.id,
      prompt: 'Check linked projects',
      rule: { kind: 'every', minutes: 60 },
    },
    ctx,
  );
  await grid.runDaemon({ id: daemon.id }, ctx);
  const watcher = await server.client({ kind: 'worker', session: coordinator.id }, ctx);
  const watch = await watcher.get(GridBridge, {}, ctx);
  for (let n = 0; n < 150; n++) {
    result = await watch.track({ ...lookup, request: 'daemon' }, ctx);
    if (result.state === 'answered') break;
    await delay(100);
  }
  assert.equal(result.answer, 'Next request');
  const first = await destination(workspace);
  await dest.updateAgent({ id: operator, name: 'Lead · Operator' }, ctx);
  const place = withTicks(await client.get(Workspace, { workspace }, ctx), 'rename');
  await place.renameThing({ thing: first.target, name: 'Remote team · Lead' }, ctx);
  await app.getByLabel('Source agent').selectOption({ label: 'Home team · Lead' });
  const picker = app.getByLabel('Target operator');
  for (const id of [first.operator, operator]) {
    await picker.selectOption({ label: `Remote team · Lead · Operator (${id.slice(-8)})` });
    assert.ok((await picker.inputValue()).endsWith(id));
  }
  console.log('PASS daemon → live worker tools → authorized operator');
  console.log(
    'PASS cross-project grants, owner and worker boundaries, freeze, delegated reply, demotion, revocation',
  );
}
