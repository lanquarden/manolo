// Run with run.sh only. All identities, sign-ins, databases and browsing state die with the sandbox.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright-core';
import { startHousehold } from './household.mjs';

assert.equal(process.cwd(), '/pilot');
assert.ok(Object.values(networkInterfaces()).flat().every(address => address.internal));
const members = { alice: randomUUID(), bob: randomUUID() };
const file = '/tmp/household.sqlite';
const app = '/?app=manolo.household.shopping';
const children = [];
const markers = [];

// Keep one isolated loopback network, but give each stock server only its own files and PID namespace.
function home(name, port, url) {
  const dir = `/tmp/${name}`;
  mkdirSync(dir, { mode: 0o700 });
  cpSync('/pilot/plugin', `${dir}/.config/pi/server/default/plugins/shopping`, { recursive: true });
  writeFileSync(`${dir}/member.json`, JSON.stringify({ url, token: members[name] }), { mode: 0o600 });
  for (const kind of ['chat', 'file', 'memory', 'tool']) {
    const marker = randomUUID();
    markers.push(marker);
    writeFileSync(`${dir}/${name}-${kind}`, marker);
  }
  const args = ['--unshare-user', '--uid', '0', '--gid', '0', '--unshare-pid', '--die-with-parent',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib', '/lib64', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
    ...['passwd', 'group', 'hosts'].flatMap(f => ['--ro-bind', `/etc/${f}`, `/etc/${f}`]),
    '--ro-bind', '/pilot/node_modules', '/pilot/node_modules', '--bind', dir, '/home/pilot',
    '--ro-bind', `${dir}/member.json`, '/pilot-member.json', '--setenv', 'HOME', '/home/pilot',
    '--chdir', '/home/pilot'];
  const run = (...cmd) => execFileSync('bwrap', [...args, ...cmd], { encoding: 'utf8' });
  const noWorkers = () => assert.ok(/workers\s+none/.test(run('pi-roam', 'status')), `${name}: expected no workers`);
  return { name, port, run, noWorkers, stop: () => run('pi-roam', 'stop'), start: async () => {
    // Never print the one-use URL, or include it in Playwright error messages.
    const child = spawn('bwrap', [...args, 'bash', '-c', `exec pi-roam server --port ${port} 2>&1`],
      { stdio: ['ignore', 'pipe', 'inherit'] });
    children.push(child);
    const lines = createInterface({ input: child.stdout });
    const ready = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', () => reject(new Error(`${name}: Roam exited before login`)));
      lines.on('line', line => {
        const link = line.match(/http:\/\/127\.0\.0\.1:\d+\/_pi-roam\/sign-in\/owner\/\S+/)?.[0];
        if (link && new URL(link).port === String(port)) resolve(link);
      });
    });
    return ready;
  } };
}

async function openList(context, port, link) {
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  if (link) {
    try {
      await page.goto(link);
      await page.waitForURL(`http://127.0.0.1:${port}/`);
    } catch { throw new Error('Roam owner sign-in failed'); }
  }
  await page.goto(`http://127.0.0.1:${port}${app}`);
  const input = page.getByLabel('Item', { exact: true });
  await input.waitFor();
  return { page,
    async add(text) {
      await input.fill(text);
      await page.getByRole('button', { name: 'Add', exact: true }).click();
    },
    item: name => page.getByRole('checkbox', { name, exact: true }),
  };
}

let service = await startHousehold({ file, members });
let browser;
try {
  const { url } = service;
  const alice = home('alice', 8890, url);
  const bob = home('bob', 8891, url);
  for (const [me, peer] of [[alice, bob], [bob, alice]]) {
    me.run('bash', '-ec', `for k in chat file memory tool; do
      test -s ${me.name}-$k && test ! -e ${peer.name}-$k || exit 1
    done; test ! -e /tmp/${peer.name} && test ! -e /tmp/household.sqlite && test ! -e /pilot/proof.mjs || exit 1`);
  }
  const [aLink, bLink] = await Promise.all([alice.start(), bob.start()]);
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN });
  const aContext = await browser.newContext();
  const phone = { viewport: { width: 390, height: 844 } };
  const bContext = await browser.newContext(phone);
  const [a, b] = await Promise.all([openList(aContext, alice.port, aLink), openList(bContext, bob.port, bLink)]);
  for (const [context, peer] of [[aContext, bob], [bContext, alice]]) {
    const other = await context.newPage();
    await other.goto(`http://127.0.0.1:${peer.port}${app}`);
    await other.getByText('Signed out', { exact: true }).waitFor({ timeout: 8000 });
    await other.close();
  }
  console.log('PASS separate owner sign-ins and private mounts; both peer origins require sign-in');

  await a.add('Milk');
  await b.item('Milk').click();
  await a.page.getByRole('checkbox', { name: 'Milk', checked: true }).waitFor();
  console.log('PASS desktop add → phone-sized view checks → desktop updates without a reload');

  await bContext.close();
  bob.noWorkers();
  bob.stop();
  await assert.rejects(fetch(`http://127.0.0.1:${bob.port}/`), error => error.cause?.code === 'ECONNREFUSED');
  await a.add('Rice');
  await a.item('Rice').waitFor();
  await service.close();
  const reconnecting = a.page.getByText('Reconnecting…', { exact: true });
  await reconnecting.waitFor();
  service = await startHousehold({ file, members, port: Number(new URL(url).port) });
  await reconnecting.waitFor({ state: 'hidden' });
  const back = await openList(await browser.newContext(phone), bob.port, await bob.start());
  await back.item('Rice').waitFor();
  assert.ok(await back.item('Milk').isChecked());
  await back.add('Tea');
  await a.item('Tea').waitFor();
  console.log('PASS offline home and fresh browser catch up after service restart; active peer sees subsequent edits');

  const request = (member, body) => fetch(`${url}/list`, {
    method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${members[member]}`, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const snapshot = await (await request('alice')).json();
  assert.equal(snapshot.items.length, 3);
  for (const surface of [JSON.stringify(snapshot), await a.page.locator('body').innerText(), await back.page.locator('body').innerText()]) {
    for (const value of [...markers, ...Object.values(members)]) assert.ok(!surface.includes(value), 'unexpected private data');
  }
  const queued = { op: 'add', id: randomUUID(), text: 'Queued', revision: snapshot.revision };
  await service.revoke('bob');
  assert.equal((await request('bob', queued)).status, 403);
  assert.equal((await request('bob')).status, 403);
  await back.page.getByText('Access removed', { exact: true }).waitFor();
  assert.equal(await back.item('Tea').count(), 0);
  assert.deepEqual(await (await request('alice')).json(), snapshot);
  console.log('PASS revocation denies queued write and fresh read, clears the open view');
  alice.noWorkers();
  bob.noWorkers();
  console.log('PASS no model provider configured, no external network, no workers at end');
} finally {
  await browser?.close();
  for (const child of children) child.kill();
  await service.close();
}
