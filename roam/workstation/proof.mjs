// W1: stock Roam 1.11.0 SSH workstation, non-Git documents, phone steering/stop, offline no-fallback.
// Run with roam/workstation/run.sh only. The outer bubblewrap isolates loopback, /tmp and all state.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { machines, login, origin } from '../engineering/sandbox.mjs';
import { serve } from '../engineering/provider.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const workPath = name => `/tmp/work/${name}`;
const readWork = name => readFileSync(workPath(name), 'utf8');
const hashWork = name => sha(readWork(name));
const waitFor = async (check, ms, label) => {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw Error(`timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
};
const send = async (page, text) => {
  const box = page.getByRole('textbox', { name: 'Message' });
  await box.fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
};
const textOf = message => typeof message.content === 'string'
  ? message.content
  : Array.isArray(message.content) ? message.content.map(part => part.text ?? '').join('') : '';

const lab = await machines();
const { target, home } = lab;
const sh = command => target.run('bash', '-ec', command).trim();
const b64 = text => Buffer.from(text, 'utf8').toString('base64');

const initialNotes = '# Project notes\n\n- [ ] Release checklist\n- [x] Initial draft\n';
const initialReadme = 'Disposable workstation documents. No Git repository lives here.\n';
sh(`cd /work && rm -rf .git && echo '${b64(initialNotes)}' | base64 -d > notes.md && echo '${b64(initialReadme)}' | base64 -d > readme.txt && test ! -e .git`);
home.run('bash', '-ec', 'mkdir -p /home/pilot/cluster && test ! -e /work');

let modelCalls = 0;
let offlineToolResult = '';
const provider = await serve(async (request, n) => {
  modelCalls = n;
  const users = [...request.messages].reverse().find(message => message.role === 'user');
  const prompt = users === undefined ? '' : textOf(users);
  const last = request.messages.at(-1);
  const toolResult = last?.role === 'tool';
  if (prompt.includes('WORKSTATION_INSPECT')) {
    if (!toolResult) return { command: 'pwd; test ! -e .git && echo NO_GIT; ls -la; cat notes.md; sha256sum notes.md readme.txt' };
    return { text: 'Inspected the non-Git workstation folder.' };
  }
  if (prompt.includes('WORKSTATION_EDIT')) {
    if (!toolResult) return { command: `set -e; test "$(pwd)" = /work; test ! -e .git; sed -i 's/- \\[ \\] Release checklist/- [x] Release checklist/' notes.md; printf '%s\\n' '- Mobile edit confirmed from phone.' >> notes.md; sha256sum notes.md; cat notes.md` };
    return { text: 'Updated notes.md on the workstation.' };
  }
  if (prompt.includes('WORKSTATION_LONG')) {
    if (!toolResult) return { command: "flock -n /work/stop.lock bash -c 'echo started > /work/stop-started; sleep 30; echo done > /work/stop-done'" };
    return { text: 'Unexpected completion of long command.' };
  }
  if (prompt.includes('WORKSTATION_OFFLINE')) {
    if (!toolResult) return { command: 'pwd; touch /work/offline-marker; touch /home/pilot/home-fallback; echo ran' };
    offlineToolResult = textOf(last);
    return { text: 'Workstation is unavailable; the offline command failed.' };
  }
  if (prompt.includes('CLUSTER_LOCAL')) {
    if (!toolResult) return { command: 'pwd; echo cluster-ok > cluster-marker; cat cluster-marker' };
    return { text: 'Cluster work completed on This device.' };
  }
  if (prompt.includes('WORKSTATION_RECOVERED')) {
    if (!toolResult) return { command: 'pwd; cat notes.md; sha256sum notes.md' };
    return { text: 'Workstation is reachable again.' };
  }
  return { text: `Unscripted prompt: ${prompt.slice(-160)}` };
});

function freshLink() {
  const out = home.run('pi-roam', 'start');
  const link = out.match(/http:\/\/127\.0\.0\.1:8890\/_pi-roam\/sign-in\/owner\/\S+/)?.[0];
  assert.ok(link, 'no owner sign-in link');
  return link;
}

let desktop, phone;
let sshd = lab.sshd;

const dump = async page => {
  if (page && !page.isClosed()) console.log((await page.locator('body').ariaSnapshot()).slice(-2200));
};

try {
  const desktopLogin = await login(lab.link, 'desktop');
  desktop = desktopLogin.page;
  await desktop.goto(`${origin}/?app=manolo.workstation.setup`);
  await desktop.getByLabel('Host key').fill(lab.hostKey);
  await desktop.getByRole('button', { name: 'Project', exact: true }).click();
  await desktop.waitForFunction(() => {
    const text = document.querySelector('#project')?.textContent ?? '';
    return text !== 'null' && text.includes('workspace');
  });
  const project = JSON.parse(await desktop.locator('#project').innerText());
  assert.ok(!project.error, project.error);
  await desktop.getByRole('button', { name: 'Workstation session', exact: true }).click();
  await desktop.waitForFunction(() => {
    const text = document.querySelector('#result')?.textContent ?? '';
    return text !== 'null' && text.includes('url');
  });
  const ws = JSON.parse(await desktop.locator('#result').innerText());
  assert.ok(!ws.error, ws.error);
  const wsUrl = new URL(ws.url, origin).href;
  await desktop.getByRole('button', { name: 'Cluster session', exact: true }).click();
  await desktop.waitForFunction(() => {
    const text = document.querySelector('#cluster')?.textContent ?? '';
    return text !== 'null' && text.includes('url');
  });
  const cluster = JSON.parse(await desktop.locator('#cluster').innerText());
  assert.ok(!cluster.error, cluster.error);
  const clusterUrl = new URL(cluster.url, origin).href;
  console.log('PASS stock SSH host, non-Git project and both sessions created');

  await desktop.goto(wsUrl);
  await desktop.getByRole('textbox', { name: 'Message' }).waitFor();
  await send(desktop, 'WORKSTATION_INSPECT: list the files in /work and confirm it is not a Git repository.');
  await desktop.getByText('Inspected the non-Git workstation folder.', { exact: false }).waitFor();
  const inputNotesHash = hashWork('notes.md');
  const inputReadmeHash = hashWork('readme.txt');
  assert.equal(sh('sha256sum /work/notes.md').split(/\s+/)[0], inputNotesHash);
  assert.equal(sh('sha256sum /work/readme.txt').split(/\s+/)[0], inputReadmeHash);
  sh('test ! -e /work/.git');
  home.run('bash', '-ec', 'test ! -e /work');
  console.log(`PASS desktop steered inspection on workstation; input notes=${inputNotesHash} readme=${inputReadmeHash}`);

  const phoneLogin = await login(freshLink(), 'phone');
  phone = phoneLogin.page;
  await phone.goto(wsUrl);
  await phone.getByText('Inspected the non-Git workstation folder.', { exact: false }).waitFor();
  await send(phone, 'WORKSTATION_EDIT: mark the release checklist done in notes.md and append a mobile confirmation line.');
  await phone.getByText('Updated notes.md on the workstation.', { exact: false }).waitFor();
  await desktop.getByText('Updated notes.md on the workstation.', { exact: false }).waitFor();

  const outputNotesHash = hashWork('notes.md');
  assert.notEqual(outputNotesHash, inputNotesHash);
  assert.equal(sh('sha256sum /work/notes.md').split(/\s+/)[0], outputNotesHash);
  const notes = readWork('notes.md');
  assert.match(notes, /- \[x\] Release checklist/);
  assert.match(notes, /Mobile edit confirmed from phone\./);
  assert.equal(hashWork('readme.txt'), inputReadmeHash);
  sh('test ! -e /work/.git');
  home.run('bash', '-ec', 'test ! -e /work && test ! -e /home/pilot/home-fallback');
  console.log(`PASS phone steered same session; workstation document edited; output notes=${outputNotesHash}`);

  await phone.getByRole('button', { name: 'Add a view' }).click();
  await phone.getByRole('dialog').getByRole('button', { name: 'Files', exact: true }).click();
  await phone.locator('[data-files-entry="notes.md"]').waitFor();
  await phone.locator('[data-files-entry="notes.md"]').click();
  await phone.locator('[data-files-file="/work/notes.md"]').waitFor();
  await phone.locator('[data-files-file="/work/notes.md"]').getByText('Mobile edit confirmed from phone.', { exact: false }).waitFor();
  console.log('PASS phone inspected the edited document in stock Files');
  await phone.getByRole('tab', { name: 'Chat' }).click();

  await send(phone, 'WORKSTATION_LONG: start the long-running wait command.');
  await waitFor(() => existsSync(workPath('stop-started')), 15000, 'stop-started marker');
  assert.throws(() => sh('flock -n /work/stop.lock true'), 'long command must hold the workstation lock');
  await phone.locator('[data-composer-stop]').waitFor();
  await phone.locator('[data-composer-stop]').click();
  await waitFor(() => {
    try { sh('flock -n /work/stop.lock true'); return true; } catch { return false; }
  }, 10000, 'workstation lock released after Stop');
  await phone.locator('[data-composer-stop]').waitFor({ state: 'hidden' });
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(existsSync(workPath('stop-done')), false, 'stopped command must not finish on the workstation');
  console.log('PASS phone Stop visibly stopped the run and the workstation process lock was released');

  // Take the workstation offline by killing its sshd (and all connections in its PID namespace).
  sshd.kill('SIGKILL');
  await waitFor(() => {
    try { home.run('bash', '-ec', '{ exec 3<>/dev/tcp/127.0.0.1/2222; } 2>/dev/null'); return false; } catch { return true; }
  }, 5000, 'sshd port closed');
  const beforeOfflineCalls = modelCalls;
  await send(phone, 'WORKSTATION_OFFLINE: attempt to write an offline marker.');
  await phone.getByText('Workstation is unavailable; the offline command failed.', { exact: false }).waitFor({ timeout: 20000 });
  const offlineBody = await phone.locator('body').innerText();
  assert.match(offlineBody, /1 failed/, 'workstation failure must be visible in the session');
  assert.match(offlineToolResult, /Connection refused|failed with exit code|ssh/i, 'workstation tool must report the SSH failure');
  assert.equal(existsSync(workPath('offline-marker')), false, 'offline workstation must not receive a command');
  home.run('bash', '-ec', 'test ! -e /home/pilot/home-fallback && test ! -e /work');
  console.log(`PASS offline workstation visibly failed with no fallback to home shell (model calls before=${beforeOfflineCalls} after=${modelCalls})`);

  // Cluster work on This device continues while the workstation is offline.
  await desktop.goto(clusterUrl);
  await desktop.getByRole('textbox', { name: 'Message' }).waitFor();
  await send(desktop, 'CLUSTER_LOCAL: answer with cluster marker.');
  await desktop.getByText('Cluster work completed on This device.', { exact: false }).waitFor();
  home.run('bash', '-ec', 'test -n "$(find /home/pilot -name cluster-marker -type f)"');
  sh('test -z "$(find /home /tmp -name cluster-marker -type f 2>/dev/null)"');
  console.log('PASS synthetic liveness control on This device only (NOT proof of remote cluster engineering) continued while the workstation was offline');

  // Reconnect the workstation and verify work can proceed again.
  sshd = lab.startSshd();
  await waitFor(() => {
    try { home.run('bash', '-ec', '{ exec 3<>/dev/tcp/127.0.0.1/2222; } 2>/dev/null'); return true; } catch { return false; }
  }, 5000, 'sshd port open');
  await send(phone, 'WORKSTATION_RECOVERED: list files after reconnection.');
  await phone.getByText('Workstation is reachable again.', { exact: false }).waitFor({ timeout: 20000 });
  assert.equal(hashWork('notes.md'), outputNotesHash);
  assert.equal(existsSync(workPath('stop-done')), false);
  assert.equal(existsSync(workPath('offline-marker')), false);
  console.log('PASS workstation reconnected and resumed work after offline');
} catch (error) {
  await dump(phone);
  await dump(desktop);
  throw error;
} finally {
  for (const page of [phone, desktop]) await page?.context().browser().close().catch(() => {});
  sshd.kill();
  lab.close();
  provider.close();
}
