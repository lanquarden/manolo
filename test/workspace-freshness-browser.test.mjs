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

// The built workspace, a real relay and a real worker, in one browser: the freshness slice's acceptance gates, measured
// rather than argued.
//
//   - a healthy stream means **zero** routine list/count/Inbox/detail GETs over a **60 s** window;
//   - a committed external mutation is rendered in **≤ 1 s p95 and ≤ 2 s max** over 26 samples across the Tasks list, the
//     Inbox card and the selected detail - the *rendered* element, never just the request the page issued;
//   - a receipt is confirmed in the rail and on its card in **≤ 250 ms**;
//   - a first slice's selected running detail still polls at ≤ 1 s, measured;
//   - a retained panel that is not shown is **marked, not read**, and reads once on entry;
//   - without a stream the visible tab falls back to **5 s** Tasks / **10 s** Inbox-and-counts, a hidden tab reads nothing,
//     and the fallback stops once a healthy stream is back;
//   - a second tab is a second stream, and a backgrounded tab is not one;
//   - a draining relay ends the stream and the tab degrades instead of going silent or reloading.
//
// Everything is synthetic: one owner, one agent, a temporary ledger this test seeds, and the repository's own fixtures. No
// owner data, no deployment, no credential that is not generated here.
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

// How many external mutations each surface is measured over. The design asks for many samples rather than one, and the
// pooled set below is deliberately larger than 20 so a p95 means something.
const TASK_SAMPLES = 10;
const INBOX_ANSWERS = 7;
const INBOX_CANCELS = 7;
const DETAIL_SAMPLES = 2;
// The healthy idle window. Long enough that a rotation (set to 180 s here) cannot land inside it, so what it measures is
// the steady state rather than a planned close.
const IDLE_WINDOW_MS = 60_000;

// What each assertion counts. Every entry is a route class, never a URL with an id in it: the numbers below are the whole
// record this test keeps.
const ROUTE_CLASSES = [
  ['taskList', path => path === '/api/tasks' || path === '/api/agent-workspace/v2/tasks'],
  ['taskDetail', path => /^\/api\/tasks\/[0-9a-f]{32}$/.test(path)],
  ['counts', path => path === '/api/workspace/counts' || path === '/api/agent-workspace/v2/counts'],
  ['inbox', path => path === '/api/inbox'],
  ['events', path => path === '/api/workspace/events'],
  ['respond', path => /^\/api\/(tasks\/[0-9a-f]{32}\/inbox\/[0-9a-f]{32}\/respond|inbox\/questions\/[0-9a-f]{32}\/respond)$/.test(path)],
  ['cancel', path => /^\/api\/tasks\/[0-9a-f]{32}\/cancel$/.test(path)],
];
const classify = url => {
  const path = new URL(url).pathname;
  const found = ROUTE_CLASSES.find(([, match]) => match(path));
  return found ? found[0] : undefined;
};
const countClasses = urls => {
  const counts = { taskList: 0, taskDetail: 0, counts: 0, inbox: 0, events: 0, respond: 0, cancel: 0, other: 0 };
  for (const url of urls) counts[classify(url) ?? 'other'] += 1;
  return counts;
};
const percentile = (values, fraction) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[at];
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

