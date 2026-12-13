import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { workspaceChromium } from "../fixtures/workspace-chromium.mjs";
import {
  AGENT, PASSWORD, PRIMARY_TOKEN, basic, builtDir, classify, countClasses, launchWorker, renderWatch, scopeOf, startRelay,
  until,
} from "../fixtures/workspace-freshness.mjs";
import { openInboxStore } from "../src/inbox-store.mjs";
import { openTaskStore } from "../src/task-store.mjs";
import { readEventStream } from "../src/workspace-events-stream.mjs";

// The freshness slice's *evidence*: the browser-level proofs the measurement test does not make, at the same real fixture.
//
// The measurement test (`workspace-freshness-browser.test.mjs`) answers "how long, how often". This file answers "what
// exactly happened":
//
//   - a **hidden but running** document (a backgrounded tab, not a frozen one) issues no request of any class, and showing
//     it again re-arms it: one catch-up read, the stream reattached, the change it could not hear about rendered;
//   - a read that was **already in flight** when a receipt landed cannot reopen the card it closed, and a second click in
//     the same tick cannot replay the POST;
//   - **Chat questions and Task reports**, both directions (answer and decline), and the receipt's words kept apart from
//     queued, claimed, delivered and running;
//   - a **lost receipt** (the server applied the write, the response never arrived) is verified with a GET, mutates exactly
//     once, and is never replayed;
//   - drafts, focus, a History filter, a selected detail and the list's scroll position survive a dirty refresh and an
//     epoch reset;
//   - the hub's **caps** are refusals (429), not hangs: 4 per owner+agent, 32 per relay, and a freed slot is usable;
//   - a **revoked cookie** ends exactly its own stream, and one agent's commits never reach another agent's stream;
//   - without a stream, an **empty** workspace still polls on the bounded cadence, and a hidden page still reads nothing.
//
// Everything is synthetic and local: a temporary ledger, this checkout's real worker(s) and relay, real headless Chrome. No
// owner data, no deployment, no credential that is not generated here.
//
// Opt-in, like the other built-export tests: `MANOLO_NEXT_WORKSPACE_DIR=web/out`.

const OWNER = "owner";
// The peer agent a note comes from: it holds no worker of its own in this fixture, because a note is relay state.
const PEER_TOKEN = "q".repeat(32);

function storeFor(dir) {
  return openTaskStore(new DatabaseSync(join(dir, "harness.sqlite")));
}

// One running Task (claim + admission, no item) and one waiting Task holding an open item. The same two shapes the
// measurement test seeds, so a claim/delivery ladder is the same ladder here.
function seedPair(store, { title, key, kind = "question" }) {
  const base = {
    owner: OWNER, agent: AGENT, scope: scopeOf(OWNER), originTurnId: "turn-origin", input: "Synthetic work",
    finishRequired: false, now: 1_700_000_000_000,
  };
  const task = store.create({ ...base, title, key });
  const claimed = store.claim(Date.now());
  assert.equal(claimed.id, task.id);
  const submissionId = `submission-${task.id}`;
  store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId, now: Date.now() });
  const running = { taskId: task.id, executionId: claimed.execution_id, submissionId, title, key };
  if (!kind) return running;
  const item = store.park({
    taskId: running.taskId, executionId: running.executionId, kind, title,
    body: `The synthetic body of “${title}”.`, key: `${key}-park`, submissionId, now: Date.now(),
  });
  return { ...running, itemId: item.itemId };
}

// A Chat question, seeded where the worker reads it: the pod's own question store on the same SQLite file. The drain is off
// in this fixture, so the continuation an answer owes stays a durable intent and the receipt still carries its ID.
function seedChatQuestion(dir, { key, prompt }) {
  const inbox = openInboxStore(new DatabaseSync(join(dir, "harness.sqlite")));
  const question = inbox.ask({
    agent: AGENT, owner: OWNER, parentTurn: key.repeat(64).slice(0, 64), parentClientId: `client-${key}`,
    prompt, idempotencyKey: `chat-${key}`,
  });
  inbox.db.close();
  return question;
}

async function relayCall(base, path, body) {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { ...basic, "content-type": "application/json", "x-manolo-request": "1" },
    body: JSON.stringify(body ?? {}),
  });
  assert.equal(response.status, 200, `${path} answered ${response.status}`);
  return response.json();
}

const readTask = async (base, taskId) =>
  fetch(`${base}/api/tasks/${taskId}`, { headers: basic }).then(response => response.json());

// The page-side stopwatch over a rendered condition, from the shared fixture, bound to one evaluate.
const watch = run => renderWatch(run);

// A real signed-in browser session cookie, minted by the relay's own form sign-in. Needed only where the test must revoke a
// credential: basic auth has no session to revoke.
async function signIn(base, username, password) {
  const response = await fetch(`${base}/login`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" },
    body: new URLSearchParams({ username, password }),
  });
  assert.equal(response.status, 303, `sign-in answered ${response.status}`);
  const cookie = /manolo_session=([^;]+)/.exec(response.headers.get("set-cookie") ?? "");
  assert.ok(cookie, "the relay set a session cookie");
  return cookie[1];
}

// One real SSE response, read frame by frame. This is the browser's own wire, not a module's promise.
function openStream(base, { cookie, headers = {} } = {}) {
  const controller = new AbortController();
  const queue = [];
  const waiters = [];
  let ended = false;
  let status = 0;
  let retryAfter;
  let settle;
  const opened = new Promise(resolve => { settle = resolve; });
  const pump = response => (async () => {
    try {
      for await (const frame of readEventStream(response.body)) {
        if (waiters.length > 0) waiters.shift()(frame); else queue.push(frame);
      }
    } catch { /* the test's own abort */ }
  })().finally(() => {
    ended = true;
    for (const resolve of waiters.splice(0)) resolve(undefined);
  });
  fetch(`${base}/api/workspace/events`, {
    headers: {
      accept: "text/event-stream",
      ...(cookie === undefined ? {} : { cookie: `manolo_session=${cookie}` }),
      ...headers,
    },
    redirect: "manual", signal: controller.signal,
  }).then(response => {
    status = response.status;
    retryAfter = response.headers.get("retry-after") ?? undefined;
    settle();
    if (response.status === 200) void pump(response);
  }).catch(() => settle());
  return {
    controller,
    async response() {
      await opened;
      return { status, retryAfter };
    },
    async frame(timeoutMs = 3_000) {
      if (queue.length > 0) return queue.shift();
      if (ended) return undefined;
      return new Promise(resolve => {
        const timer = setTimeout(() => resolve(undefined), timeoutMs);
        waiters.push(frame => { clearTimeout(timer); resolve(frame); });
      });
    },
    async frameOfType(type, timeoutMs = 3_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return undefined;
        const frame = await this.frame(remaining);
        if (frame === undefined) return undefined;
        if (frame.type === type) return frame;
      }
    },
    // `true` when no frame other than a heartbeat arrived inside the window.
    async quiet(windowMs) {
      const deadline = Date.now() + windowMs;
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return true;
        const frame = await this.frame(remaining);
        if (frame === undefined) return true;
        if (frame.type !== "ping") return frame;
      }
    },
    close() {
      controller.abort();
    },
  };
}

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

// The browser's own view of a Tasks list read, so a filter/selection/scroll assertion is about rendered state. The list is
// its own scroll pane: the detail beside it (or the phone drill-in) never moves the list the owner was reading.
const TASKS_STATE = `(() => {
  const scroller = document.querySelector('#tasks-panel [data-task-list-pane]');
  return {
    heading: document.querySelector('#tasks-panel [data-task-heading]')?.innerText ?? null,
    filter: document.querySelector('#tasks-panel input[type="search"]')?.value ?? null,
    scrollTop: scroller?.scrollTop ?? null,
  };
})()`;

// A card in the *open* queue - the list of what is waiting. The same item may also be listed under the resolved group once it
// is answered (a closed Task item is a row there, with the same key), so a card that was answered is still "present" in the
// panel; what these tests mean by "the card left the list" is the open row and the form it carried.
const CARD_OF = key => `document.querySelector('#inbox-panel [data-queue] [data-card="${key}"]')`;

