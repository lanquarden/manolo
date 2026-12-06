import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RELAY_ENV, workerEnv } from '../fixtures/admission.mjs';
import { workspaceChromium } from '../fixtures/workspace-chromium.mjs';
import { openTaskStore } from '../src/task-store.mjs';

// The built workspace, a real relay and a real worker, in one browser: the freshness slice's own acceptance gates, measured
// rather than argued.
//
//   - a healthy stream means **zero** routine list/count/Inbox GETs while the tab is idle, however often work changes;
//   - a committed external mutation is visible in **≤ 1 s**, in the badge and in a retained Inbox panel the owner is not
//     looking at;
//   - a receipt is confirmed in **≤ 250 ms**, and says "recorded";
//   - without a stream, the visible tab falls back to **5 s** Tasks / **10 s** Inbox-and-counts and a hidden tab reads
//     nothing - and the fallback stops once a healthy stream is back;
//   - a second tab is a second stream, and a backgrounded tab is not one.
//
// Everything is synthetic: one owner, one agent, three Tasks this test writes into a temporary ledger, and the repository's
// own fixtures. No owner data, no deployment, no credential that is not generated here.
//
// Opt-in, like the other built-export tests: `MANOLO_NEXT_WORKSPACE_DIR=web/out`.

const app = fileURLToPath(new URL('../', import.meta.url));
const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));
const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const builtDir = process.env.MANOLO_NEXT_WORKSPACE_DIR;
const agentId = 'primary';
const PASSWORD = 'p'.repeat(32);
const PRIMARY_TOKEN = 't'.repeat(32);
const basic = { authorization: `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}` };
const id = () => randomBytes(16).toString('hex');
const scopeOf = owner => createHash('sha256').update(JSON.stringify(['web-session', owner, agentId])).digest('hex');

// What each assertion counts. Every entry is a route class, never a URL with an id in it: the numbers below are the whole
// record this test keeps.
const ROUTE_CLASSES = [
  ['taskList', path => path === '/api/tasks' || path === '/api/agent-workspace/v2/tasks'],
  ['taskDetail', path => /^\/api\/tasks\/[0-9a-f]{32}$/.test(path)],
  ['counts', path => path === '/api/workspace/counts' || path === '/api/agent-workspace/v2/counts'],
  ['inbox', path => path === '/api/inbox'],
  ['events', path => path === '/api/workspace/events'],
];
const classify = url => {
  const path = new URL(url).pathname;
  const found = ROUTE_CLASSES.find(([, match]) => match(path));
  return found ? found[0] : undefined;
};
const countClasses = urls => {
  const counts = { taskList: 0, taskDetail: 0, counts: 0, inbox: 0, events: 0, other: 0 };
  for (const url of urls) counts[classify(url) ?? 'other'] += 1;
  return counts;
};

async function until(check, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail(`Timed out: ${label}`);
}

// Three Tasks in the shape the scheduler writes them: one running with an open question (so the Inbox has a card and the
// badge has a count), one queued (a list row that is not active work yet) and one scheduled far in the future (a count-neutral
// row that must never appear as "something to do").
function seedWorker(dir) {
  const store = openTaskStore(new DatabaseSync(join(dir, 'harness.sqlite')));
  const scope = scopeOf('owner');
  const base = { owner: 'owner', agent: agentId, scope, originTurnId: 'turn-origin', input: 'Synthetic work', finishRequired: false, now: 1_700_000_000_000 };
  // Creation order is claim order, so the two Tasks that need an execution are written first, each claimed before the next
  // exists; the rows that must stay queued or scheduled are written after them.
  const running = store.create({ ...base, title: 'Rake the leaves', key: 'seed-running' });
  const claimed = store.claim(Date.now());
  assert.equal(claimed.id, running.id);
  const submissionId = `submission-${running.id}`;
  store.recordAdmission({ taskId: running.id, executionId: claimed.execution_id, submissionId, now: Date.now() });
  const parked = store.park({
    taskId: running.id, executionId: claimed.execution_id, kind: 'question', title: 'Which bin day is it?',
    body: 'The calendar is ambiguous about Tuesday.', key: 'park-question', submissionId, now: Date.now(),
  });
  // A second Task with its own open question, for the receipt measurement: the page answers this one, so the timing is the
  // page's own POST and not a request the test made.
  const wash = store.create({ ...base, title: 'Wash the car', key: 'seed-wash' });
  const washClaim = store.claim(Date.now());
  assert.equal(washClaim.id, wash.id);
  const washSubmission = `submission-${wash.id}`;
  store.recordAdmission({ taskId: wash.id, executionId: washClaim.execution_id, submissionId: washSubmission, now: Date.now() });
  const washItem = store.park({
    taskId: wash.id, executionId: washClaim.execution_id, kind: 'question', title: 'Hose or bucket?',
    body: 'Both are in the shed.', key: 'park-wash', submissionId: washSubmission, now: Date.now(),
  });
  store.create({ ...base, title: 'Sort the recycling', key: 'seed-queued' });
  store.create({ ...base, title: 'Plan the spring planting', key: 'seed-scheduled', notBefore: 1_900_000_000_000 });
  store.db.close();
  return {
    taskId: running.id, itemId: parked.itemId, queuedTitle: 'Sort the recycling',
    receiptTaskId: wash.id, receiptItemId: washItem.itemId,
  };
}