// One running Task (claimed, admitted, never parked) and one waiting Task holding the owner's open item. Every sample below
// is one of these two kinds, because those are the transitions the feed exists for: a Task reaching a terminal state from
// outside the page, and an Inbox card the owner is looking at while somebody else resolves it.
function seedWorker(dir) {
  const store = openTaskStore(new DatabaseSync(join(dir, 'harness.sqlite')));
  const scope = scopeOf('owner');
  const base = {
    owner: 'owner', agent: agentId, scope, originTurnId: 'turn-origin', input: 'Synthetic work',
    finishRequired: false, now: 1_700_000_000_000,
  };
  const running = (title, key) => {
    const task = store.create({ ...base, title, key });
    const claimed = store.claim(Date.now());
    assert.equal(claimed.id, task.id, 'the seed claims the row it just created');
    const submissionId = `submission-${task.id}`;
    store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId, now: Date.now() });
    return { taskId: task.id, executionId: claimed.execution_id, submissionId };
  };
  const parked = (title, key, kind) => {
    const claim = running(title, key);
    const item = store.park({
      taskId: claim.taskId, executionId: claim.executionId, kind, title,
      body: `The synthetic body of “${title}”.`, key: `${key}-park`, submissionId: claim.submissionId, now: Date.now(),
    });
    return { ...claim, itemId: item.itemId };
  };

  // The Tasks-list samples: a running Task each, so cancelling it from outside the page removes a rendered row.
  const runningSamples = Array.from({ length: TASK_SAMPLES }, (_, index) =>
    running(`Running sample ${String(index + 1).padStart(2, '0')}`, `running-sample-${index}`));
  // The selected-detail samples: two more, one of which is left on screen.
  const detailSamples = Array.from({ length: DETAIL_SAMPLES }, (_, index) =>
    running(`Detail sample ${index + 1}`, `detail-sample-${index}`));
  // The Inbox samples: open items of both kinds, one per answer and one per cancel.
  const answerSamples = Array.from({ length: INBOX_ANSWERS }, (_, index) =>
    parked(`Answer me ${index + 1}`, `answer-sample-${index}`, 'question'));
  const cancelSamples = Array.from({ length: INBOX_CANCELS }, (_, index) =>
    parked(`Cancel me ${index + 1}`, `cancel-sample-${index}`, 'report'));
  // The receipt: the page answers this one itself, so the timing is the page's own POST and not a request this test made.
  const receipt = parked('Hose or bucket?', 'seed-receipt', 'question');
  // Two more gestures, so "one POST per receipt" is a rule and not one lucky click: a decline from the Inbox, and an answer
  // typed into the **Tasks detail's** own form (the second surface that answers the same item route).
  const declineProbe = parked('Which night is the recycling?', 'seed-decline', 'question');
  const detailProbe = parked('Answer from the detail', 'seed-detail-answer', 'question');
  // One more, for the retained-panel probe: a card the owner is not looking at when it closes.
  const hiddenProbe = parked('Behind another tab', 'seed-hidden', 'question');
  // A queued Task (a list row that is not active work) and a scheduled one (a count-neutral row nobody may be told about).
  store.create({ ...base, title: 'Sort the recycling', key: 'seed-queued' });
  store.create({ ...base, title: 'Plan the spring planting', key: 'seed-scheduled', notBefore: 1_900_000_000_000 });
  store.db.close();
  return {
    runningSamples, detailSamples, answerSamples, cancelSamples, receipt, declineProbe, detailProbe, hiddenProbe,
    queuedTitle: 'Sort the recycling', taskId: runningSamples[0].taskId,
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
      // The worker's own rotation is the relay's too: 180 s, far outside the 60 s idle window, so the window measures the
      // steady state and not a planned close. The cost of one rotation is asserted deterministically in the coordinator and
      // relay tests, where a fake clock owns the millisecond.
      MANOLO_EVENTS_ROTATE_MS: '180000',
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
    child,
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
      // A rotation is a baseline read by design, so a measurement window has to stay inside one: 180 s here, far longer than
      // the 60 s idle window. Rotation and reconnect are proven deterministically in the stream and relay tests and in the
      // coordinator's own unit test with an injected clock; this fixture measures the steady state.
      MANOLO_EVENTS_HEARTBEAT_MS: '500', MANOLO_EVENTS_ROTATE_MS: '180000',
      PRIMARY_TOKEN, OWNER_PASSWORD: PASSWORD, PORT: '0', MANOLO_INTERNAL_PORT: '0',
    },
  });
  let logs = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { logs += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { logs += chunk; });
  const base = await until(() => {
    assert.equal(child.exitCode, null, logs);
    const port = /web listening on .*:(\d+)/.exec(logs)?.[1];
    return port && `http://127.0.0.1:${port}`;
  }, 'the relay listener', 40_000);
  // Registered here rather than only at the drain below: a run that fails before it reaches the drain must still take this
  // process down, or the pipe it shares with the test holds the test file open and a failure looks like a hang.
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  return { base, logs: () => logs, child };
}