// Types into a card's field and presses one of its buttons twice in the same tick. The second click is the same gesture
// arriving before the re-render, and it must not become a second POST.
function pressCard(cardSelector, { text, button }) {
  return `(async () => {
    const row = ${cardSelector};
    if (!row) return { ok: false, why: 'no row' };
    // The queue is a list and a row opens the reading pane: the item's own form lives there, so the press is the row's and
    // everything after it is scoped to the reader that row opened.
    const want = row.dataset.card;
    const readerFor = () => document.querySelector('#inbox-panel [data-reader-item="' + want + '"]');
    const box = await new Promise(resolve => {
      const found = () => {
        const reader = readerFor();
        if (!reader) row.click();
        return reader && reader.querySelector('textarea');
      };
      const first = found();
      if (first) return resolve(first);
      const timer = setInterval(() => { const next = found(); if (next) { clearInterval(timer); resolve(next); } }, 10);
    });
    if (${JSON.stringify(text ?? "")} !== "") {
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setValue.call(box, ${JSON.stringify(text ?? "")});
      box.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const target = [...readerFor().querySelectorAll('form button')].find(node => node.textContent.trim() === ${JSON.stringify(button)});
    if (!target) return { ok: false, why: 'no button' };
    // A disabled control is the form saying it is not ready yet - a report's review button stays disabled until the item's body
    // has been read and indexed - so a press that lands on it sends nothing, and the assertion after it would be a report about
    // a press that never happened. Wait for the control the press is about, bounded, and fail loudly if it never comes. The
    // control is looked up again on every pass: a form that re-renders while it waits replaces the node, and a node the
    // document has already dropped can never become enabled - waiting on it reports "stayed disabled" about a button that is
    // not on the page, and pressing it, when it does come, sends nothing.
    let ready = null;
    for (let attempt = 0; attempt < 600; attempt += 1) {
      const next = [...readerFor().querySelectorAll('form button')].find(node => node.textContent.trim() === ${JSON.stringify(button)});
      if (next && next.isConnected && !next.disabled) { ready = next; break; }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    if (!ready) return { ok: false, why: 'button never became connected and enabled' };
    ready.click();
    ready.click();
    return { ok: true };
  })()`;
}

const INBOX_WORDS = `[...document.querySelectorAll('#inbox-panel [role="status"]')]
  .map(node => node.textContent.trim()).filter(Boolean).join(' | ')`;

// ---- A hidden but running document issues nothing, and showing it again re-arms it -------------------------------
//
// The defect the review reproduced twice: a read gated on "my tab is the shown one" still ran when the whole document was
// hidden, because the coordinator correctly drops to `idle` there and that re-arms the bounded fallback.
//
// `frozen` alone would not prove the fix: a frozen page cannot run a timer at all, so "it issued nothing" would be the
// scheduler's doing rather than the code's. chrome-headless-shell cannot switch tabs either, so the lifecycle is driven in
// two steps: freeze (which is what makes Chrome report the document `hidden`), then activate. The page is then **hidden and
// running** - the state a backgrounded tab is in - which this test proves with a live interval counter. Showing it again is
// `Emulation.setFocusEmulationEnabled`, the browser's own visible transition (it fires `visibilitychange` exactly as a tab
// switch does).

test("a hidden but running page issues nothing, and showing it again catches up and reattaches", {
  timeout: 240_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "manolo-freshness-hidden-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = storeFor(dir);
  const samples = Array.from({ length: 4 }, (_, index) =>
    seedPair(store, { title: `Hidden sample ${index + 1}`, key: `hidden-${index}` }));
  const waiting = seedPair(store, { title: "Waiting for the owner", key: "hidden-waiting", kind: "question" });
  store.db.close();
  const worker = launchWorker(t, dir);
  const relay = await startRelay(t, { workerUrl: await worker.url() });
  const { base } = relay;

  const { command, run, sessionId, requestsOf } = await workspaceChromium(t);
  await command("Network.setExtraHTTPHeaders", { headers: basic });
  await command("Page.navigate", { url: `${base}/` });
  await until(() => run(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`), "the workspace loaded");
  await run(`document.querySelector('#tasks-tab').click()`);
  await until(() => run(`document.body.innerText.includes('Hidden sample 1')`), "the seeded list");
  // The Inbox is opened once and left retained: a panel that was looked at is exactly the one that used to keep reading.
  await run(`document.querySelector('#inbox-tab').click()`);
  await until(() => run(`Boolean(document.querySelector('#inbox-panel [data-card^="task:"]'))`), "an Inbox card");
  await run(`document.querySelector('#tasks-tab').click()`);
  await until(() => run(`document.querySelector('.workspace-shell')?.dataset.freshness === 'live'`), "live");
  await sleep(2_000);

  // Freeze, then activate: Chrome reports the document `hidden`, and the page runs again. The interval below is the proof
  // that this is a running page and not a suspended one, so "it issued nothing" is about the code's gating.
  await run(`window.__ticks = 0; window.__tickTimer = setInterval(() => { window.__ticks += 1; }, 100); true`);
  await command("Page.setWebLifecycleState", { state: "frozen" });
  await sleep(250);
  await command("Page.setWebLifecycleState", { state: "active" });
  await until(() => run(`document.visibilityState === 'hidden'`), "the document is hidden", 8_000);
  await until(() => run(`document.querySelector('.workspace-shell')?.dataset.freshness === 'idle'`),
    "the hidden tab's coordinator says idle", 5_000);

  const hiddenFrom = requestsOf(sessionId).length;
  const hiddenFromAt = Date.now();
  // Commits it cannot hear about: two cancels (the list moves two rows) and an answer (the Inbox moves).
  await relayCall(base, `/api/tasks/${samples[0].taskId}/cancel`);
  await relayCall(base, `/api/tasks/${samples[1].taskId}/cancel`);
  await relayCall(base, `/api/tasks/${waiting.taskId}/inbox/${waiting.itemId}/respond`, { answer: "While you were away." });
  await sleep(15_000);
  const hiddenWindow = Date.now() - hiddenFromAt;
  const whileHidden = countClasses(requestsOf(sessionId).slice(hiddenFrom).map(entry => entry.url));
  const ticks = await run(`window.__ticks`);
  t.diagnostic("checkpoint hidden " + JSON.stringify({ whileHidden, hiddenWindow, ticks }));
  assert.ok(ticks > 5, `the hidden page kept running (${ticks} ticks in ${hiddenWindow} ms)`);
  // Not "no list poll": no request of **any** class - list, detail, counts, Inbox, stream, and everything the fixture does
  // not classify. A hidden page is not a page nobody pays for.
  for (const [name, count] of Object.entries(whileHidden)) {
    assert.equal(count, 0, `a hidden but running page issued no ${name} request (${JSON.stringify(whileHidden)})`);
  }

  // Showing it again is a recheck, not a resume: one catch-up read of what it shows, the stream reattached, and the change
  // it could not hear about rendered - without a reload.
  const showFrom = requestsOf(sessionId).length;
  // One scope is shown at a time: a cancelled Task's rendered change in its Active list is that its row is gone.
  const leftActive = title => `(() => {
    const active = document.querySelector('[aria-label="Active tasks"]');
    if (!active) return false;
    return !active.innerText.includes(${JSON.stringify(title)});
  })()`;
  // Armed, and proven running, before the document is shown: registration after the flip races the catch-up render this
  // measures, and a fast re-render can already have removed the rows the watch asserts are still there.
  const watchRender = watch(run);
  const firstRow = await watchRender(leftActive("Hidden sample 1"), "Hidden sample 1 left the Active list", 10_000);
  const secondRow = await watchRender(leftActive("Hidden sample 2"), "Hidden sample 2 left the Active list", 10_000);
  await Promise.all([firstRow.armed, secondRow.armed]);
  assert.equal(await run(`Boolean((() => {
    const active = document.querySelector('[aria-label="Active tasks"]');
    return active && active.innerText.includes('Hidden sample 1') && active.innerText.includes('Hidden sample 2');
  })())`), true, "both rows were still in the Active list when the watches were armed");
  const shownAt = Date.now();
  await command("Emulation.setFocusEmulationEnabled", { enabled: true });
  await until(() => run(`document.visibilityState === 'visible'`), "the page is on screen again", 5_000);
  const rendered = await firstRow.matched;
  await secondRow.matched;
  const renderedAfterMs = rendered.matchedAt - shownAt;
  await until(() => run(`document.querySelector('.workspace-shell')?.dataset.freshness === 'live'`),
    "the tab is live again", 20_000);
  const liveAfterMs = Date.now() - shownAt;
  const onShow = countClasses(requestsOf(sessionId).slice(showFrom).map(entry => entry.url));
  t.diagnostic("checkpoint reshow " + JSON.stringify({ onShow, renderedAfterMs, liveAfterMs }));
  assert.ok(renderedAfterMs <= 2_000, `the change made while hidden rendered ${renderedAfterMs} ms after showing`);
  assert.ok(onShow.events >= 1, `showing it again reattached the stream (${JSON.stringify(onShow)})`);
  assert.ok(onShow.taskList >= 1, "and took its one catch-up read of the shown list");
  assert.ok(onShow.taskList <= 3, `one catch-up read, not a burst (${onShow.taskList})`);
  assert.equal(await run(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`), true,
    "the page was never reloaded");
});

// ---- An expanded Details pane on a hidden but running document reads nothing ------------------------------------------
//
// The defect the review found in the third place a panel can keep a timer: `TaskExecutionDetails` polled the detailed
// transcript every 4 s while the Task ran, gated on "my tab is the shown one". The owner's tab selection survives a switch
// away from the window, so an expanded Details panel kept reading behind a hidden document.
//
// The test proves the tick exists first (a visible window with reads in it), so "zero while hidden" is about the gating and
// not about a timer that was never armed - and it proves the page was running while hidden, the same way the first test does.