function launchWorker(t, dir) {
  const child = spawn(process.execPath, [workerPath], {
    env: {
      MANOLO_DATA_DIR: dir, MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId, MANOLO_AGENT_TOKEN: PRIMARY_TOKEN,
      MANOLO_CODING_TOOLS: '0', PORT: '0',
      // No scheduler tick and no Inbox drain: this fixture's state changes only because the test changes it, so every
      // visible change in the run below is one the test made.
      MANOLO_INBOX_DRAIN_MS: '0', MANOLO_TASK_TICK_MS: '0',
      MANOLO_EVENTS_HEARTBEAT_MS: '500',
      ...workerEnv(['owner']),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return {
    logs: () => log,
    async url() {
      const port = await until(() => {
        assert.equal(child.exitCode, null, log);
        return /Manolo worker listening on (\d+)/.exec(log)?.[1];
      }, 'worker listener', 40_000);
      return `http://127.0.0.1:${port}`;
    },
  };
}

async function startRelay(t, workerUrl) {
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-freshness-browser-data-'));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const config = join(dataDir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: workerUrl, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } },
    routes: [], inbox: [],
  }));
  const child = spawn(process.execPath, [relayPath], {
    cwd: app, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0', MANOLO_WORK_SESSION_AGENT: 'primary',
      MANOLO_NEXT_WORKSPACE_DIR: builtDir,
      // The deployment's own rotation: a rotation is a baseline read by design, so a measurement window has to stay inside
      // one. Rotation and reconnect are proven deterministically in the stream and relay tests, and in the coordinator's
      // own unit test with an injected clock.
      MANOLO_EVENTS_HEARTBEAT_MS: '500', MANOLO_EVENTS_ROTATE_MS: '60000',
      PRIMARY_TOKEN, OWNER_PASSWORD: PASSWORD, PORT: '0', MANOLO_INTERNAL_PORT: '0',
    },
  });
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGKILL');
    await once(child, 'close');
  });
  let logs = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { logs += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { logs += chunk; });
  const base = await until(() => {
    assert.equal(child.exitCode, null, logs);
    const port = /web listening on .*:(\d+)/.exec(logs)?.[1];
    return port && `http://127.0.0.1:${port}`;
  }, 'the relay listener', 40_000);
  return { base, logs: () => logs };
}

