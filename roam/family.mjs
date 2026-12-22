// Disposable R1: desktop and phone, two stock servers. The browser never supplies a household identity.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright-core';
import { startHousehold } from './household/service.mjs';

assert.equal(process.cwd(), '/pilot');
assert.ok(Object.values(networkInterfaces()).flat().every(a => a.internal));
const members = { alice: randomUUID(), bob: randomUUID() };
const dates = ['2031-02-01', '2031-02-08', '2031-02-15'];
const service = await startHousehold({ file: '/tmp/house.sqlite', members, owner: 'alice' });
const servers = [];
const markers = [];
const demo = process.env.MANOLO_DEMO === 'yes';
let browser;

async function open(name, port, busy, viewport) {
  const dir = `/tmp/${name}`;
  const plugins = `${dir}/.config/pi/server/default/plugins`;
  cpSync('/pilot/home', `${plugins}/manolo-home`, { recursive: true });
  cpSync('/pilot/household/plugin', `${plugins}/household`, { recursive: true });
  mkdirSync(`${dir}/state`, { recursive: true });
  const title = randomUUID();
  markers.push(title);
  writeFileSync(`${dir}/member.json`, JSON.stringify({
    url: service.url, token: members[name], disclosure: { mode: 'free-dates' },
    calendar: { events: [{ title, date: busy, busy: true }] },
  }), { mode: 0o600 });
  const args = [
    '--unshare-user', '--unshare-pid', '--die-with-parent', '--uid', '0', '--gid', '0',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib', '/lib64', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
    '--ro-bind', '/etc', '/etc', '--ro-bind', '/pilot/node_modules', '/pilot/node_modules',
    '--bind', dir, '/home/person', '--bind', `${dir}/state`, '/manolo-home/state',
    '--ro-bind', `${dir}/member.json`, '/pilot-member.json',
    '--setenv', 'HOME', '/home/person', '--chdir', '/home/person',
  ];
  const child = spawn('bwrap', [...args, 'bash', '-c', `exec pi-roam server --port ${port} 2>&1`], { stdio: ['ignore', 'pipe', 'inherit'] });
  servers.push(child);
  const origin = `http://127.0.0.1:${port}`;
  const link = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`${name}: exited ${code} before sign-in`)));
    createInterface({ input: child.stdout }).on('line', line => {
      const url = line.match(/http:\/\/127\.0\.0\.1:\d+\/_pi-roam\/sign-in\/owner\/\S+/)?.[0];
      if (url?.startsWith(`${origin}/`)) resolve(url);
      else if (/error|failed/i.test(line) && !line.includes('sign-in')) console.error(line.slice(0, 250));
    });
  });
  const page = await browser.newPage({ viewport });
  page.setDefaultTimeout(15000);

  try {
    await page.goto(link);
    await page.waitForURL(`${origin}/`);
  } catch { throw new Error(`${name}: sign-in failed`); }
  await page.goto(`${origin}/?app=manolo.home.start`);
  const linkToList = page.locator('[data-home-link="household"]');
  await linkToList.waitFor();
  if (demo) return page;
  await linkToList.click();
  await page.getByLabel('Item', { exact: true }).waitFor();
  return page;
}

const click = (page, name) => page.getByRole('button', { name, exact: true }).click();
try {
  browser = await chromium.launch(demo
    ? { headless: false, executablePath: '/usr/lib/chromium/chromium', args: ['--ozone-platform=wayland'] }
    : { executablePath: process.env.CHROMIUM_BIN });
  const [a, b] = await Promise.all([
    open('alice', 8890, dates[0], { width: 1280, height: 900 }),
    open('bob', 8891, dates[2], { width: 390, height: 844 }),
  ]);
  if (demo) {
    console.log('Both homes ready. Alice: desktop. Bob: phone. Open Household in both.');
    console.log(`Try these dates: ${dates.join(', ')}. Close both windows to discard all data.`);
    await Promise.all([a, b].map(p => new Promise(resolve => p.once('close', resolve))));
  } else await exercise(a, b);
} finally {
  await browser?.close();
  for (const server of servers) server.kill();
  await service.close();
}

async function exercise(a, b) {
  await a.getByLabel('Item', { exact: true }).fill('Milk');
  await click(a, 'Add');
  await b.getByRole('checkbox', { name: 'Milk' }).click();
  await a.getByRole('checkbox', { name: 'Milk', checked: true }).waitFor();
  console.log('PASS two Home apps → shopping → phone check-off propagates without inference');

  await a.getByLabel('Weekend dates').fill(dates.join(', '));
  await click(a, 'New weekend request');
  await click(a, 'Share availability');
  await click(b, 'Share availability');
  for (const page of [a, b]) {
    await page.getByText('Status: shortlist').waitFor();
    for (const marker of [...markers, ...Object.values(members)]) {
      assert.ok(!(await page.locator('body').innerText()).includes(marker));
    }
  }
  await click(a, `Choose ${dates[1]}`);
  assert.equal(service.booking.effects().length, 0);
  service.booking.failNextReply();
  await click(a, `Approve booking ${dates[1]}`);
  await click(a, 'Reconcile booking');
  await b.getByText(`Booking: ${dates[1]} (reconciled)`).waitFor();
  assert.equal(service.booking.effects().length, 1);
  console.log('PASS two private contributions → one shared weekend → preference → separate approval → one reconciled receipt');
  await service.revoke('bob');
  await b.getByText('Access removed', { exact: true }).waitFor();
  assert.equal(await b.getByText(/reconciled/).count(), 0);
  console.log('PASS revocation clears the open phone view');
}