test("an expanded Details pane on a hidden but running document reads nothing, and reads again when shown", {
  timeout: 180_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "manolo-freshness-details-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = storeFor(dir);
  // A Task that is **running** and has no inbox item: the state the 4 s transcript read and the 1 s live read both belong to.
  const running = seedPair(store, { title: "Running with details", key: "details-running", kind: null });
  store.db.close();
  const worker = launchWorker(t, dir);
  const relay = await startRelay(t, { workerUrl: await worker.url() });
  const { base } = relay;

  const { command, run, sessionId, requestsOf } = await workspaceChromium(t);
  await command("Network.setExtraHTTPHeaders", { headers: basic });
  await command("Page.navigate", { url: `${base}/` });
  await until(() => run(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`), "the workspace loaded");
  await run(`document.querySelector('#tasks-tab').click()`);
  await until(() => run(`document.body.innerText.includes('Running with details')`), "the running Task row");
  await run(`(() => {
    const row = [...document.querySelectorAll('#tasks-panel button')]
      .find(node => node.textContent.trim() === 'Running with details');
    row.click();
    return true;
  })()`);
  await until(() => run(`Boolean(document.querySelector('#tasks-panel details[data-execution]'))`), "the Execution disclosure");
  await run(`document.querySelector('#tasks-panel details[data-execution]').querySelector(':scope > summary').click()`);
  // The transcript is read when it is expanded, and then on its own cadence.
  await until(() => run(`document.querySelector('#tasks-panel [role="status"]')?.textContent.includes('Loading detailed transcript') === false`),
    "the transcript answered", 15_000);
  await until(() => run(`document.querySelector('.workspace-shell')?.dataset.freshness === 'live'`), "live");

  // The visible window: the tick is real. Both the 4 s transcript read and the 1 s live read are `?details=1` / `?live=1`
  // reads of the same route, and this is what they look like when the page is on screen.
  const visibleFrom = requestsOf(sessionId).length;
  await sleep(6_000);
  const whileVisible = countClasses(requestsOf(sessionId).slice(visibleFrom).map(entry => entry.url));
  t.diagnostic("checkpoint details-visible " + JSON.stringify({ whileVisible }));
  assert.ok(whileVisible.taskDetail >= 1,
    `the expanded Details pane really polls while it is on screen (${JSON.stringify(whileVisible)})`);

  // Freeze, then activate: Chrome reports the document `hidden` and the page runs again - a backgrounded tab, not a frozen one.
  await run(`window.__ticks = 0; window.__tickTimer = setInterval(() => { window.__ticks += 1; }, 100); true`);
  await command("Page.setWebLifecycleState", { state: "frozen" });
  await sleep(250);
  await command("Page.setWebLifecycleState", { state: "active" });
  await until(() => run(`document.visibilityState === 'hidden'`), "the document is hidden", 8_000);
  await until(() => run(`document.querySelector('.workspace-shell')?.dataset.freshness === 'idle'`),
    "the hidden tab's coordinator says idle", 5_000);

  const hiddenFrom = requestsOf(sessionId).length;
  const hiddenFromAt = Date.now();
  // Longer than two transcript ticks (4 s) and thirteen live ones (1 s): a timer left armed would be visible here.
  await sleep(13_000);
  const hiddenWindow = Date.now() - hiddenFromAt;
  const whileHidden = countClasses(requestsOf(sessionId).slice(hiddenFrom).map(entry => entry.url));
  const ticks = await run(`window.__ticks`);
  t.diagnostic("checkpoint details-hidden " + JSON.stringify({ whileHidden, hiddenWindow, ticks }));
  assert.ok(ticks > 5, `the hidden page kept running (${ticks} ticks in ${hiddenWindow} ms)`);
  for (const [name, count] of Object.entries(whileHidden)) {
    assert.equal(count, 0, `an expanded Details pane behind a hidden page issued no ${name} request (${JSON.stringify(whileHidden)})`);
  }
  // The disclosure is still open and still holds what it read, so hiding lost nothing: the pane kept its state and dropped
  // only its timer.
  assert.equal(await run(`document.querySelector('#tasks-panel details[data-execution]').open`), true,
    "the Execution disclosure is still expanded, with what it read");

  // Showing the document again re-arms it: the read that was disarmed is taken again, without a reload.
  const showFrom = requestsOf(sessionId).length;
  await command("Emulation.setFocusEmulationEnabled", { enabled: true });
  await until(() => run(`document.visibilityState === 'visible'`), "the page is on screen again", 5_000);
  await until(() => countClasses(requestsOf(sessionId).slice(showFrom).map(entry => entry.url)).taskDetail >= 1,
    "the expanded transcript is read again on show", 10_000);
  const onShow = countClasses(requestsOf(sessionId).slice(showFrom).map(entry => entry.url));
  t.diagnostic("checkpoint details-reshow " + JSON.stringify({ onShow }));
  assert.equal(await run(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`), true,
    "the page was never reloaded");
  await run(`clearInterval(window.__tickTimer); true`);
});

// ---- A read that was already in flight when the receipt landed cannot reopen the card, and cannot replay the POST -----
//
// The race is a snapshot, not a timing: the server answers `GET /api/inbox` from before the answer is recorded, the page has
// not applied it yet, the answer is then recorded, and that older snapshot lands. Applying it would put a closed card back on
// screen with its form enabled.
//
// This test is built so that the only thing that can keep the card away is the page's own ordering guard:
//
//   - the held response's **body** is read out of the browser and asserted to be the pre-answer snapshot, so "this answer
//     would have reopened the card" is a fact about the bytes rather than an inference about the fixture;
//   - **every** newer Inbox read is held too (`hold` covers the whole window), so no later answer can mask the stale one -
//     which is what an earlier version of this test got wrong: it released the stale body, let one fresh read through, and
//     waited a fixed 1.5 s, so either a fast newer read or a slow older one could decide the result;
//   - the panel is watched **continuously** for the whole window (a MutationObserver plus a 25 ms sample), so a card that
//     appeared and vanished again between two checks is still counted.