test('the built workspace is driven by the stream, falls back without it, and is measured at every step', {
  timeout: 180_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-freshness-browser-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seeded = seedWorker(dir);
  const worker = launchWorker(t, dir);
  const { base } = await startRelay(t, await worker.url());

  const { command, run, requests, security, openTab, activate, requestsOf, sessionId } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: basic });
  const tabUrls = () => requests.map(entry => entry.url).filter(url => url.startsWith(base));

  // ---- The healthy tab: stream only, no routine reads, and a change from outside arrives inside a second.
  await command('Page.navigate', { url: `${base}/next-workspace/` });
  await until(() => run(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`), 'the workspace loaded');
  // The Tasks tab first: its list read is the one the mount makes, and the Inbox panel is opened once so it is retained
  // (the panel the trace found stale was one the owner had already looked at).
  await run(`document.querySelector('#tasks-tab').click()`);
  await until(() => run(`document.body.innerText.includes(${JSON.stringify(seeded.queuedTitle)})`), 'the queued Task row');
  await run(`document.querySelector('#inbox-tab').click()`);
  await until(() => run(`Boolean(document.querySelector('#inbox-panel [data-card^="task:"]'))`), 'the Inbox card');
  await run(`document.querySelector('#tasks-tab').click()`);
  await until(() => run(`document.querySelector('#tasks-panel') !== null`), 'back on Tasks');
  // Let the handshake settle (the ready frame's baseline read), then measure the idle window with nothing happening.
  await sleep(1_500);
  const idleFrom = requests.length;
  await sleep(4_000);
  const idle = countClasses(tabUrls().slice(idleFrom));
  assert.equal(idle.taskList, 0, `no idle Tasks list GET while the stream is healthy (${JSON.stringify(idle)})`);
  assert.equal(idle.taskDetail, 0, `no idle Task detail GET while nothing is selected (${JSON.stringify(idle)})`);
  assert.equal(idle.counts, 0, `no idle counts GET while the stream is healthy (${JSON.stringify(idle)})`);
  assert.equal(idle.inbox, 0, `no idle Inbox GET while the stream is healthy (${JSON.stringify(idle)})`);

  // An external mutation, made by this test and not by the page: the answer is recorded by the worker (the same process that
  // owns the ledger), so the invalidation must reach the tab and the tab must re-read.
  const questionBadge = `document.querySelector('#inbox-tab [data-badge="questions"] span')\?.textContent`;
  const badgeBefore = Number(await run(questionBadge));
  assert.ok(badgeBefore >= 1, `the rail shows an open question before the change (${badgeBefore})`);
  const before = requests.length;
  const started = Date.now();
  const posted = await fetch(`${base}/api/tasks/${seeded.taskId}/inbox/${seeded.itemId}/respond`, {
    method: 'POST', headers: { ...basic, 'content-type': 'application/json', 'x-manolo-request': '1' },
    body: JSON.stringify({ answer: 'Tuesday, the green one.' }),
  });
  assert.equal(posted.status, 200);
  const receiptAt = Date.now();
  const inboxRead = await until(() => {
    const after = requests.slice(before).map(entry => entry.url).filter(url => url.startsWith(base));
    return after.find(url => classify(url) === 'inbox');
  }, 'a stream-driven Inbox re-read', 3_000);
  const visibleAfter = Date.now();
  assert.ok(inboxRead, 'the Inbox was re-read because a commit said so');
  assert.ok(visibleAfter - receiptAt <= 1_000, `external change -> Inbox read in ${visibleAfter - receiptAt} ms (target <= 1000 ms)`);
  assert.ok(visibleAfter - started <= 1_000, `external change -> read in ${visibleAfter - started} ms including the POST`);
  // And the badge followed the same commit: the open-question count went from one to zero without a reload.
  await until(() => run(`Number(${questionBadge}) === ${badgeBefore - 1}`), 'the Inbox badge followed the commit', 3_000);

  // ---- The receipt: an answer sent from the page is confirmed as recorded inside a quarter second.
  const measured = await run(`(async () => {
    const card = document.querySelector('#inbox-panel [data-card="task:${seeded.receiptItemId}"]');
    if (!card) return { ok: false, why: 'no card' };
    if (!card.querySelector('details').open) card.querySelector('summary').click();
    const textarea = await new Promise(resolve => {
      const found = () => card.querySelector('textarea');
      if (found()) return resolve(found());
      const timer = setInterval(() => { if (found()) { clearInterval(timer); resolve(found()); } }, 10);
    });
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setValue.call(textarea, 'Take it to the green bin.');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    const status = () => [...document.querySelectorAll('#inbox-panel [role="status"]')]
      .map(node => node.textContent.trim()).filter(Boolean);
    const startedAt = performance.now();
    [...card.querySelectorAll('button')].find(button => button.textContent.trim() === 'Send answer').click();
    for (let attempt = 0; attempt < 400; attempt++) {
      if (status().some(text => /recorded/i.test(text))) {
        return { ok: true, ms: performance.now() - startedAt, text: status().join(' | ') };
      }
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    return { ok: false, why: status().join(' | ') };
  })()`);
  assert.ok(measured.ok, `the page's own answer was confirmed: ${measured.why ?? ''}`);
  assert.ok(measured.ms <= 250, `receipt -> confirmation in ${measured.ms} ms (target <= 250 ms)`);
  assert.match(measured.text, /recorded/i);
  // The same item's status is the ledger's: answered, and the Task is queued - not "running".
  const detail = await fetch(`${base}/api/tasks/${seeded.receiptTaskId}`, { headers: basic });
  assert.equal(detail.status, 200);
  const detailBody = await detail.json();
  const item = detailBody.task.items.find(entry => entry.id === seeded.receiptItemId);
  assert.equal(item?.status, 'answered');
  assert.equal(detailBody.task.status, 'queued');
  assert.equal(item?.deliveredAt, undefined, 'a queued Task has proved no delivery, and the page says so instead');

  // ---- Two tabs: each has its own stream, and a backgrounded tab has none.
  const second = await openTab();
  await second.command('Network.setExtraHTTPHeaders', { headers: basic });
  const secondFrom = second.sessionId ? requestsOf(second.sessionId).length : 0;
  await second.command('Page.navigate', { url: `${base}/next-workspace/` });
  await second.activate();
  await until(() => second.run(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`), 'the second tab loaded');
  await until(() => countClasses(requestsOf(second.sessionId).map(entry => entry.url)).events >= 1, 'the second tab opened its own stream', 8_000);
  await sleep(1_500);
  const secondIdle = countClasses(requestsOf(second.sessionId).slice(secondFrom).map(entry => entry.url));
  assert.equal(secondIdle.taskList, 0, `the second tab polls nothing either (${JSON.stringify(secondIdle)})`);
  assert.ok(secondIdle.events >= 1, 'the second tab opened its own stream');
  // A backgrounded tab is a hidden document. This browser has one window, so the lifecycle state is what a tab switch looks
  // like to the page: Chrome reports `hidden` for a backgrounded tab exactly as this does.
  await command('Page.setWebLifecycleState', { state: 'frozen' });
  await until(() => run(`document.visibilityState === 'hidden'`), 'the first tab is in the background', 5_000);
  const hiddenFrom = requestsOf(sessionId).length;
  await sleep(6_000);
  const firstWhileHidden = countClasses(requestsOf(sessionId).slice(hiddenFrom).map(entry => entry.url));
  assert.equal(firstWhileHidden.events, 0, `a hidden tab opens no stream (${JSON.stringify(firstWhileHidden)})`);
  assert.equal(firstWhileHidden.taskList, 0, `a hidden tab polls nothing (${JSON.stringify(firstWhileHidden)})`);
  assert.equal(firstWhileHidden.inbox, 0, `and no Inbox read either (${JSON.stringify(firstWhileHidden)})`);
  // This browser has one window and does not report a page visible again after a lifecycle freeze, so the foreground
  // catch-up is proven where it is real: a fresh page attaches and takes a baseline (the second tab above), and the
  // degraded tab below reattaches when its route comes back. What a frozen tab must not do - stream or poll - is above.

  // ---- Degraded: no stream at all. The visible tab polls at the design's cadence, a hidden one polls nothing, and the
  // fallback stops once a stream is healthy again.
  const blocked = await openTab();
  await blocked.command('Network.setExtraHTTPHeaders', { headers: basic });
  // The route is blocked before the page can open it, so the workspace starts in its fallback.
  await blocked.command('Network.setBlockedURLs', { urls: ['*/api/workspace/events*'] });
  await blocked.activate();
  await blocked.command('Page.navigate', { url: `${base}/next-workspace/` });
  await until(() => blocked.run(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`), 'the degraded tab loaded');
  const blockedUrls = () => requestsOf(blocked.sessionId).map(entry => entry.url);
  await blocked.run(`document.querySelector('#tasks-tab').click()`);
  // A settle window absorbs the mount read and the first fallback tick; the measurement window is the steady cadence.
  await sleep(2_500);
  const tasksFrom = blockedUrls().length;
  await sleep(11_000);
  const degradedTasks = countClasses(blockedUrls().slice(tasksFrom));
  assert.ok(degradedTasks.taskList >= 1, `the visible tab kept reading the Tasks list without a stream (${JSON.stringify(degradedTasks)})`);
  assert.ok(degradedTasks.taskList <= 4, `at the design's 5 s cadence, not faster (${JSON.stringify(degradedTasks)})`);
  assert.ok(degradedTasks.counts <= 3, `and the counts at theirs (${JSON.stringify(degradedTasks)})`);

  // The Inbox has a fallback of its own now - 10 s while the panel is shown - and no read while it is not.
  await blocked.run(`document.querySelector('#inbox-tab').click()`);
  await sleep(6_000);
  const inboxFrom = blockedUrls().length;
  await sleep(11_000);
  const degradedInbox = countClasses(blockedUrls().slice(inboxFrom));
  assert.ok(degradedInbox.inbox >= 1, `the shown Inbox polls at its fallback cadence (${JSON.stringify(degradedInbox)})`);
  assert.ok(degradedInbox.inbox <= 2, `and no faster than 10 s (${JSON.stringify(degradedInbox)})`);
  if (degradedInbox.taskList !== 0) assert.fail(`hidden list reads: ${JSON.stringify(requestsOf(blocked.sessionId).slice(inboxFrom).map(e => [new URL(e.url).pathname, e.at - Date.now()]))}`);

  // No routine list or Inbox read once the panels are behind another tab. (The rail's counts stay: the sidebar is on
  // screen whatever panel is shown, so they follow their own 10 s cadence.)
  await blocked.run(`document.querySelector('#dashboard-tab').click()`);
  // A read already in flight when the tab switched is not a read the hidden tab made; the settle window is longer than
  // either panel's cadence, so a timer that was already scheduled fires before the measurement starts.
  await sleep(6_500);
  const hiddenDegradedFrom = blockedUrls().length;
  await sleep(12_000);
  const hiddenDegraded = countClasses(blockedUrls().slice(hiddenDegradedFrom));
  if (hiddenDegraded.taskList !== 0) assert.fail(`hidden list reads: ${blockedUrls().slice(hiddenDegradedFrom).join(" | ")}`);
  assert.equal(hiddenDegraded.inbox, 0, `no hidden-tab Inbox read while degraded (${JSON.stringify(hiddenDegraded)})`);
  assert.ok(hiddenDegraded.counts <= 1, `the rail keeps its own slow cadence (${JSON.stringify(hiddenDegraded)})`);

  // Recovery: the block is lifted, the retry ladder finds the stream again, and the fallback ticks stop.
  await blocked.command('Network.setBlockedURLs', { urls: [] });
  await until(() => blockedUrls().slice(hiddenDegradedFrom).some(url => classify(url) === 'events'),
    'the degraded tab reattached once the route was reachable', 70_000);
  await blocked.run(`document.querySelector('#tasks-tab').click()`);
  await sleep(1_500);
  const recoveredFrom = blockedUrls().length;
  await sleep(11_000);
  const recovered = countClasses(blockedUrls().slice(recoveredFrom));
  // The measurement the run reports, in the shape the hand-off asks for: targets and what was measured beside them.
  t.diagnostic(JSON.stringify({
    fixture: 'built next export + real relay + real worker + headless Chrome',
    idleHealthy: idle,
    externalChangeMs: visibleAfter - receiptAt,
    receiptMs: measured.ms,
    degradedTasksPer11s: degradedTasks.taskList,
    degradedCountsPer11s: degradedTasks.counts,
    degradedInboxPer11s: degradedInbox.inbox,
    hiddenDegraded,
    recovered,
  }));
  assert.equal(recovered.taskList, 0, `the fallback stopped once a stream was healthy again (${JSON.stringify(recovered)})`);
  assert.equal(recovered.counts, 0, `and so did the counts poll (${JSON.stringify(recovered)})`);
  assert.equal(recovered.inbox, 0, `and the Inbox poll (${JSON.stringify(recovered)})`);

  // No CSP violation was caused by the stream or by anything it drove.
  assert.deepEqual(security, [], 'the workspace stayed inside its own policy');
});