test('the built workspace is stream-driven, measured at every target, and degrades without it', {
  timeout: 600_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-freshness-browser-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seeded = seedWorker(dir);
  const worker = launchWorker(t, dir);
  const workerUrl = await worker.url();
  const relay = await startRelay(t, workerUrl);
  const { base } = relay;

  const { command, run, requests, security, openTab, requestsOf, sessionId } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: basic });
  const tabUrls = () => requests.map(entry => entry.url).filter(url => url.startsWith(base));
  const postsOf = entries => entries.filter(entry => entry.method === 'POST');

  // The page-side stopwatch: one evaluate that polls a rendered condition and answers the instant it held, on the same
  // system clock Node reads. The condition is asserted false before it starts, so a match cannot be a stale truth.
  const renderWatch = async (condition, label, timeoutMs = 8_000) => {
    assert.equal(await run(`Boolean(${condition})`), false, `${label}: the condition must not already hold`);
    const started = Date.now();
    const matchedAt = await run(`(async () => {
      const deadline = Date.now() + ${timeoutMs};
      while (Date.now() < deadline) {
        if (${condition}) return Date.now();
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      return 0;
    })()`);
    assert.ok(matchedAt > 0, `${label}: the condition never held (${timeoutMs} ms)`);
    return { matchedAt, issue: started };
  };

  // ---- The healthy tab: the stream, and nothing else.
  await command('Page.navigate', { url: `${base}/next-workspace/` });
  await until(() => run(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`), 'the workspace loaded');
  await run(`document.querySelector('#tasks-tab').click()`);
  await until(() => run(`document.body.innerText.includes(${JSON.stringify(seeded.queuedTitle)})`), 'the queued Task row');
  // The Inbox is opened once so its panel is retained for the rest of the run: the panel the trace found stale was one the
  // owner had already looked at.
  await run(`document.querySelector('#inbox-tab').click()`);
  await until(() => run(`Boolean(document.querySelector('#inbox-panel [data-card^="task:"]'))`), 'an Inbox card');
  await run(`document.querySelector('#tasks-tab').click()`);
  // The start of a page is not the steady state: the panels make their mount reads, and the handshake makes its own baseline
  // read once the relay's upstream has said `ready`. The window opens only once the tab has been quiet for 2.5 s, so what it
  // measures is the idle stream rather than the load.
  const quietOn = async (lengthOf, quietMs = 2_500, timeout = 30_000) => {
    const deadline = Date.now() + timeout;
    let seen = lengthOf();
    let since = Date.now();
    while (Date.now() < deadline) {
      await sleep(100);
      if (lengthOf() !== seen) {
        seen = lengthOf();
        since = Date.now();
      } else if (Date.now() - since >= quietMs) return true;
    }
    assert.fail('the tab never went quiet enough to measure its idle state');
  };
  const quiet = () => quietOn(() => requests.length);
  await quiet();
  // The coordinator says which state it is in, so "the stream was healthy for the whole window" is a fact the test reads
  // rather than one it assumes.
  const freshnessState = `document.querySelector('.workspace-shell')?.dataset.freshness`;
  assert.equal(await run(freshnessState), 'live', 'the tab reported a healthy stream before the idle window');
  const idleFrom = requests.length;
  await sleep(IDLE_WINDOW_MS);
  assert.equal(await run(freshnessState), 'live', 'and it was still healthy at the end of the window');
  const idle = countClasses(tabUrls().slice(idleFrom));
  assert.equal(idle.taskList, 0, `no idle Tasks list GET while the stream is healthy (${JSON.stringify(idle)})`);
  assert.equal(idle.taskDetail, 0, `no idle Task detail GET while nothing is selected (${JSON.stringify(idle)})`);
  assert.equal(idle.counts, 0, `no idle counts GET while the stream is healthy (${JSON.stringify(idle)})`);
  assert.equal(idle.inbox, 0, 'no idle Inbox GET while the stream is healthy, even though it is retained and shown before');
  assert.equal(idle.events, 0, 'and no rotation or reconnect inside the window either');
  t.diagnostic('checkpoint idle ' + JSON.stringify(idle));

  // ---- External mutations, sampled. The Tasks tab is shown: each cancel moves a rendered row out of Active and into
  // History, and lowers the rail's running badge - the page is never told what the row was called.
  const latencies = [];
  const badgeLatencies = [];
  const runningBadge = `document.querySelector('#tasks-tab [data-badge=\"running\"] span').textContent`;
  const movedToHistory = title => `(() => {
    const active = document.querySelector('[aria-label=\"Active tasks\"]');
    const history = document.querySelector('[aria-label=\"Task history\"]');
    if (!active || !history) return false;
    return !active.innerText.includes(${JSON.stringify(title)}) && history.innerText.includes(${JSON.stringify(title)});
  })()`;
  for (const [index, sample] of seeded.runningSamples.entries()) {
    const title = `Running sample ${String(index + 1).padStart(2, '0')}`;
    const badgeBefore = Number(await run(runningBadge));
    const listWatch = renderWatch(movedToHistory(title), `the row “${title}” moved to History`);
    const badgeWatch = renderWatch(`Number(${runningBadge}) === ${badgeBefore - 1}`, 'the running badge fell');
    const cancelled = await fetch(`${base}/api/tasks/${sample.taskId}/cancel`, {
      method: 'POST', headers: { ...basic, 'content-type': 'application/json', 'x-manolo-request': '1' }, body: '{}',
    });
    assert.equal(cancelled.status, 200);
    const commitAt = Date.now();
    const list = await listWatch;
    const badge = await badgeWatch;
    latencies.push({ surface: 'tasks-list', ms: list.matchedAt - commitAt });
    badgeLatencies.push({ surface: 'running-badge', ms: badge.matchedAt - commitAt });
  }

  t.diagnostic('checkpoint tasks samples ' + latencies.length);
  // ---- The receipt: an answer sent from the page is confirmed in the rail, on the card, and in words, inside a quarter of a
  // second. The status line is the rendered confirmation; the badge and the card are the surfaces the trace found stale.
  await run(`document.querySelector('#inbox-tab').click()`);
  await until(() => run(`Boolean(document.querySelector('#inbox-panel [data-card="task:${seeded.receipt.itemId}"]'))`),
    'the receipt card is on screen');
  const receiptBefore = requestsOf(sessionId).length;
  const questionBadge = `document.querySelector('#inbox-tab [data-badge="questions"] span').textContent`;
  const badgeAtStart = Number(await run(questionBadge));
  const measured = await run(`(async () => {
    const card = document.querySelector('#inbox-panel [data-card="task:${seeded.receipt.itemId}"]');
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
    const badge = () => Number(document.querySelector('#inbox-tab [data-badge="questions"] span').textContent);
    const cardGone = () => !document.querySelector('#inbox-panel [data-card="task:${seeded.receipt.itemId}"]');
    // The two legs of the receipt are measured separately: the round trip the POST takes, and the render that follows the
    // POST *completing*. The second is the one the target is about ("receipt -> confirmation"), and it is taken from the
    // browser's own record of when the response ended (PerformanceResourceTiming.responseEnd, the same timeline as
    // performance.now()) rather than from the click, so a slow POST cannot flatter it. Resource timing is used instead of
    // wrapping window.fetch because the page's transport is its own module: the browser's timeline is the one thing that
    // cannot be bypassed.
    const startedAt = performance.now();
    const button = [...card.querySelectorAll('button')].find(node => node.textContent.trim() === 'Send answer');
    button.click();
    // The same gesture a second time, in the same tick: the guard is synchronous (a ref), not a re-render, so a second click
    // before React can disable the button must still produce exactly one POST.
    button.click();
    let words = 0;
    let cardState = 0;
    let rail = 0;
    for (let attempt = 0; attempt < 500; attempt++) {
      if (!words && status().some(text => /recorded/i.test(text))) words = performance.now() - startedAt;
      if (!rail && badge() === ${badgeAtStart} - 1) rail = performance.now() - startedAt;
      if (!cardState && cardGone()) cardState = performance.now() - startedAt;
      if (words && rail && cardState) break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    // The POST's own entry, waited for rather than assumed: the words can render in the microtask that resolves the fetch.
    let postedAt = 0;
    for (let attempt = 0; attempt < 200 && !postedAt; attempt++) {
      const entry = performance.getEntriesByType('resource')
        .filter(entry => entry.name.includes('/respond') && entry.initiatorType === 'fetch')
        .at(-1);
      if (entry) postedAt = entry.responseEnd;
      else await new Promise(resolve => setTimeout(resolve, 5));
    }
    return {
      ok: words > 0 && postedAt > 0, words, rail, cardState, postedAt, startedAt,
      afterPost: postedAt > 0 ? words + startedAt - postedAt : -1,
      roundTrip: postedAt > 0 ? postedAt - startedAt : -1,
      text: status().join(' | '),
    };
  })()`);
  assert.ok(measured.ok, `the page's own answer was confirmed in words: ${measured.text ?? ''}`);
  assert.match(measured.text, /recorded/i);
  // The rendered confirmation, measured from the POST completing: this is the receipt -> render leg, and it is wall-clock
  // (browser timers and a loopback relay), not a deterministic quantity.
  assert.ok(measured.afterPost >= 0, 'the POST completed before the confirmation was measured');
  assert.ok(measured.afterPost <= 250,
    `receipt POST completion -> “recorded” in ${Math.round(measured.afterPost)} ms (target <= 250 ms)`);
  assert.ok(measured.rail > 0, 'the rail badge followed the receipt');
  assert.ok(measured.cardState > 0, 'the card left the open list in the same breath');
  // Exactly one POST left the page for that answer, though the button was clicked twice: a receipt is never retried behind the
  // owner's back and never doubled by a second click that lands before the re-render.
  const receiptPosts = postsOf(requestsOf(sessionId).slice(receiptBefore)).filter(entry => classify(entry.url) === 'respond');
  assert.equal(receiptPosts.length, 1, `exactly one answer POST left the page (${receiptPosts.length})`);
  const receiptLedger = await fetch(`${base}/api/tasks/${seeded.receipt.taskId}`, { headers: basic }).then(response => response.json());
  const receiptItem = receiptLedger.task.items.find(entry => entry.id === seeded.receipt.itemId);
  assert.equal(receiptItem?.status, 'answered');
  assert.equal(receiptItem?.deliveredAt, undefined, 'a queued Task has proved no delivery, and the page says so instead');
  await run(`document.querySelector('#tasks-tab').click()`);
  await sleep(500);
  await run(`document.querySelector('#inbox-tab').click()`);
  await sleep(500);

  // ---- Both kinds of item, both surfaces, one POST each. A decline from the Inbox: the receipt's own wording, and exactly one
  // request, even though the button is clicked twice in the same tick.
  const declineBefore = requestsOf(sessionId).length;
  const declined = await run(`(async () => {
    const card = document.querySelector('#inbox-panel [data-card="task:${seeded.declineProbe.itemId}"]');
    if (!card) return { ok: false, why: 'no card' };
    if (!card.querySelector('details').open) card.querySelector('summary').click();
    const button = await new Promise(resolve => {
      const found = () => [...card.querySelectorAll('button')].find(node => node.textContent.trim() === 'Decline');
      if (found()) return resolve(found());
      const timer = setInterval(() => { if (found()) { clearInterval(timer); resolve(found()); } }, 10);
    });
    button.click();
    button.click();
    const deadline = performance.now() + 5_000;
    let text = '';
    while (performance.now() < deadline) {
      text = [...document.querySelectorAll('#inbox-panel [role="status"]')]
        .map(node => node.textContent.trim()).filter(Boolean).join(' | ');
      if (/decline recorded/i.test(text)) return { ok: true, text };
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    return { ok: false, text };
  })()`);
  assert.ok(declined.ok, `the decline was confirmed in words: ${declined.text}`);
  await sleep(500);
  const declinePosts = postsOf(requestsOf(sessionId).slice(declineBefore)).filter(entry => classify(entry.url) === 'respond');
  assert.equal(declinePosts.length, 1, `exactly one decline POST left the page (${declinePosts.length})`);
  const declineLedger = await fetch(`${base}/api/tasks/${seeded.declineProbe.taskId}`, { headers: basic }).then(response => response.json());
  assert.equal(declineLedger.task.items.find(entry => entry.id === seeded.declineProbe.itemId)?.status, 'declined',
    'and the ledger recorded a decline, not an empty answer');

  // The **Tasks detail's** own form answers the same item through the same route: the second surface, one POST, and the
  // receipt's wording again - and its button is clicked twice in one tick for the same reason.
  await run(`document.querySelector('#tasks-tab').click()`);
  await until(() => run(`document.body.innerText.includes('Answer from the detail')`), 'the detail probe row');
  await run(`(() => {
    const row = [...document.querySelectorAll('#tasks-panel button')].find(node => node.textContent.includes('Answer from the detail'));
    row.click();
    return true;
  })()`);
  await until(() => run(`Boolean(document.querySelector('#tasks-panel textarea'))`), 'the detail\'s answer form');
  const detailBeforePosts = requestsOf(sessionId).length;
  const detailAnswered = await run(`(async () => {
    const form = document.querySelector('#tasks-panel form');
    const textarea = form.querySelector('textarea');
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setValue.call(textarea, 'Second bin, then the first.');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    const button = [...form.querySelectorAll('button')].find(node => node.textContent.trim() === 'Send answer');
    button.click();
    button.click();
    const deadline = performance.now() + 5_000;
    let text = '';
    while (performance.now() < deadline) {
      text = [...document.querySelectorAll('#tasks-panel [role="status"]')]
        .map(node => node.textContent.trim()).filter(Boolean).join(' | ');
      if (/answer recorded/i.test(text)) return { ok: true, text };
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    return { ok: false, text };
  })()`);
  assert.ok(detailAnswered.ok, `the detail's answer was confirmed in words: ${detailAnswered.text}`);
  await sleep(500);
  const detailPosts = postsOf(requestsOf(sessionId).slice(detailBeforePosts)).filter(entry => classify(entry.url) === 'respond');
  assert.equal(detailPosts.length, 1, `exactly one answer POST left the Tasks detail (${detailPosts.length})`);
  const detailLedger = await fetch(`${base}/api/tasks/${seeded.detailProbe.taskId}`, { headers: basic }).then(response => response.json());
  assert.equal(detailLedger.task.items.find(entry => entry.id === seeded.detailProbe.itemId)?.status, 'answered');
  // Back to the list, so the Inbox samples below start from the tab they expect.
  await run(`(() => { const back = [...document.querySelectorAll('#tasks-panel button')].find(node => /back/i.test(node.textContent)); back?.click(); return true; })()`);
  await run(`document.querySelector('#inbox-tab').click()`);
  await sleep(500);

  // ---- Inbox samples: answers and cancels committed by somebody else while the owner is looking at the Inbox. A Task
  // Inbox lists open items, so the rendered confirmation of either transition is the card leaving the list - and the badge
  // that counted it falling in the same breath. Both item kinds are exercised.
  const cardGone = itemId => `!document.querySelector('#inbox-panel [data-card="task:${itemId}"]')`;
  for (const [index, sample] of seeded.answerSamples.entries()) {
    const watch = renderWatch(cardGone(sample.itemId), `card ${index + 1} left the list`);
    const posted = await fetch(`${base}/api/tasks/${sample.taskId}/inbox/${sample.itemId}/respond`, {
      method: 'POST', headers: { ...basic, 'content-type': 'application/json', 'x-manolo-request': '1' },
      body: JSON.stringify({ answer: `Answer ${index + 1}` }),
    });
    assert.equal(posted.status, 200);
    const commitAt = Date.now();
    const rendered = await watch;
    latencies.push({ surface: 'inbox-card-answer', ms: rendered.matchedAt - commitAt });
  }
  // A cancel closes the open item in the same commit that stops the Task: the badge and the card move together, which is the
  // regression the review found (the card used to outlive its badge by a fallback interval).
  for (const [index, sample] of seeded.cancelSamples.entries()) {
    const reportBadge = `document.querySelector('#inbox-tab [data-badge="reports"] span').textContent`;
    const before = Number(await run(reportBadge));
    const watch = renderWatch(cardGone(sample.itemId), `card ${index + 1} left the list`);
    const badgeWatch = renderWatch(`Number(${reportBadge}) === ${before - 1}`, 'the reports badge fell with the card');
    const cancelled = await fetch(`${base}/api/tasks/${sample.taskId}/cancel`, {
      method: 'POST', headers: { ...basic, 'content-type': 'application/json', 'x-manolo-request': '1' }, body: '{}',
    });
    assert.equal(cancelled.status, 200);
    const commitAt = Date.now();
    const rendered = await watch;
    const badge = await badgeWatch;
    latencies.push({ surface: 'inbox-card-cancel', ms: rendered.matchedAt - commitAt });
    badgeLatencies.push({ surface: 'reports-badge', ms: badge.matchedAt - commitAt });
  }

  t.diagnostic('checkpoint samples ' + JSON.stringify(latencies.map(entry => entry.surface)));
  // ---- A retained panel that is not shown is marked, not read: a commit while the owner is on another tab issues no Inbox
  // GET - the rail's badge still moves, because the rail is on screen - and the panel re-reads exactly once when they come
  // back.
  await run(`document.querySelector('#dashboard-tab').click()`);
  await sleep(1_000);
  const hiddenFrom = requests.length;
  const hiddenBadge = `document.querySelector('#inbox-tab [data-badge="questions"] span').textContent`;
  const hiddenBadgeBefore = Number(await run(hiddenBadge));
  const hiddenWatch = renderWatch(`Number(${hiddenBadge}) === ${hiddenBadgeBefore - 1}`, 'the questions badge fell while hidden');
  const hiddenAnswer = await fetch(`${base}/api/tasks/${seeded.hiddenProbe.taskId}/inbox/${seeded.hiddenProbe.itemId}/respond`, {
    method: 'POST', headers: { ...basic, 'content-type': 'application/json', 'x-manolo-request': '1' },
    body: JSON.stringify({ answer: 'Behind the other tab.' }),
  });
  assert.equal(hiddenAnswer.status, 200);
  await hiddenWatch;
  await sleep(1_500);
  const whileHidden = countClasses(tabUrls().slice(hiddenFrom));
  assert.equal(whileHidden.inbox, 0, `a retained Inbox behind another tab issues no read (${JSON.stringify(whileHidden)})`);
  assert.equal(whileHidden.taskList, 0, `and no Tasks list read either (${JSON.stringify(whileHidden)})`);
  assert.equal(whileHidden.taskDetail, 0, 'and no detail read: a hidden pane reads neither its list nor its selection');
  // Coming back re-reads once, and the panel is current again: the card that closed while it was hidden is gone.
  const entryFrom = requests.length;
  const backAt = Date.now();
  await run(`document.querySelector('#inbox-tab').click()`);
  const entryRead = await until(() => tabUrls().slice(entryFrom).some(url => classify(url) === 'inbox'), 'an entry read', 3_000);
  assert.ok(entryRead, 'the panel read on re-entry');
  const entryMs = Date.now() - backAt;
  assert.ok(entryMs <= 1_000, `entry -> read in ${entryMs} ms (target <= 1 000 ms)`);
  await until(() => run(cardGone(seeded.hiddenProbe.itemId)), 'the hidden-while-closed card is gone after the entry read', 2_000);

  // ---- The selected running detail is still the 1 s read this slice keeps, measured, and a terminal change to the selected
  // Task renders through the stream.
  await run(`document.querySelector('#tasks-tab').click()`);
  const selected = seeded.detailSamples[0];
  await until(() => run(`document.body.innerText.includes('Detail sample 1')`), 'the detail sample row');
  await run(`(() => {
    const row = [...document.querySelectorAll('#tasks-panel button')].find(node => node.textContent.includes('Detail sample 1'));
    row.click();
    return true;
  })()`);
  await until(() => run(`document.querySelector('#tasks-panel [role="img"]')?.getAttribute('aria-label') === 'Running'`),
    'the selected detail says Running');
  const detailFrom = requests.length;
  const detailWindowStart = Date.now();
  await sleep(12_000);
  const detailReads = tabUrls().slice(detailFrom).filter(url => classify(url) === 'taskDetail');
  const detailWindow = Date.now() - detailWindowStart;
  const detailInterval = detailReads.length === 0 ? Infinity : Math.round(detailWindow / detailReads.length);
  // What this slice keeps is the panel's own 1 s read. A shared runner can stretch a timer, so the window is 12 s and the
  // assertions are "it is still a one-second poll" (8-14 reads) rather than "exactly one per second": the design's cap is
  // 60/min, which 14 reads in 12 s stays inside.
  assert.ok(detailReads.length >= 8,
    `the selected running detail still reads about once a second (${detailReads.length} in ${detailWindow} ms)`);
  assert.ok(detailInterval <= 1_500, `mean detail interval ${detailInterval} ms stays within the design's ~1 s read`);
  assert.ok(detailReads.length <= 14,
    `and no faster than the design's 1 s (${detailReads.length} in ${detailWindow} ms, cap 60/min)`);
  const detailWatch = renderWatch(
    `document.querySelector('#tasks-panel [role="img"]')?.getAttribute('aria-label') === 'Cancelled'`,
    'the selected detail rendered Cancelled');
  const detailCancel = await fetch(`${base}/api/tasks/${selected.taskId}/cancel`, {
    method: 'POST', headers: { ...basic, 'content-type': 'application/json', 'x-manolo-request': '1' }, body: '{}',
  });
  assert.equal(detailCancel.status, 200);
  const detailCommit = Date.now();
  const detailRendered = await detailWatch;
  latencies.push({ surface: 'selected-detail', ms: detailRendered.matchedAt - detailCommit });

  // ---- Two tabs: each has its own stream, and a backgrounded tab has none.
  const second = await openTab();
  await second.command('Network.setExtraHTTPHeaders', { headers: basic });
  const secondFrom = requestsOf(second.sessionId).length;
  await second.command('Page.navigate', { url: `${base}/next-workspace/` });
  await second.activate();
  await until(() => second.run(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`), 'the second tab loaded');
  // The second tab shows the Tasks list too, so the drain below can assert that it still renders the last authoritative data.
  await second.run(`document.querySelector('#tasks-tab').click()`);
  await until(() => second.run(`document.body.innerText.includes(${JSON.stringify(seeded.queuedTitle)})`), 'the second tab\'s list');
  await until(() => countClasses(requestsOf(second.sessionId).map(entry => entry.url)).events >= 1,
    'the second tab opened its own stream', 8_000);
  await sleep(2_000);
  const secondIdleFrom = requestsOf(second.sessionId).length;
  await sleep(4_000);
  const secondIdle = countClasses(requestsOf(second.sessionId).slice(secondIdleFrom).map(entry => entry.url));
  assert.equal(secondIdle.taskList, 0, `the second tab polls nothing either (${JSON.stringify(secondIdle)})`);
  assert.equal(secondIdle.counts, 0, 'and reads no counts');
  assert.ok(countClasses(requestsOf(second.sessionId).slice(secondFrom).map(entry => entry.url)).events >= 1,
    'the second tab opened a stream of its own');
  // A backgrounded tab is a hidden document. This browser has one window, so the lifecycle state is what a tab switch looks
  // like to the page: Chrome reports `hidden` for a backgrounded tab exactly as this does.
  await command('Page.setWebLifecycleState', { state: 'frozen' });
  await until(() => run(`document.visibilityState === 'hidden'`), 'the first tab is in the background', 5_000);
  const hiddenTabFrom = requestsOf(sessionId).length;
  await sleep(6_000);
  const firstWhileHidden = countClasses(requestsOf(sessionId).slice(hiddenTabFrom).map(entry => entry.url));
  assert.equal(firstWhileHidden.events, 0, `a hidden tab opens no stream (${JSON.stringify(firstWhileHidden)})`);
  assert.equal(firstWhileHidden.taskList, 0, `a hidden tab polls nothing (${JSON.stringify(firstWhileHidden)})`);
  assert.equal(firstWhileHidden.inbox, 0, 'and no Inbox read either');
  await second.activate();

  // ---- Degraded: no stream at all. The visible tab polls at the design's cadence, a hidden one polls nothing, and the
  // fallback stops once a stream is healthy again.
  const blocked = await openTab();
  await blocked.command('Network.setExtraHTTPHeaders', { headers: basic });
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
  assert.equal(degradedInbox.taskList, 0, `and the Tasks panel behind it reads nothing (${JSON.stringify(degradedInbox)})`);

  // No routine list or Inbox read once the panels are behind another tab. (The rail's counts stay: the sidebar is on screen
  // whatever panel is shown, so they follow their own 10 s cadence.)
  await blocked.run(`document.querySelector('#dashboard-tab').click()`);
  await sleep(6_500);
  const hiddenDegradedFrom = blockedUrls().length;
  await sleep(11_000);
  const hiddenDegraded = countClasses(blockedUrls().slice(hiddenDegradedFrom));
  assert.equal(hiddenDegraded.taskList, 0, `no hidden list read while degraded (${JSON.stringify(hiddenDegraded)})`);
  assert.equal(hiddenDegraded.inbox, 0, `no hidden Inbox read while degraded (${JSON.stringify(hiddenDegraded)})`);
  assert.ok(hiddenDegraded.counts <= 1, `the rail keeps its own slow cadence (${JSON.stringify(hiddenDegraded)})`);
  t.diagnostic('checkpoint degraded ' + JSON.stringify({ degradedTasks, degradedInbox, hiddenDegraded }));

  // Recovery: the block is lifted, the retry ladder finds the stream again, and the fallback ticks stop.
  await blocked.command('Network.setBlockedURLs', { urls: [] });
  await until(() => blockedUrls().slice(hiddenDegradedFrom).some(url => classify(url) === 'events'),
    'the degraded tab reattached once the route was reachable', 70_000);
  // The first handshake of a tab that has never been live *does* read a baseline - it has to, to be current - so the window
  // opens after that read rather than around it.
  await until(() => blocked.run(`document.querySelector('.workspace-shell')?.dataset.freshness === 'live'`),
    'the recovered tab is live', 10_000);
  await blocked.run(`document.querySelector('#tasks-tab').click()`);
  await quietOn(() => blockedUrls().length, 3_000, 40_000);
  const recoveredFrom = blockedUrls().length;
  await sleep(15_000);
  const recovered = countClasses(blockedUrls().slice(recoveredFrom));
  // The fallback cadence is 5 s Tasks / 10 s counts, which is 3 Tasks reads and 1-2 counts reads in 15 s. What a recovered tab
  // may still do is *one* reconnect: its handshake reads a baseline (one list read and the counts beside it), and that is not a
  // poll. What it may not do is keep ticking.
  assert.ok(recovered.taskList <= 1, `the fallback stopped once a stream was healthy again (${JSON.stringify(recovered)})`);
  assert.ok(recovered.counts <= 2, `and so did the counts poll (${JSON.stringify(recovered)})`);
  assert.equal(recovered.inbox, 0, `and the Inbox poll (${JSON.stringify(recovered)})`);

  t.diagnostic('checkpoint recovered ' + JSON.stringify(recovered));
  // ---- The measured table. Every sample is kept, so the report's numbers can be checked rather than believed.
  const pooled = latencies.map(entry => entry.ms);
  const p95 = percentile(pooled, 0.95);
  const max = Math.max(...pooled);
  const bySurface = {};
  for (const entry of latencies) {
    bySurface[entry.surface] ??= [];
    bySurface[entry.surface].push(entry.ms);
  }
  const badgePooled = badgeLatencies.map(entry => entry.ms);
  t.diagnostic(JSON.stringify({
    fixture: 'built next export + real relay + real worker + headless Chrome',
    idleHealthy: idle,
    idleWindowMs: IDLE_WINDOW_MS,
    externalChange: {
      samples: pooled.length,
      p50: percentile(pooled, 0.5), p95, max,
      bySurface: Object.fromEntries(Object.entries(bySurface).map(([surface, values]) => [surface, {
        n: values.length, p50: percentile(values, 0.5), max: Math.max(...values),
      }])),
    },
    badges: { n: badgePooled.length, p50: percentile(badgePooled, 0.5), p95: percentile(badgePooled, 0.95), max: Math.max(...badgePooled) },
    receipt: {
      // Wall clock, measured in the page: the click→POST leg (a loopback round trip) and the POST completion→rendered words
      // leg, which is the one the ≤250 ms target is about. `card`/`rail` are measured from the click, so they include the
      // round trip and are upper bounds of the same render.
      roundTripMs: Math.round(measured.roundTrip), afterPostMs: Math.round(measured.afterPost), clickToWordsMs: Math.round(measured.words),
      railMs: Math.round(measured.rail), cardMs: Math.round(measured.cardState),
      posts: { answer: receiptPosts.length, decline: declinePosts.length, detailAnswer: detailPosts.length },
    },
    entryReadMs: entryMs,
    selectedRunningDetail: { reads: detailReads.length, windowMs: detailWindow, meanIntervalMs: detailInterval },
    degradedTasksPer11s: degradedTasks.taskList,
    degradedCountsPer11s: degradedTasks.counts,
    degradedInboxPer11s: degradedInbox.inbox,
    hiddenDegraded,
    recovered,
  }));
  assert.ok(pooled.length >= 20, `the p95 is computed over many samples, not one (${pooled.length})`);
  assert.ok(p95 <= 1_000, `committed external change -> rendered UI p95 ${p95} ms (target <= 1 000 ms)`);
  assert.ok(max <= 2_000, `committed external change -> rendered UI max ${max} ms (target <= 2 000 ms)`);
  assert.ok(percentile(badgePooled, 0.95) <= 1_000, `badge p95 ${percentile(badgePooled, 0.95)} ms (target <= 1 000 ms)`);
  assert.ok(Math.max(...badgePooled) <= 2_000, `badge max ${Math.max(...badgePooled)} ms (target <= 2 000 ms)`);

  // ---- Drain: the relay is told to stop. Its streams end with `reset`, so the attached tab degrades and retries instead of
  // going silent, and the last data it rendered stays on screen. The second tab is the one on screen now (this browser does
  // not report a frozen tab visible again), so the drain is measured there.
  await second.activate();
  await until(() => second.run(`document.visibilityState === 'visible'`), 'the second tab is on screen', 5_000);
  await sleep(1_000);
  const drainFrom = requestsOf(second.sessionId).length;
  assert.equal(await second.run(freshnessState), 'live', 'the tab on screen had a healthy stream before the drain');
  relay.child.kill('SIGTERM');
  if (relay.child.exitCode === null && relay.child.signalCode === null) await once(relay.child, 'close');
  // The page is still rendered: no reload, no empty workspace, and the stream state says it noticed.
  assert.equal(await second.run(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`), true,
    'the tab survived the drain without reloading');
  assert.equal(await second.run(`document.body.innerText.includes('Sort the recycling')`), true,
    'and still shows the last authoritative data');
  await until(() => second.run(`${freshnessState} === 'degraded'`), 'the tab noticed the drain', 10_000);
  await until(() => requestsOf(second.sessionId).slice(drainFrom).some(entry => classify(entry.url) === 'events'),
    'the tab tried to reattach after the drain', 45_000);
  await sleep(3_000);
  const afterDrain = countClasses(requestsOf(second.sessionId).slice(drainFrom).map(entry => entry.url));
  assert.ok(afterDrain.events >= 1, `the drained tab reconnects rather than waiting for a rotation (${JSON.stringify(afterDrain)})`);
  assert.ok(afterDrain.events <= 6, `and it does not storm the route (${afterDrain.events} attempts)`);

  // No CSP violation was caused by the stream or by anything it drove.
  assert.deepEqual(security, [], 'the workspace stayed inside its own policy');
});