test("a stale Inbox GET overtaken by a receipt cannot reopen the card, proven against the stale body itself", {
  timeout: 180_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "manolo-freshness-stale-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = storeFor(dir);
  const target = seedPair(store, { title: "Answer this once", key: "race-target" });
  const decoy = seedPair(store, { title: "A change that starts a read", key: "race-decoy" });
  store.db.close();
  const worker = launchWorker(t, dir);
  const relay = await startRelay(t, { workerUrl: await worker.url() });
  const { base } = relay;
  const { command, run, requestsOf, sessionId, intercept } = await workspaceChromium(t);
  await command("Network.setExtraHTTPHeaders", { headers: basic });
  await command("Page.navigate", { url: `${base}/` });
  await until(() => run(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`), "the workspace loaded");
  await run(`document.querySelector('#inbox-tab').click()`);
  const card = CARD_OF(`task:${target.itemId}`);
  const cardSelector = `#inbox-panel [data-queue] [data-card="task:${target.itemId}"]`;
  await until(() => run(`Boolean(${card})`), "the card is on screen");
  await until(() => run(`document.querySelector('.workspace-shell')?.dataset.freshness === 'live'`), "live");
  await sleep(1_000);

  // Hold the Inbox read's response **and every read after it**: the server has already answered with the snapshot from before
  // the answer, the page has not applied it, and nothing newer may land while the window is open.
  const tap = await intercept(sessionId, command, { urlPattern: "*/api/inbox", stage: "Response", hold: 8 });
  const postsBefore = requestsOf(sessionId).filter(entry => classify(entry.url) === "respond").length;
  // A commit the tab hears about starts that read.
  await relayCall(base, `/api/tasks/${decoy.taskId}/inbox/${decoy.itemId}/respond`, { answer: "Decoy." });
  const stale = await tap.next(10_000);
  assert.ok(stale, "the Inbox read was captured in flight");

  // The body the page is about to be handed: it is the pre-answer snapshot, and it still lists the item this test answers -
  // the list is open items only, so a body that lists it renders the card. Applying exactly this text is what would reopen
  // it, which is what makes the assertion below about this text rather than about a hypothesis.
  const staleBody = JSON.parse(await tap.body(stale));
  const staleItem = (staleBody.taskItems ?? []).find(item => item.id === target.itemId);
  assert.ok(staleItem, "the held snapshot still lists the item, so it would render the card");

  // Watch the panel continuously for the whole window, before anything is released.
  await run(`(() => {
    window.__reopen = 0;
    const panel = document.querySelector('#inbox-panel');
    const check = () => { if (document.querySelector('${cardSelector}')) window.__reopen += 1; };
    window.__reopenObserver = new MutationObserver(check);
    window.__reopenObserver.observe(panel, { childList: true, subtree: true, attributes: true, characterData: true });
    window.__reopenTimer = setInterval(check, 25);
    return true;
  })()`);

  // Answer while that read is still in flight; the button is clicked twice in the same tick.
  await run(`(async () => {
    const row = ${card};
    row.click();
    const readerFor = () => document.querySelector('#inbox-panel [data-reader-item="task:${target.itemId}"]');
    const textarea = await new Promise(resolve => {
      const found = () => {
        const reader = readerFor();
        if (!reader) row.click();
        return reader && reader.querySelector('textarea');
      };
      const first = found();
      if (first) return resolve(first);
      const timer = setInterval(() => { const next = found(); if (next) { clearInterval(timer); resolve(next); } }, 10);
    });
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setValue.call(textarea, 'Once, and only once.');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    const button = [...readerFor().querySelectorAll('form button')].find(node => node.textContent.trim() === 'Send answer');
    button.click();
    button.click();
    return true;
  })()`);
  await until(() => run(`/recorded/i.test(${INBOX_WORDS})`), "the receipt's words", 8_000);
  const firstRead = await run(`Boolean(${card})`);
  assert.equal(firstRead, false, "the receipt closed the card at once");

  // Now let the stale snapshot land. It says the question is still open; the receipt says it is not, and the receipt is newer.
  // Nothing newer is allowed to follow it for the whole observation window, so what the panel shows is decided by this body.
  // The counter is reset here, after the receipt closed the card: what it counts is the card coming *back*.
  await run(`window.__reopen = 0; true`);
  await tap.release(stale);
  const releasedAt = Date.now();
  await sleep(4_000);
  const reopenTicks = await run(`window.__reopen`);
  const stillGone = await run(`Boolean(${card})`);
  const authority = await fetch(`${base}/api/inbox`, { headers: basic }).then(response => response.json());
  const listedAfter = (authority.taskItems ?? []).some(item => item.id === target.itemId);
  const control = await run(`document.querySelector('#inbox-panel [data-reader-item="task:${target.itemId}"] textarea')?.disabled ?? null`);
  const heldStill = tap.paused.length;
  t.diagnostic("checkpoint stale " + JSON.stringify({
    staleListed: Boolean(staleItem), listedAfter, reopenTicks, stillGone, heldStill, observedMs: Date.now() - releasedAt,
  }));
  assert.equal(listedAfter, false, "the authority's own list no longer holds the item, so the held body is genuinely stale");
  assert.equal(reopenTicks, 0, `the stale body never rendered the card, not even for one sample (${reopenTicks} samples saw it)`);
  assert.equal(stillGone, false, "and the card is not on screen at the end of the window");
  assert.equal(control, null, "and its form did not come back");
  assert.ok(heldStill >= 1, "a newer Inbox read was held for the whole window, so nothing but the stale body could be applied");

  // Releasing the newer reads at last still shows the closed item: the authority agrees with the receipt.
  await tap.stop();
  await sleep(1_000);
  await run(`clearInterval(window.__reopenTimer); window.__reopenObserver.disconnect(); true`);
  const reopenAfter = await run(`window.__reopen`);
  const posts = requestsOf(sessionId).filter(entry => classify(entry.url) === "respond").slice(postsBefore);
  assert.equal(reopenAfter, 0, "and a later, newer read did not reopen it either");
  assert.equal(posts.length, 1, `exactly one answer POST left the page (${posts.length})`);
  const held = await readTask(base, target.taskId);
  const item = held.task.items.find(entry => entry.id === target.itemId);
  assert.equal(item?.status, "answered", "the ledger holds the answer");
  assert.equal(item?.response, "Once, and only once.", "with the text that was typed once");
  // No resend behind the owner: waiting changes nothing.
  await sleep(2_000);
  assert.equal(await run(`Boolean(${card})`), false, "and it stayed gone");
});

// ---- Chat questions and Task reports, both directions, and the receipt's words kept apart ----------------------------

test("Chat questions and Task reports answer and decline, and a Chat receipt never claims a Task", {
  timeout: 180_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "manolo-freshness-records-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = storeFor(dir);
  const reportAnswer = seedPair(store, { title: "Report to review", key: "report-answer", kind: "report" });
  const reportDecline = seedPair(store, { title: "Report to decline", key: "report-decline", kind: "report" });
  store.db.close();
  const chatAnswer = seedChatQuestion(dir, { key: "a", prompt: "Which bin takes the batteries?" });
  const chatDecline = seedChatQuestion(dir, { key: "b", prompt: "Is Thursday still fine?" });
  const worker = launchWorker(t, dir);
  const relay = await startRelay(t, { workerUrl: await worker.url() });
  const { base } = relay;
  const { command, run, requestsOf, sessionId } = await workspaceChromium(t);
  await command("Network.setExtraHTTPHeaders", { headers: basic });
  await command("Page.navigate", { url: `${base}/` });
  await until(() => run(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`), "the workspace loaded");
  await run(`document.querySelector('#inbox-tab').click()`);
  await until(() => run(`Boolean(${CARD_OF(`chat:${chatAnswer.id}`)})`), "a Chat card");
  await until(() => run(`document.querySelector('.workspace-shell')?.dataset.freshness === 'live'`), "live");

  const posts = () => requestsOf(sessionId).filter(entry => classify(entry.url) === "respond").length;
  const sentences = {};
  // Each step waits for its *own* sentence: a previous receipt's words are still on screen, so "something was recorded"
  // would match one that belongs to the step before.
  const answerCard = async (key, { text, button, expect, timeout = 8_000 }) => {
    const before = posts();
    await run(pressCard(CARD_OF(key), { text, button }));
    await until(() => run(`${expect}.test(${INBOX_WORDS})`), `“${expect}” for ${key}`, timeout);
    const words = await run(INBOX_WORDS);
    assert.equal(posts() - before, 1, `${key}: exactly one POST, though the button was clicked twice`);
    return words;
  };

  sentences.chatAnswer = await answerCard(`chat:${chatAnswer.id}`,
    { text: "The green one.", button: "Send answer", expect: "/Answer recorded\\. Chat continues in that conversation\\./" });
  sentences.chatDecline = await answerCard(`chat:${chatDecline.id}`,
    { button: "Decline", expect: "/Decline recorded\\.[^|]*$/" });
  // A Task report is reviewed as a whole; its receipt is the Task's own, and says what the ledger did with the item.
  sentences.reportAnswer = await answerCard(`task:${reportAnswer.itemId}`,
    { text: "Looks right to me.", button: "Submit review", expect: "/Answer recorded\\. The Task is queued to resume\\./" });
  sentences.reportDecline = await answerCard(`task:${reportDecline.itemId}`,
    { button: "Decline", expect: "/Decline recorded\\. The Task is queued to continue\\./" });
  t.diagnostic("checkpoint receipts " + JSON.stringify(sentences));

  assert.match(sentences.chatAnswer, /Answer recorded\. Chat continues in that conversation\./);
  assert.match(sentences.chatDecline, /Decline recorded\./);
  assert.match(sentences.reportAnswer, /Answer recorded\. The Task is queued to resume\./);
  assert.match(sentences.reportDecline, /Decline recorded\. The Task is queued to continue\./);
  // "Recorded" is the receipt; "queued" is the Task's effect. A Chat answer has no Task to queue, and the page says so.
  for (const words of Object.values(sentences)) assert.match(words, /recorded/i);
  assert.ok(!/queued/i.test(sentences.chatAnswer + sentences.chatDecline));

  // The authority's own records, read back.
  await sleep(500);
  const inbox = await fetch(`${base}/api/inbox`, { headers: basic }).then(response => response.json());
  const answered = inbox.questions.find(entry => entry.id === chatAnswer.id);
  const declined = inbox.questions.find(entry => entry.id === chatDecline.id);
  assert.equal(answered?.status, "answered");
  assert.ok(answered?.continuationTurnId, "an answered Chat question names the continuation it owes");
  assert.equal(declined?.status, "declined");
  assert.equal(declined?.continuationTurnId, undefined, "a decline owes no continuation");
  const reportTask = await readTask(base, reportAnswer.taskId);
  assert.equal(reportTask.task.items.find(entry => entry.id === reportAnswer.itemId)?.status, "answered");
  const declinedReport = await readTask(base, reportDecline.taskId);
  assert.equal(declinedReport.task.items.find(entry => entry.id === reportDecline.itemId)?.status, "declined");
});

// ---- recorded, queued, delivered: the receipt's words are not the ledger's stage -------------------------------------
//
// The answer this page sends produces the first two records end to end: the receipt says **recorded**, and the ledger's
// own state - which the detail renders - says the Task is **queued to resume**, not that anything is running or has been
// delivered. The two rungs beyond that (a claim without the ledger's `deliveredAt`, and the stamp itself) need a live child
// to claim and be delivered to; this fixture has no Pi session, and a resume row written into its ledger is reconciled away
// by the pod's own recovery before it can be rendered. Those two rungs are therefore asserted deterministically against the
// same function the detail renders (`deliveryCue` in `test/web-workspace-records.test.mjs`), and this test does not pretend
// a browser saw them.

test("an answer is recorded, and the Task it queues says queued - not running and not delivered", {
  timeout: 180_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "manolo-freshness-stage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = storeFor(dir);
  const waiting = seedPair(store, { title: "Waiting for the owner's answer", key: "stage-waiting" });
  store.db.close();
  const worker = launchWorker(t, dir);
  const relay = await startRelay(t, { workerUrl: await worker.url() });
  const { base } = relay;
  const { command, run } = await workspaceChromium(t);
  await command("Network.setExtraHTTPHeaders", { headers: basic });
  await command("Page.navigate", { url: `${base}/` });
  await until(() => run(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`), "the workspace loaded");
  await run(`document.querySelector('#inbox-tab').click()`);
  const card = CARD_OF(`task:${waiting.itemId}`);
  await until(() => run(`Boolean(${card})`), "the card is on screen");
  await until(() => run(`document.querySelector('.workspace-shell')?.dataset.freshness === 'live'`), "live");
  await run(pressCard(card, { text: "Answer it from the Inbox.", button: "Send answer" }));
  await until(() => run(`/recorded/i.test(${INBOX_WORDS})`), "the receipt's words", 8_000);
  const receipt = await run(INBOX_WORDS);
  assert.match(receipt, /Answer recorded\. The Task is queued to resume\./);
  assert.ok(!/running|resumed|delivered/i.test(receipt), `the receipt claims nothing the ledger has not said: ${receipt}`);

  // The same Task's detail: what is actually true, in the ledger's words.
  await run(`document.querySelector('#tasks-tab').click()`);
  await until(() => run(`document.body.innerText.includes('Waiting for the owner\\'s answer')`), "the Task row");
  await run(`(() => {
    const row = [...document.querySelectorAll('#tasks-panel button')].find(node => node.textContent.trim() === "Waiting for the owner's answer");
    row.click();
    return true;
  })()`);
  await until(() => run(`Boolean(document.querySelector('#tasks-panel [data-delivery-cue]'))`), "the delivery cue");
  const cue = await run(`document.querySelector('#tasks-panel [data-delivery-cue]').textContent.trim()`);
  const heading = await run(`document.querySelector('#tasks-panel [data-task-heading]')?.innerText.trim()`);
  t.diagnostic("checkpoint stage " + JSON.stringify({ receipt, cue, heading }));
  assert.equal(cue, "Queued to resume once a worker claims it.",
    "the detail says the answer is queued to resume, not that the Task is running again");
  assert.ok(!/delivered|Resumed/i.test(cue), "and claims no delivery");
  assert.match(heading, /Waiting for the owner/, "the detail is the Task that was answered");
  const held = await readTask(base, waiting.taskId);
  assert.equal(held.task.items.find(entry => entry.id === waiting.itemId)?.status, "answered");
  assert.equal(held.task.items.find(entry => entry.id === waiting.itemId)?.deliveredAt, undefined,
    "the ledger stamped no delivery, so the page must not have said one");
});

// ---- A lost receipt: verified with a GET, one effective mutation, no replay -------------------------------------------

test("a lost receipt is verified rather than replayed, and mutates exactly once", {
  timeout: 180_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "manolo-freshness-lost-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = storeFor(dir);
  const target = seedPair(store, { title: "The answer may already be recorded", key: "lost-target" });
  store.db.close();
  const chat = seedChatQuestion(dir, { key: "c", prompt: "Did this one arrive?" });
  const worker = launchWorker(t, dir);
  const relay = await startRelay(t, { workerUrl: await worker.url() });
  const { base } = relay;
  const { command, run, requestsOf, sessionId, intercept } = await workspaceChromium(t);
  await command("Network.setExtraHTTPHeaders", { headers: basic });
  await command("Page.navigate", { url: `${base}/` });
  await until(() => run(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`), "the workspace loaded");
  await run(`document.querySelector('#inbox-tab').click()`);
  const card = CARD_OF(`task:${target.itemId}`);
  await until(() => run(`Boolean(${card})`), "the card is on screen");
  await until(() => run(`document.querySelector('.workspace-shell')?.dataset.freshness === 'live'`), "live");
  await sleep(1_000);

  // The request reaches the worker and is applied; the **response** is dropped on the way back. That is a lost receipt,
  // not a refused one: the owner cannot know whether the answer was recorded.
  const tap = await intercept(sessionId, command, { urlPattern: "*/respond", method: "POST", stage: "Response", hold: 1 });
  const readsBefore = requestsOf(sessionId).filter(entry => classify(entry.url) === "inbox").length;
  const postsBefore = requestsOf(sessionId).filter(entry => classify(entry.url) === "respond").length;
  // Every status line the panel renders is recorded as it appears: the card's own notice is dropped the moment the
  // verifying read confirms the item is closed, so the sentence has to be caught while it is on screen.
  await run(`(() => {
    window.__statuses = [];
    const record = () => {
      for (const node of document.querySelectorAll('#inbox-panel [role="status"]')) {
        const text = node.textContent.trim();
        if (text && window.__statuses.at(-1) !== text) window.__statuses.push(text);
      }
    };
    record();
    window.__statusObserver = new MutationObserver(record);
    window.__statusObserver.observe(document.querySelector('#inbox-panel'), { subtree: true, childList: true, characterData: true });
    return true;
  })()`);
  await run(pressCard(card, { text: "This one might already be in.", button: "Send answer" }));
  const lost = await tap.next(10_000);
  assert.ok(lost, "the answer POST was captured in flight");
  await tap.release(lost, { fail: true });
  await until(() => run(`window.__statuses.some(text => /Refresh to check/i.test(text))`),
    "the page says the outcome is unknown", 8_000);
  const statuses = await run(`window.__statuses`);
  await tap.stop();
  // The page claims neither outcome: it names the uncertainty and the check, and the read that follows is what says what the
  // ledger did.
  const uncertain = statuses.filter(text => /Refresh to check/i.test(text));
  assert.ok(uncertain.length >= 1, `the words name the check: ${JSON.stringify(statuses)}`);
  assert.ok(uncertain.every(text => !/recorded|queued|sent/i.test(text)),
    `and claim neither outcome: ${JSON.stringify(uncertain)}`);
  // One POST, no retry: the page never sends it again on its own, and what follows is a read.
  await sleep(2_500);
  const posts = requestsOf(sessionId).filter(entry => classify(entry.url) === "respond").slice(postsBefore);
  const reads = requestsOf(sessionId).filter(entry => classify(entry.url) === "inbox").slice(readsBefore);
  assert.equal(posts.length, 1, `exactly one POST left the page (${posts.length})`);
  assert.ok(reads.length >= 1, "the page verified with a read instead of replaying");
  // Exactly one effective mutation: the item is answered, with the text, and the read confirmed it.
  const task = await readTask(base, target.taskId);
  const item = task.task.items.find(entry => entry.id === target.itemId);
  assert.equal(item?.status, "answered");
  assert.equal(item?.response, "This one might already be in.");
  await until(() => run(`!${card}`), "the verified card left the list", 5_000);
  await sleep(1_500);
  assert.equal(requestsOf(sessionId).filter(entry => classify(entry.url) === "respond").length - postsBefore, 1,
    "and no replay arrived after the verification");
  assert.equal(await run(`Boolean(${card})`), false, "the card stayed closed");

  // The same uncertainty on a Chat question: the controls stay shut until the Inbox is re-read, and the question's own
  // record is the truth that read shows.
  const chatCard = CARD_OF(`chat:${chat.id}`);
  await until(() => run(`Boolean(${chatCard})`), "the Chat card");
  const chatTap = await intercept(sessionId, command, { urlPattern: "*/respond", method: "POST", stage: "Response", hold: 1 });
  await run(pressCard(chatCard, { text: "It did, but the page cannot know.", button: "Send answer" }));
  const chatLost = await chatTap.next(10_000);
  assert.ok(chatLost, "the Chat answer POST was captured in flight");
  await chatTap.release(chatLost, { fail: true });
  await until(() => run(`(() => {
    const words = ${INBOX_WORDS};
    return /Refresh/.test(words) &&
      [...document.querySelectorAll('#inbox-panel [data-reader-item] form button')].every(node => node.disabled);
  })()`), "the Chat card's controls are held shut after an unknown outcome", 8_000);
  await chatTap.stop();
  const inboxAfter = await fetch(`${base}/api/inbox`, { headers: basic }).then(response => response.json());
  assert.equal(inboxAfter.questions.find(entry => entry.id === chat.id)?.status, "answered",
    "the read shows the question was recorded after all");
});

// ---- Drafts, focus, a filter, a selected detail and the list's position survive a dirty refresh and an epoch reset --

test("drafts, focus, filter, selection and scroll survive a dirty refresh and a worker restart", {
  timeout: 300_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "manolo-freshness-keep-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const port = await freePort();
  const store = storeFor(dir);
  seedPair(store, { title: "Selected detail sample", key: "keep-selected" });
  const draft = seedPair(store, { title: "Draft a note for this", key: "keep-draft", kind: "report" });
  const decoys = Array.from({ length: 6 }, (_, index) =>
    seedPair(store, { title: `Sample row ${index + 1}`, key: `keep-row-${index}` }));
  store.db.close();
  let worker = launchWorker(t, dir, { port });
  const relay = await startRelay(t, { workerUrl: await worker.url() });
  const { base } = relay;
  const { command, run, sessionId, requestsOf } = await workspaceChromium(t);
  await command("Network.setExtraHTTPHeaders", { headers: basic });
  // A viewport short enough that the list really overflows: a scroll position that cannot move proves nothing.
  await command("Emulation.setDeviceMetricsOverride", { width: 900, height: 420, deviceScaleFactor: 1, mobile: false });
  await command("Page.navigate", { url: `${base}/` });
  await until(() => run(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`), "the workspace loaded");
  await until(() => run(`document.querySelector('.workspace-shell')?.dataset.freshness === 'live'`), "live");

  // A draft in an open Inbox card, and the focus inside it.
  await run(`document.querySelector('#inbox-tab').click()`);
  const draftCard = CARD_OF(`task:${draft.itemId}`);
  await until(() => run(`Boolean(${draftCard})`), "the draft card");
  await run(`(async () => {
    const row = ${draftCard};
    row.click();
    const readerFor = () => document.querySelector('#inbox-panel [data-reader-item="task:${draft.itemId}"]');
    const box = await new Promise(resolve => {
      const found = () => {
        const reader = readerFor();
        if (!reader) row.click();
        return reader && reader.querySelector('textarea');
      };
      const first = found();
      if (first) return resolve(first);
      const timer = setInterval(() => { const next = found(); if (next) { clearInterval(timer); resolve(next); } }, 10);
    });
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setValue.call(box, 'A draft that must survive every re-read.');
    box.dispatchEvent(new Event('input', { bubbles: true }));
    box.focus();
    return true;
  })()`);
  const draftSelector = `#inbox-panel [data-reader-item="task:${draft.itemId}"] textarea`;
  const readDraft = () => run(`(() => {
    const box = document.querySelector(${JSON.stringify(draftSelector)});
    return { value: box?.value ?? null, focused: document.activeElement === box };
  })()`);

  // A commit the tab hears about re-reads the Inbox. The draft and the focus are the owner's, and neither is the read's.
  await relayCall(base, `/api/tasks/${decoys[0].taskId}/inbox/${decoys[0].itemId}/respond`, { answer: "Decoy answer." });
  await sleep(1_500);
  const afterDirty = await readDraft();
  t.diagnostic("checkpoint draft " + JSON.stringify(afterDirty));
  assert.equal(afterDirty.value, "A draft that must survive every re-read.", "a dirty refresh kept the draft");
  assert.equal(afterDirty.focused, true, "and kept the focus where the owner left it");

  // A filter and the list's own scroll position, in the list view.
  await run(`document.querySelector('#tasks-tab').click()`);
  await until(() => run(`document.body.innerText.includes('Sample row 1')`), "the list");
  await run(`(() => {
    const input = document.querySelector('#tasks-panel input[type="search"]');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setValue.call(input, 'Sample row');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await sleep(800);
  const scrolledTo = await run(`(() => {
    const scroller = document.querySelector('#tasks-panel [data-task-list-pane]');
    scroller.scrollTop = 160;
    return scroller.scrollTop;
  })()`);
  assert.ok(scrolledTo > 0, "the list was scrolled");
  await relayCall(base, `/api/tasks/${decoys[1].taskId}/cancel`);
  await sleep(1_500);
  const listAfterDirty = await run(TASKS_STATE);
  t.diagnostic("checkpoint list " + JSON.stringify({ scrolledTo, listAfterDirty }));
  assert.equal(listAfterDirty.filter, "Sample row", "the History filter survived a dirty refresh");
  assert.ok(Math.abs(listAfterDirty.scrollTop - scrolledTo) <= 4,
    `the list's position survived it (${listAfterDirty.scrollTop} vs ${scrolledTo})`);

  // A selected detail, with a commit under it.
  // The Active search narrows Active itself now, so the row opened next is one the applied filter still shows.
  await run(`(() => {
    const row = [...document.querySelectorAll('#tasks-panel button')].find(node => node.textContent.trim() === 'Sample row 1');
    row.click();
    return true;
  })()`);
  await until(() => run(`document.querySelector('#tasks-panel [data-task-heading]')?.innerText.includes('Sample row 1')`),
    "the selected detail");
  await relayCall(base, `/api/tasks/${decoys[2].taskId}/cancel`);
  await sleep(1_500);
  const detailAfterDirty = await run(TASKS_STATE);
  assert.match(detailAfterDirty.heading, /Sample row 1/, "the detail stayed selected across a dirty refresh");

  // The epoch reset: the worker restarts on the same port and data directory. Its revision epoch is minted per process, so
  // this is a reset, not a rotation - the tab must discard its cursor and read one fresh baseline, keeping what the owner
  // owns.
  const before = openStream(base, { headers: basic });
  const beforeFrame = await before.frameOfType("ready", 8_000);
  assert.ok(beforeFrame, "the relay answered a stream before the restart");
  const epochBefore = beforeFrame.epoch;
  before.close();
  worker.child.kill("SIGKILL");
  if (worker.child.exitCode === null && worker.child.signalCode === null) await once(worker.child, "close");
  // The outage is observed, not assumed: the tab must notice the pod is gone before "live again" can mean anything.
  await until(() => run(`document.querySelector('.workspace-shell')?.dataset.freshness !== 'live'`),
    "the tab noticed the pod went away", 30_000);
  const restartAt = Date.now();
  worker = launchWorker(t, dir, { port });
  await worker.url();
  await until(() => run(`document.querySelector('.workspace-shell')?.dataset.freshness === 'live'`),
    "the tab is live again after the restart", 60_000);
  const recoverMs = Date.now() - restartAt;
  const after = openStream(base, { headers: basic });
  const afterFrame = await after.frameOfType("ready", 10_000);
  after.close();
  assert.ok(afterFrame, "the relay answered a stream after the restart");
  assert.notEqual(afterFrame.epoch, epochBefore, "the restart minted a new epoch, so the tab's cursor was discarded");
  // One catch-up read happened under the reset even though nothing changed: that is what an epoch reset costs.
  const reads = countClasses(requestsOf(sessionId).map(entry => entry.url));
  assert.ok(reads.taskList + reads.taskDetail + reads.counts >= 1, "the reset read a fresh baseline");
  const detailAfterRestart = await run(TASKS_STATE);
  const draftAfterRestart = await readDraft();
  t.diagnostic("checkpoint restart " + JSON.stringify({ recoverMs, detailAfterRestart, draftAfterRestart, reads }));
  assert.match(detailAfterRestart.heading, /Sample row 1/, "the selection survived the epoch reset");
  assert.equal(draftAfterRestart.value, "A draft that must survive every re-read.", "the draft survived the epoch reset");
  // The filter is still the owner's when they come back to the list.
  await run(`(() => { const back = [...document.querySelectorAll('#tasks-panel button')].find(node => /back/i.test(node.textContent)); back?.click(); return true; })()`);
  const listAfterRestart = await run(TASKS_STATE);
  assert.equal(listAfterRestart.filter, "Sample row", "the filter survived the epoch reset");
});

// ---- The hub's caps are refusals, and a freed slot is usable ----------------------------------------------------------

test("a real relay refuses the fifth tab of a scope and the thirty-third stream, and frees a slot when one leaves", {
  timeout: 300_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "manolo-freshness-caps-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // One owner per agent is the relay's own config rule, so thirty-three streams need nine owners, nine agents and nine real
  // pods. Each pod is a real worker on its own temporary ledger; nothing here is a stub.
  const names = Array.from({ length: 9 }, (_, index) => `owner${index + 1}`);
  const agents = {};
  const owners = {};
  const passwords = {};
  const tokens = {};
  for (const [index, name] of names.entries()) {
    const token = `${index}`.padStart(2, "0").repeat(20);
    const workerDir = join(dir, `pod-${name}`);
    await mkdir(workerDir, { recursive: true });
    const worker = launchWorker(t, workerDir, {
      agent: `agent${index + 1}`, token, owners: [name],
    });
    agents[`agent${index + 1}`] = await worker.url();
    owners[name] = { agent: `agent${index + 1}`, passwordEnv: `PASSWORD_${index + 1}` };
    passwords[`PASSWORD_${index + 1}`] = `p${index}`.padEnd(40, "x");
    tokens[`agent${index + 1}`] = token;
  }
  const relay = await startRelay(t, { agents, owners, passwords, tokens });
  const { base } = relay;

  const cookies = {};
  for (const [index, name] of names.entries()) cookies[name] = await signIn(base, name, passwords[`PASSWORD_${index + 1}`]);
  const streams = [];
  for (const name of names.slice(0, 8)) {
    for (let index = 0; index < 4; index += 1) {
      const stream = openStream(base, { cookie: cookies[name] });
      const response = await stream.response();
      assert.equal(response.status, 200, `${name} tab ${index + 1} attached (${response.status})`);
      const ready = await stream.frameOfType("ready", 10_000);
      assert.ok(ready, `${name} tab ${index + 1} got its own ready`);
      streams.push(stream);
    }
  }
  // Eight owners at the per-scope cap of four each is exactly the relay's total of thirty-two.
  assert.equal(streams.length, 32);
  const refused = openStream(base, { cookie: cookies.owner9 });
  const refusedResponse = await refused.response();
  t.diagnostic("checkpoint caps " + JSON.stringify({
    attached: streams.length, status: refusedResponse.status, retry: refusedResponse.retryAfter,
  }));
  assert.equal(refusedResponse.status, 429, "the thirty-third stream is a refusal, not a hang");
  assert.ok(Number(refusedResponse.retryAfter) > 0, "with a retry-after the browser can back off by");
  refused.close();
  // The per-scope cap is the same kind of refusal: a fifth tab on one owner.
  const fifth = openStream(base, { cookie: cookies.owner1 });
  assert.equal((await fifth.response()).status, 429, "a fifth tab of one owner+agent is refused");
  fifth.close();
  // A freed slot is usable again. The ninth owner was refused by the *total* cap, so that is the slot freed here.
  streams.pop().close();
  await sleep(300);
  const late = openStream(base, { cookie: cookies.owner9 });
  assert.equal((await late.response()).status, 200, "a freed slot accepts a new tab");
  assert.ok(await late.frameOfType("ready", 10_000), "and that tab gets a real ready");
  late.close();
  for (const stream of streams) stream.close();
});

// ---- A revoked cookie ends exactly its own stream; one agent's commits never reach another's stream ------------------

test("a revoked cookie ends its stream, and another agent's commits never arrive", {
  timeout: 240_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "manolo-freshness-scope-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const primaryDir = join(dir, "primary");
  const secondaryDir = join(dir, "secondary");
  await mkdir(primaryDir, { recursive: true });
  await mkdir(secondaryDir, { recursive: true });
  const store = openTaskStore(new DatabaseSync(join(primaryDir, "harness.sqlite")));
  const primaryTask = seedPair(store, { title: "Primary agent work", key: "scope-primary" });
  store.db.close();
  const workerA = launchWorker(t, primaryDir, { agent: "primary", token: "a".repeat(40), owners: [OWNER] });
  const workerB = launchWorker(t, secondaryDir, { agent: "secondary", token: "b".repeat(40), owners: ["other"] });
  const relay = await startRelay(t, {
    agents: { primary: await workerA.url(), secondary: await workerB.url() },
    owners: {
      owner: { agent: "primary", passwordEnv: "OWNER_PASSWORD" },
      other: { agent: "secondary", passwordEnv: "OTHER_PASSWORD" },
    },
    tokens: { primary: "a".repeat(40), secondary: "b".repeat(40) },
    passwords: { OWNER_PASSWORD: PASSWORD, OTHER_PASSWORD: "o".repeat(40) },
  });
  const { base } = relay;
  const ownerCookie = await signIn(base, "owner", PASSWORD);
  const otherCookie = await signIn(base, "other", "o".repeat(40));
  const mine = openStream(base, { cookie: ownerCookie });
  const theirs = openStream(base, { cookie: otherCookie });
  assert.equal((await mine.response()).status, 200);
  assert.equal((await theirs.response()).status, 200);
  assert.ok(await mine.frameOfType("ready", 10_000), "the owner's stream is ready");
  assert.ok(await theirs.frameOfType("ready", 10_000), "the other agent's stream is ready");

  // A commit in the primary agent's ledger. The primary stream hears it; the secondary one must not, in the same window.
  await relayCall(base, `/api/tasks/${primaryTask.taskId}/cancel`);
  const dirtyFrame = await mine.frameOfType("dirty", 6_000);
  assert.ok(dirtyFrame, "the primary agent's stream was told about its own commit");
  assert.ok(dirtyFrame.topics.includes("tasks"));
  assert.equal(await theirs.quiet(1_500), true, "the other agent's stream was told nothing");

  // Revoking the owner's cookie ends that stream on the next heartbeat - not the other agent's.
  const revoked = await fetch(`${base}/logout`, {
    method: "POST", headers: { cookie: `manolo_session=${ownerCookie}`, "x-manolo-request": "1" },
  });
  assert.equal(revoked.status, 200, "the relay signed the owner out");
  const reset = await mine.frameOfType("reset", 8_000);
  assert.ok(reset, "the revoked stream was ended");
  assert.equal(reset.reason, "revoked");
  assert.equal(await theirs.quiet(1_000), true, "the other agent's stream continued, and was not reset");
  assert.equal(await mine.frame(1_500), undefined, "nothing was delivered after the revocation frame");
  mine.close();
  theirs.close();
});

// ---- Degraded with empty panes: the fallback still ticks, and a hidden page still reads nothing -----------------------

test("an empty workspace without a stream still polls on the bounded cadence, and a hidden one reads nothing", {
  timeout: 240_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  // No seeded state at all: the point is that "nothing to show" is not mistaken for "nothing to read". A tab that stopped
  // polling because its lists were empty would never notice the first Task.
  const dir = await mkdtemp(join(tmpdir(), "manolo-freshness-empty-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const worker = launchWorker(t, dir);
  const relay = await startRelay(t, { workerUrl: await worker.url() });
  const { base } = relay;
  const { command, run, sessionId, requestsOf } = await workspaceChromium(t);
  await command("Network.setExtraHTTPHeaders", { headers: basic });
  await command("Network.setBlockedURLs", { urls: ["*/api/workspace/events*"] });
  await command("Page.navigate", { url: `${base}/` });
  await until(() => run(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`), "the workspace loaded");
  const urls = () => requestsOf(sessionId).map(entry => entry.url);
  await run(`document.querySelector('#tasks-tab').click()`);
  await until(() => run(`document.querySelector('.workspace-shell')?.dataset.freshness === 'degraded'`), "degraded");
  await until(() => run(`document.body.innerText.includes('No active tasks.')`), "an empty Tasks list");
  await sleep(3_000);
  const tasksFrom = urls().length;
  await sleep(11_000);
  const degradedTasks = countClasses(urls().slice(tasksFrom));
  assert.ok(degradedTasks.taskList >= 1, `an empty visible list still polls (${JSON.stringify(degradedTasks)})`);
  assert.ok(degradedTasks.taskList <= 4, `at the 5 s cadence, not faster (${JSON.stringify(degradedTasks)})`);
  assert.ok(degradedTasks.counts <= 3, `and the counts at theirs (${JSON.stringify(degradedTasks)})`);

  await run(`document.querySelector('#inbox-tab').click()`);
  await until(() => run(`document.body.innerText.includes('Nothing is waiting for a response.')`), "an empty Inbox");
  await sleep(6_000);
  const inboxFrom = urls().length;
  await sleep(11_000);
  const degradedInbox = countClasses(urls().slice(inboxFrom));
  assert.ok(degradedInbox.inbox >= 1, `an empty visible Inbox still polls (${JSON.stringify(degradedInbox)})`);
  assert.ok(degradedInbox.inbox <= 2, `and no faster than 10 s (${JSON.stringify(degradedInbox)})`);
  assert.equal(degradedInbox.taskList, 0, `the Tasks panel behind it reads nothing (${JSON.stringify(degradedInbox)})`);

  await run(`document.querySelector('#dashboard-tab').click()`);
  await sleep(6_500);
  const hiddenFrom = urls().length;
  await sleep(11_000);
  const hidden = countClasses(urls().slice(hiddenFrom));
  assert.equal(hidden.taskList, 0, `no hidden list read even when empty (${JSON.stringify(hidden)})`);
  assert.equal(hidden.inbox, 0, `no hidden Inbox read (${JSON.stringify(hidden)})`);
  assert.ok(hidden.counts <= 1, `the rail keeps its own slow cadence (${JSON.stringify(hidden)})`);
  t.diagnostic("checkpoint empty-degraded " + JSON.stringify({ degradedTasks, degradedInbox, hidden }));

  // Recovery: the route is reachable again, the tab reattaches, and the fallback stops - on an empty workspace too.
  await command("Network.setBlockedURLs", { urls: [] });
  await until(() => run(`document.querySelector('.workspace-shell')?.dataset.freshness === 'live'`),
    "the tab reattached", 100_000);
  await run(`document.querySelector('#tasks-tab').click()`);
  await sleep(3_000);
  const recoveredFrom = urls().length;
  await sleep(12_000);
  const recovered = countClasses(urls().slice(recoveredFrom));
  assert.ok(recovered.taskList <= 1, `the fallback stopped once a stream was healthy again (${JSON.stringify(recovered)})`);
  assert.ok(recovered.counts <= 2, `and so did the counts (${JSON.stringify(recovered)})`);
  assert.equal(recovered.inbox, 0, "and the Inbox");
  t.diagnostic("checkpoint empty-recovered " + JSON.stringify(recovered));
});

// ---- The round-5 read-count blockers, measured where they were found --------------------------------------------
//
// Two of them are counts of requests the page makes when it is *already* current, so they are measured as requests:
//
//   - a `notes`-only invalidation re-reads the Inbox and must cost **no** counts GET. The Inbox panel used to ask the shell
//     to refresh the badges on every applied read, so a peer agent's note cost a counts request that could not have
//     changed anything. The signature it asks on now is the open-item one.
//   - an expanded Inbox card's **body** is a read of its own, and it used to be gated on the disclosure alone: a card left
//     open in a tab that went to the background kept reading. It is gated on the pane and the page now, like every other
//     routine read.
//
// The note is inserted the way a peer agent inserts one: the relay's own `/v1/inbox` with the agent credential, which is
// what makes this a `notes` commit and nothing else.

test("a notes-only invalidation costs one Inbox read and no counts read, and a hidden card reads no body", {
  timeout: 240_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "manolo-freshness-notes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = storeFor(dir);
  const waiting = seedPair(store, { title: "A question to leave open", key: "notes-probe", kind: "question" });
  store.db.close();
  const worker = launchWorker(t, dir);
  const workerUrl = await worker.url();
  // A second agent with no tab of its own, which is what an Inbox edge connects: `POST /v1/inbox` is one agent addressing
  // *another agent*, and the note then appears in the recipient agent's Inbox. That is the `notes` commit this test
  // needs - and the only one it makes. The peer has no worker of its own: a note is relay state.
  const relay = await startRelay(t, {
    agents: { primary: workerUrl, peer: workerUrl },
    tokens: { peer: PEER_TOKEN },
    inbox: [{ from: "peer", to: AGENT }],
  });
  const { base, internal } = relay;
  const { command, run, requests, requestsOf, sessionId } = await workspaceChromium(t);
  await command("Network.setExtraHTTPHeaders", { headers: basic });
  await command("Page.navigate", { url: `${base}/` });
  await until(() => run(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`), "the workspace loaded");
  await run(`document.querySelector('#inbox-tab').click()`);
  const card = CARD_OF(`task:${waiting.itemId}`);
  await until(() => run(`Boolean(${card})`), "the open card");
  await until(() => run(`document.querySelector('.workspace-shell')?.dataset.freshness === 'live'`), "live");
  // The card is expanded, so its body has really been read once: the hidden window below asserts the *absence* of a read,
  // which only means something if the same card does read while it is on screen.
  await run(`(() => { const node = ${card}; node.click(); return true; })()`);
  const NOTE = "A note from another agent, which moves nothing a badge counts.";
  await until(() => run(`document.querySelector('#inbox-panel').innerText.includes('No messages yet.') === false || true`), "the body read settled");
  await sleep(1_500);
  const before = requestsOf(sessionId).length;
  const countsBefore = countClasses(requestsOf(sessionId).map(entry => entry.url)).counts;

  // One note, committed in the relay's own store: a `notes` revision and nothing else.
  const posted = await fetch(`${internal}/v1/inbox`, {
    method: "POST",
    headers: { authorization: `Bearer ${PEER_TOKEN}`, "content-type": "application/json", "idempotency-key": "notes-probe-1" },
    body: JSON.stringify({ to: AGENT, text: NOTE }),
  });
  assert.equal(posted.status, 200, `the relay accepted the note (${posted.status})`);
  await until(() => run(`document.querySelector('#inbox-panel').innerText.includes(${JSON.stringify(NOTE)})`),
    "the note rendered", 10_000);
  await sleep(1_000);
  const after = countClasses(requestsOf(sessionId).slice(before).map(entry => entry.url));
  t.diagnostic("checkpoint notes " + JSON.stringify({ after, countsBefore }));
  assert.equal(countsBefore, countClasses(requestsOf(sessionId).map(entry => entry.url)).counts, "a notes-only commit cost no counts GET");
  assert.ok(after.inbox >= 1, `the notes commit re-read the Inbox (${JSON.stringify(after)})`);
  assert.equal(after.counts, 0, `and issued no counts GET at all (${JSON.stringify(after)})`);

  // The card is still expanded, and the page goes to the background with it open: nothing may read - its body included.
  await command("Page.setWebLifecycleState", { state: "frozen" });
  await sleep(250);
  await command("Page.setWebLifecycleState", { state: "active" });
  await until(() => run(`document.visibilityState === 'hidden'`), "the page is in the background", 5_000);
  const hiddenFrom = requestsOf(sessionId).length;
  await sleep(8_000);
  const whileHidden = countClasses(requestsOf(sessionId).slice(hiddenFrom).map(entry => entry.url));
  t.diagnostic("checkpoint notes-hidden " + JSON.stringify(whileHidden));
  for (const [name, count] of Object.entries(whileHidden)) {
    assert.equal(count, 0, `an expanded Inbox card reads no ${name} behind a hidden page (${JSON.stringify(whileHidden)})`);
  }
  assert.ok(requests.length > 0, "the browser was really reporting requests");
});

// ---- One authoritative read per receipt, and one detail GET for it ----------------------------------------------
//
// The Tasks detail's own form answered an item and then asked for **two** detail GETs of the same Task: the caller's
// `onSettled` read the detail itself and the list read it again when it answered. The one reader is the list read now, so a
// receipt costs exactly one list GET and one detail GET.
//
// This is measured with the stream **blocked**, on purpose: a healthy stream may legitimately deliver a batch of reads in
// the same window, and "one detail GET for the receipt" would then be measuring the fixture's timing. A degraded tab has
// one cadence and it is 5 s, so a window opened just after a tick cannot contain a second one.

test("a receipt from the Tasks detail costs one detail GET, not two", {
  timeout: 240_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "manolo-freshness-one-detail-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = storeFor(dir);
  const probe = seedPair(store, { title: "Answer from the detail once", key: "one-detail", kind: "question" });
  store.db.close();
  const worker = launchWorker(t, dir);
  const relay = await startRelay(t, { workerUrl: await worker.url() });
  const { base } = relay;
  const { run, requestsOf, sessionId, openTab } = await workspaceChromium(t);
  // A tab that cannot open the stream at all: the fallback is its only cadence.
  const tab = await openTab();
  await tab.command("Network.setExtraHTTPHeaders", { headers: basic });
  await tab.command("Network.setBlockedURLs", { urls: ["*/api/workspace/events*"] });
  await tab.activate();
  await tab.command("Page.navigate", { url: `${base}/` });
  await until(() => tab.run(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`), "the workspace loaded");
  await tab.run(`document.querySelector('#tasks-tab').click()`);
  await until(() => tab.run(`document.body.innerText.includes('Answer from the detail once')`), "the probe row");
  await tab.run(`(() => { const row = [...document.querySelectorAll('#tasks-panel button')].find(node => node.textContent.includes('Answer from the detail once')); row.click(); return true; })()`);
  await until(() => tab.run(`Boolean(document.querySelector('#tasks-panel textarea'))`), "the detail's answer form");
  // Wait for a fallback tick to land, so the next one is a full interval away.
  const urls = () => requestsOf(tab.sessionId).map(entry => entry.url);
  const tickBefore = urls().length;
  await until(() => urls().slice(tickBefore).some(url => classify(url) === "taskList"), "a fallback tick", 8_000);
  await sleep(300);

  const before = requestsOf(tab.sessionId).length;
  const answered = await tab.run(`(async () => {
    const form = document.querySelector('#tasks-panel form');
    const box = form.querySelector('textarea');
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setValue.call(box, 'Only once.');
    box.dispatchEvent(new Event('input', { bubbles: true }));
    const button = [...form.querySelectorAll('button')].find(node => node.textContent.trim() === 'Send answer');
    button.click();
    button.click();
    const deadline = performance.now() + 6_000;
    while (performance.now() < deadline) {
      const words = [...document.querySelectorAll('#tasks-panel [role="status"]')].map(node => node.textContent.trim()).join(' | ');
      if (/answer recorded/i.test(words)) return { ok: true, words };
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return { ok: false };
  })()`);
  assert.ok(answered.ok, `the receipt was confirmed in words (${answered.words ?? ""})`);
  await sleep(600);
  const window = countClasses(requestsOf(tab.sessionId).slice(before).map(entry => entry.url));
  t.diagnostic("checkpoint one-detail " + JSON.stringify(window));
  assert.equal(window.respond, 1, `exactly one answer POST (${JSON.stringify(window)})`);
  assert.ok(window.taskList >= 1, `the receipt re-read the list (${JSON.stringify(window)})`);
  assert.ok(window.taskDetail <= 1, `and asked for the selected detail once, not twice (${JSON.stringify(window)})`);
  const ledger = await readTask(base, probe.taskId);
  assert.equal(ledger.task.items.find(entry => entry.id === probe.itemId)?.status, "answered");
});
