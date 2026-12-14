import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { workspaceChromium } from "../fixtures/workspace-chromium.mjs";
import { AGENT, basic, builtDir, launchWorker, scopeOf, startRelay, until } from "../fixtures/workspace-freshness.mjs";
import { openTaskStore } from "../src/task-store.mjs";

// The Inbox polish slice, measured in the built export against a real relay and a real worker:
//
//   - the comment marker is a hover affordance: quiet at rest, shown for the hovered block, shown on a visible keyboard focus,
//     kept by a block that holds a comment - still reachable (and still shown) at 420 px, and shown for *every* block on a
//     device whose pointer is coarse and cannot hover, which is a touch tablet wider than the breakpoint;
//   - the Resolved group lists Task items the ledger closed, under the open rows, each with its kind, its title, a relative
//     time whose exact value is the row's `title`, and the outcome the ledger recorded;
//   - `/?inbox=<cardKey>` opens the Inbox on exactly that row, survives a reload, follows a same-document navigation, honours a
//     repeat link to the key the address already names, clears the target when a location names none, takes no focus on a
//     desktop *or a phone*, and says "not available" - rather than inventing a card - when the key names nothing here;
//   - a link to a row behind the Resolved group opens that group once, and the owner can close it and keep it closed.
//
// Everything is synthetic: one owner, one agent, a temporary ledger this test seeds. Opt-in, like the other built-export
// tests: `MANOLO_NEXT_WORKSPACE_DIR=web/out`.

const WIDE = { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false };
const NARROW = { width: 420, height: 860, deviceScaleFactor: 1, mobile: false };
const T0 = 1_700_000_000_000;

// One running Task with an admitted submission, the state a park needs.
function seed(dir) {
  const store = openTaskStore(new DatabaseSync(join(dir, "harness.sqlite")));
  const scope = scopeOf("owner");
  let ticket = 0;
  const base = {
    owner: "owner", agent: AGENT, scope, originTurnId: "turn-origin", input: "Synthetic work",
    finishRequired: false, now: T0,
  };
  const running = (title) => {
    ticket += 1;
    const task = store.create({ ...base, title, key: `seed-${ticket}`, now: T0 + ticket });
    const claimed = store.claim(T0 + ticket);
    assert.equal(claimed.id, task.id, "the seed claims the row it just created");
    const submissionId = `submission-${ticket}`;
    store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId, now: T0 + ticket });
    return { taskId: task.id, executionId: claimed.execution_id, submissionId };
  };
  const parked = (claim, { kind, title, body }) => {
    ticket += 1;
    const item = store.park({
      ...claim, kind, title, body, key: `park-${ticket}`, submissionId: claim.submissionId, now: T0 + 100 + ticket,
    });
    return { ...claim, itemId: item.itemId };
  };
  // An open report whose body has several blocks, so the rail has one marker per block to observe.
  const report = parked(running("Compare the two frames"), {
    kind: "report",
    title: "Compare the two frames",
    body: [
      "## Findings",
      "The first frame is warm and the second is cool, so the two are not the same exposure.",
      "The highlight is blown in the second frame, which is what the summary says as well.",
      "Nothing else in the set changes between them.",
    ].join("\n\n"),
  });
  const openQuestion = parked(running("Which day suits the visit"), {
    kind: "question", title: "Which day suits the visit", body: "The van is booked on Friday unless you prefer Saturday.",
  });
  const answered = parked(running("Which hall for the meeting"), {
    kind: "question", title: "Which hall for the meeting", body: "The small hall is free from ten, the large one from noon.",
  });
  store.respond(scope, answered.itemId, "The small hall at ten.", T0 + 500);
  // The response queues the Task for a resume. Stopping it keeps the queue clean for the next fixture: nothing here runs a
  // scheduler, so a queued row would otherwise be the one the next `claim` picks.
  store.cancel(scope, answered.taskId, T0 + 550);
  const declined = parked(running("Review the electricity tariff"), {
    kind: "report", title: "Review the electricity tariff", body: "Two tariffs, one fixed and one variable, both quoted below.",
  });
  store.respond(scope, declined.itemId, null, T0 + 600);
  store.db.close();
  return {
    report, openQuestion, answered, declined,
    // A key this ledger does not hold, in the shape a link would use.
    unknownTask: "f".repeat(32),
  };
}

// One page, one fixture: a real worker over the seeded ledger, a real relay in front of it, and one headless browser. The
// address is a function of the seed, because the link a test opens is one of the keys the seed minted.
async function open(t, { metrics = WIDE, path = () => "/" } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "manolo-inbox-polish-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const seeded = seed(dir);
  const worker = launchWorker(t, dir);
  const relay = await startRelay(t, { workerUrl: await worker.url() });
  const { command, run, requests } = await workspaceChromium(t);
  await command("Network.setExtraHTTPHeaders", { headers: basic });
  await command("Emulation.setDeviceMetricsOverride", metrics);
  const wait = async (js, label, attempts = 300) => {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  await command("Page.navigate", { url: `${relay.base}${path(seeded)}` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, "the workspace did not load");
  return { base: relay.base, command, dir, requests, run, seeded, wait };
}

const markerOf = id => `[...document.querySelectorAll('[data-comment-add]')].find(button => button.dataset.commentAdd === ${JSON.stringify(id)})`;
const markers = `[...document.querySelectorAll('[data-comment-add]')]`;

test("the comment marker is quiet at rest, shown on hover, on a visible focus and for a commented block, and reachable at 420 px", {
  timeout: 180_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  const { command, run, seeded, wait } = await open(t, { path: s => `/?inbox=task:${s.report.itemId}` });
  // The link opened the report, and its body was read: the rail is one marker per commentable block.
  await wait(`${markers}.length >= 3`, "the report's comment markers did not render");

  const states = `[...document.querySelectorAll('[data-comment-add]')].map(button => ({
    id: button.dataset.commentAdd,
    marker: button.dataset.marker,
    opacity: getComputedStyle(button).opacity,
    events: getComputedStyle(button).pointerEvents,
    count: button.querySelector('[data-comment-count]')?.textContent ?? "",
  }))`;
  // 1. At rest: every marker is quiet, and quiet is a paint (opacity 0) plus no hit target, not an absent control - it is
  //    still in the DOM and still in the tab order, which is what keeps Tab working.
  const atRest = await run(states);
  assert.ok(atRest.length >= 3, `the rail has a marker per block (${atRest.length})`);
  for (const marker of atRest) {
    assert.equal(marker.marker, "quiet", `a marker at rest is quiet (${marker.id})`);
    assert.equal(marker.opacity, "0", `a quiet marker is not painted (${marker.id})`);
    assert.equal(marker.events, "none", `a quiet marker is not a hit target (${marker.id})`);
  }
  assert.deepEqual(await run(`[...document.querySelectorAll('[data-comment-add]')].map(button => button.tabIndex >= 0)`),
    atRest.map(() => true), "a quiet marker is still in the tab order");

  // 2. Hovering a block shows that block's marker, and only that one.
  const hovered = atRest[1].id;
  const rect = await run(`(() => {
    const block = document.querySelector('[data-review-block="${hovered}"]');
    block.scrollIntoView({ block: "center" });
    const box = block.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  })()`);
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y });
  await wait(`${markerOf(hovered)}?.dataset.marker === "shown"`, "the hovered block's marker did not show");
  const onHover = await run(states);
  assert.deepEqual(onHover.filter(marker => marker.marker === "shown").map(marker => marker.id), [hovered],
    "exactly the hovered block's marker is shown");
  assert.equal(onHover.find(marker => marker.id === hovered).opacity, "1", "the shown marker is painted");
  assert.equal(onHover.find(marker => marker.id === hovered).events, "auto", "and it can be pressed");

  // 2b. The marker stays up while the pointer crosses from the paragraph into the gutter beside it - the surface holds the
  //     last block it entered - so the walk from the sentence to the `+` never loses the control halfway.
  const gutter = await run(`(() => {
    const box = ${markerOf(hovered)}.getBoundingClientRect();
    const surface = document.querySelector('[data-review-region]').getBoundingClientRect();
    return {
      markerX: box.left + box.width / 2, markerY: box.top + box.height / 2,
      gutterY: Math.min(surface.top + 6, box.top + box.height / 2),
    };
  })()`);
  // Into the gutter beside the paragraph (inside the surface, over no block), then onto the marker itself.
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", x: gutter.markerX, y: gutter.gutterY });
  assert.equal(await run(`${markerOf(hovered)}?.dataset.marker`), "shown", "the marker stayed up over the gutter");
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", x: gutter.markerX, y: gutter.markerY });

  // 3. Leaving the report quiets it again, so the marker belongs to where the pointer is.
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", x: 4, y: 4 });
  await wait(`${markerOf(hovered)}?.dataset.marker === "quiet"`, "the marker stayed shown after the pointer left");

  // 4. Tab reaches a marker, and a keyboard focus paints it. The focus is the browser's own `:focus-visible`, so this is the
  //    path a keyboard user takes rather than a scripted `.focus()`.
  const key = async (type, name, code, virtualKeyCode) => command("Input.dispatchKeyEvent", {
    type, key: name, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode,
  });
  let focused = null;
  for (let attempt = 0; attempt < 80 && focused === null; attempt += 1) {
    await key("keyDown", "Tab", "Tab", 9);
    await key("keyUp", "Tab", "Tab", 9);
    focused = await run(`document.activeElement?.getAttribute('data-comment-add') ?? null`);
  }
  assert.ok(focused, "Tab never reached a comment marker");
  assert.equal(await run(`getComputedStyle(${markerOf(focused)}).opacity`), "1", "a focused marker is painted");
  assert.equal(await run(`${markerOf(focused)}.dataset.marker`), "shown", "and the surface says it is shown");
  assert.equal(await run(`document.activeElement === ${markerOf(focused)}`), true);

  // 5. A block that holds a comment keeps its marker when nothing is hovered and nothing is focused, because the marker is
  //    what says the block was commented on. The comment itself is added the way an owner adds one: press, type, save.
  const commented = focused;
  await run(`${markerOf(commented)}.click()`);
  await wait(`Boolean(document.querySelector('[data-composer-text]'))`, "the composer did not open");
  await run(`(() => {
    const text = document.querySelector('[data-composer-text]');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(text, "This sentence needs a citation.");
    text.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await wait(`!document.querySelector('[data-composer-save]').disabled`, "the save control stayed disabled");
  await run(`document.querySelector('[data-composer-save]').click()`);
  await wait(`Boolean(document.querySelector('[data-comment]'))`, "the comment was not added to the draft");
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", x: 4, y: 4 });
  await run(`document.activeElement.blur()`);
  await wait(`${markerOf(commented)}?.dataset.marker === "shown"`, "a commented block lost its marker");
  const kept = await run(states);
  assert.equal(kept.find(marker => marker.id === commented).count, "1", "the marker counts the comment it now holds");
  assert.equal(kept.find(marker => marker.id === commented).opacity, "1", "a commented block's marker is painted");
  assert.deepEqual(kept.filter(marker => marker.marker === "shown").map(marker => marker.id), [commented],
    "nothing else is shown: the comment is the only reason this one is");

  // 6. A touch screen has no hover to give. Emulating one is emulating exactly that device: `(hover: none)` with a coarse
  //    primary pointer, which is what a tablet wider than 47rem is. There the width rule is not what shows the markers - the
  //    pointer's own capability is - so every marker is drawn, exactly as on a phone, and none of them is left invisible on a
  //    device that cannot point at it. That is asserted here in full; the surface reads the query and the stylesheet repeats it,
  //    so the paint does not wait for the client's first commit.
  await command("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  assert.equal(await run(`matchMedia("(hover: none) and (pointer: coarse)").matches`), true,
    "touch emulation did not report a device whose pointer is coarse and cannot hover");
  await sleep(200);
  const tablet = await run(states);
  assert.deepEqual(tablet.map(marker => marker.marker), tablet.map(() => "shown"),
    `a device that cannot hover shows every marker (${JSON.stringify(tablet)})`);
  assert.deepEqual(tablet.map(marker => marker.opacity), tablet.map(() => "1"), "and every one of them is painted");
  assert.deepEqual(tablet.map(marker => marker.events), tablet.map(() => "auto"), "and every one of them can be pressed");
  // A tap on a paragraph is still the gesture a finger makes, and it quiets nothing: a touch pointer leaves the instant it ends,
  // so a leave cannot be what closes the surface's own state (only a mouse's leave may).
  const touched = atRest.at(-1).id;
  const touchPoint = await run(`(() => {
    const block = document.querySelector('[data-review-block="${touched}"]');
    block.scrollIntoView({ block: "center" });
    const box = block.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  })()`);
  await command("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: touchPoint.x, y: touchPoint.y }] });
  await command("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(200);
  const afterTap = await run(states);
  assert.deepEqual(afterTap.map(marker => marker.marker), afterTap.map(() => "shown"),
    "the tap quieted the markers a touch device can see");
  assert.equal(afterTap.find(marker => marker.id === touched).opacity, "1", "and the tapped block's marker stayed painted");
  await command("Emulation.setTouchEmulationEnabled", { enabled: false });
  await sleep(300);
  // Back on a hovering pointer: the rule is off again, so a quiet marker is quiet - and pointing at its block is what reveals
  // it, which is the whole of the mouse contract.
  assert.equal(await run(`matchMedia("(hover: none) and (pointer: coarse)").matches`), false,
    "the emulation outlived the device it was emulating");
  const backOnAMouse = await run(states);
  const quietOne = backOnAMouse.find(marker => marker.marker === "quiet");
  assert.ok(quietOne, `a hovering device has quiet markers again (${JSON.stringify(backOnAMouse)})`);
  assert.equal(quietOne.opacity, "0", "and a quiet one is not painted");
  const quietPoint = await run(`(() => {
    const block = document.querySelector('[data-review-block="${quietOne.id}"]');
    block.scrollIntoView({ block: "center" });
    const box = block.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  })()`);
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", x: quietPoint.x, y: quietPoint.y });
  await wait(`${markerOf(quietOne.id)}?.dataset.marker === "shown"`, "the pointer no longer reveals a marker");
  assert.equal(await run(`getComputedStyle(${markerOf(quietOne.id)}).opacity`), "1", "and the revealed marker is painted again");
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", x: 4, y: 4 });

  // 7. At 420 px the app is narrow, so every marker is drawn - a phone has no hover to reveal one with, and a control it can
  //    never see is a control it does not have - and Tab still lands on one inside the viewport.
  await command("Emulation.setDeviceMetricsOverride", NARROW);
  await sleep(300);
  const narrowRest = await run(states);
  assert.deepEqual(narrowRest.map(marker => marker.marker), narrowRest.map(() => "shown"),
    `at 420 px every marker is shown (${JSON.stringify(narrowRest)})`);
  assert.deepEqual(narrowRest.map(marker => marker.opacity), narrowRest.map(() => "1"));
  assert.deepEqual(narrowRest.map(marker => marker.events), narrowRest.map(() => "auto"), "and every one can be pressed");
  const reach = await run(`(() => {
    const button = ${markerOf(narrowRest.at(-1).id)};
    button.focus();
    button.scrollIntoView({ block: "center" });
    const box = button.getBoundingClientRect();
    return {
      width: innerWidth, height: innerHeight, top: box.top, bottom: box.bottom, left: box.left, right: box.right,
      opacity: getComputedStyle(button).opacity,
      focused: document.activeElement === button,
      hit: document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest("[data-comment-add]") === button,
    };
  })()`);
  assert.ok(reach.left >= 0 && reach.right <= reach.width, `the marker is inside the viewport at 420 px (${JSON.stringify(reach)})`);
  assert.equal(reach.opacity, "1", "and it is painted when it has the focus");
  assert.equal(reach.focused, true, "a marker at 420 px takes the keyboard focus");
  assert.equal(reach.hit, true, "and the press lands on the marker itself, not on what is behind it");
  t.diagnostic("marker at 420 px " + JSON.stringify(reach));
});

test("the Resolved group lists closed Task items under the open ones, with kind, title, when and outcome", {
  timeout: 180_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  const { run, seeded, wait } = await open(t);
  await run(`document.querySelector('#inbox-tab').click()`);
  await wait(`Boolean(document.querySelector('#inbox-panel [data-queue-row]'))`, "the Inbox queue did not render");

  // The rows are behind the group's disclosure, which the owner opens: the group is collapsed by default, not sealed.
  await run(`(() => { const group = document.querySelector('[data-resolved]'); group.open = true; return group.open; })()`);
  await wait(`document.querySelector('[data-resolved]').open`, "the Resolved group did not open");
  assert.equal(await run(`(() => {
    const queue = document.querySelector('[data-queue]');
    const resolved = document.querySelector('[data-resolved]');
    return queue.compareDocumentPosition(resolved) === Node.DOCUMENT_POSITION_FOLLOWING;
  })()`), true, "the Resolved group comes after the open rows");
  assert.deepEqual(await run(`[...document.querySelectorAll('[data-queue] [data-queue-row]')].map(row => row.dataset.state)`),
    ["open", "open"], "the queue holds the open rows only");
  const resolvedOrder = await run(`[...document.querySelectorAll('[data-resolved] [data-queue-row]')].map(row => ({
    card: row.dataset.card,
    state: row.dataset.state,
    kind: row.querySelector('[data-kind-chip]')?.textContent,
    title: row.querySelector('.font-medium')?.textContent,
    when: row.querySelector('[data-when]')?.textContent,
    whenTitle: row.querySelector('[data-when]')?.getAttribute('title'),
    whenDateTime: row.querySelector('[data-when]')?.getAttribute('datetime'),
    meta: row.innerText,
  }))`);
  // Both closed items are here - the one that was answered and the one that was declined - newest resolution first.
  assert.deepEqual(resolvedOrder.map(row => row.card), [`task:${seeded.declined.itemId}`, `task:${seeded.answered.itemId}`]);
  assert.deepEqual(resolvedOrder.map(row => row.state), ["declined", "answered"]);
  assert.deepEqual(resolvedOrder.map(row => row.kind), ["Task report", "Task question"]);
  assert.deepEqual(resolvedOrder.map(row => row.title), ["Review the electricity tariff", "Which hall for the meeting"]);
  // When: a relative age on the row, and the exact time as its `title` - both from the ledger's recorded response.
  assert.match(resolvedOrder[0].when, /^(just now|\d+mo|\d+[dhm])$/);
  assert.equal(Number.isFinite(Date.parse(resolvedOrder[0].whenTitle)), true, `the row carries an absolute time (${resolvedOrder[0].whenTitle})`);
  assert.deepEqual(resolvedOrder.map(row => row.whenDateTime), [
    new Date(T0 + 600).toISOString(), new Date(T0 + 500).toISOString(),
  ], "each row is dated by the response the ledger recorded");
  assert.notEqual(resolvedOrder[0].when, undefined, "a resolved row says when");
  // Outcome: the word the ledger recorded, on the row, beside the Task it belonged to.
  assert.match(resolvedOrder[0].meta, /Declined/);
  assert.match(resolvedOrder[1].meta, /Answered/);
  // An open row carries no outcome word: it has not ended.
  for (const text of await run(`[...document.querySelectorAll('[data-queue] [data-queue-row]')].map(row => row.innerText)`)) {
    assert.doesNotMatch(text, /Answered|Declined|Cancelled/);
  }
  // A closed row still opens: reading one is what a person comes back for.
  await run(`document.querySelector('[data-resolved] [data-queue-row]').click()`);
  await wait(`Boolean(document.querySelector('[data-reader-item="task:${seeded.declined.itemId}"]'))`,
    "a resolved row did not open its reading pane");
  assert.equal(await run(`document.querySelector('[data-reader-item]').innerText.includes("Review the electricity tariff")`), true);
});

test("a link to a resolved row opens the group once, and the owner can close it again", {
  timeout: 180_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  const { command, run, seeded, wait } = await open(t, { path: s => `/?inbox=task:${s.answered.itemId}` });
  // The link names a row that lives behind the disclosure, so the disclosure is open when the page arrives: the row it named
  // has to be on the screen it named, selected, and inside that group.
  await wait(`document.querySelector('[data-resolved]')?.open === true`, "the link did not open the resolved group");
  assert.equal(await run(`document.querySelector('[data-queue-row][aria-current="true"]')?.closest('[data-resolved]') !== null`),
    true, "the selected row is the resolved one the link named");

  // ...and it is the owner's disclosure, not the link's: closing it closes it, and it stays closed. The link's force is
  // one-shot state, not a derivation re-applied on every render - and the place the derivation showed was a remount, where a
  // derived `open` re-opened a group the owner had already answered. On a phone the queue is unmounted while a row is read, so
  // crossing the breakpoint and coming back is exactly that remount.
  await run(`(() => { const group = document.querySelector('[data-resolved]'); group.open = false; return group.open; })()`);
  await sleep(200);
  assert.equal(await run(`document.querySelector('[data-resolved]').open`), false, "the owner could not close the group a link opened");
  await command("Emulation.setDeviceMetricsOverride", NARROW);
  await sleep(300);
  await command("Emulation.setDeviceMetricsOverride", WIDE);
  await wait(`Boolean(document.querySelector('[data-resolved]'))`, "the queue did not come back across the breakpoint");
  await sleep(200);
  assert.equal(await run(`document.querySelector('[data-resolved]').open`), false,
    "the group re-opened itself when the queue was remounted");

  // The closed rows are still there and still pressable: closing the group hides them, it does not retire them.
  await run(`(() => { const group = document.querySelector('[data-resolved]'); group.open = true; return group.open; })()`);
  await wait(`Boolean(document.querySelector('[data-resolved] [data-queue-row]'))`, "the resolved rows were lost");
});

test("a link opens the row it names, survives a reload and a same-document navigation, and is honest about a row it cannot find", {
  timeout: 180_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  const { base, command, run, seeded, wait } = await open(t, { path: s => `/?inbox=task:${s.openQuestion.itemId}` });
  const selected = `document.querySelector('[data-queue-row][aria-current="true"]')?.dataset.card`;
  // The link opens the Inbox itself, on exactly that row.
  await wait(`Boolean(document.querySelector('#inbox-panel [data-queue-row]'))`, "the Inbox did not open from the link");
  assert.equal(await run(`document.querySelector('#inbox-tab').getAttribute('aria-selected')`), "true", "the Inbox tab is shown");
  assert.equal(await run(`document.querySelector('#inbox-panel').hidden`), false, "and its panel is visible");
  await wait(`${selected} === "task:${seeded.openQuestion.itemId}"`, "the linked row was not selected");
  await wait(`Boolean(document.querySelector('[data-reader-item="task:${seeded.openQuestion.itemId}"]'))`,
    "the linked row was not opened in the reading pane");
  // Arriving on a link takes no focus: the owner's caret, and a screen reader's cursor, stay where the browser put them.
  assert.equal(await run(`document.activeElement === document.body || document.activeElement === document.documentElement`), true,
    "the link moved the focus");
  // It is in view: the row's own box is inside the scrolling queue.
  assert.equal(await run(`(() => {
    const row = document.querySelector('[data-queue-row][aria-current="true"]');
    const box = row.getBoundingClientRect();
    const pane = document.querySelector('[data-inbox-queue]').getBoundingClientRect();
    return box.top >= pane.top - 1 && box.bottom <= pane.bottom + 1;
  })()`), true, "the linked row is not in view");

  // A repeat link to the key the address already names is a new request, not a prop that never changed: the owner has picked
  // another row since, and the sender pressed the same link again. The location a repeat press names is bit-identical to the
  // one the shell already answered - and a mark on a pushed history entry would be a full page reload, which this app's router
  // performs for an entry it did not write - so the press is made in the document: `manolo:inbox-link` with the key.
  await run(`document.querySelector('[data-queue] [data-queue-row][data-card="task:${seeded.report.itemId}"]').click()`);
  await wait(`${selected} === "task:${seeded.report.itemId}"`, "a row the owner pressed was not selected");
  await run(`(() => {
    dispatchEvent(new CustomEvent("manolo:inbox-link", { detail: { key: "task:${seeded.openQuestion.itemId}" } }));
    return true;
  })()`);
  await wait(`${selected} === "task:${seeded.openQuestion.itemId}"`,
    "a repeat link to the row the address already named was ignored");

  // A hard reload lands in the same place, because the address bar still says so.
  const hash = `task:${seeded.answered.itemId}`;
  await command("Page.navigate", { url: `${base}/?inbox=${hash}` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, "the reloaded workspace did not load");
  // A resolved row lives behind the group's disclosure, and the link opens it: the row is selected *and* shown. Those are two
  // commits - the row is selected by the render that first holds the cards, and the group is opened by the effect that render
  // schedules - so the wait asks for both. Asking for the selection alone and then reading `open` once loses that race.
  await wait(`${selected} === ${JSON.stringify(hash)} && Boolean(document.querySelector('[data-resolved]')?.open)`,
    "the reload did not open the linked row inside the resolved group");
  // ...and the row it names is not merely in the group's list: it is on screen, which is the one thing the group being open
  // is for.
  assert.equal(await run(`(() => {
    const row = document.querySelector('[data-queue-row][aria-current="true"]');
    return Boolean(row.closest('[data-resolved]')) && row.checkVisibility({ checkVisibilityCSS: true });
  })()`), true, "the selected row is the resolved one the link named, and it is shown");

  // A same-document navigation re-reads the address bar: the shell owns the tab, so a pushed state plus `popstate` moves it.
  await run(`(() => {
    history.pushState({}, "", "/?inbox=task:${seeded.report.itemId}");
    dispatchEvent(new PopStateEvent("popstate"));
    return true;
  })()`);
  await wait(`${selected} === "task:${seeded.report.itemId}"`, "the same-document navigation did not move the selection");

  // A key this Inbox does not hold: the pane says so, and no card is invented for it.
  await command("Page.navigate", { url: `${base}/?inbox=task:${seeded.unknownTask}` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, "the workspace did not load for an unknown key");
  await wait(`Boolean(document.querySelector('[data-inbox-missing]'))`, "an unknown key did not say it was not available");
  assert.match(await run(`document.querySelector('[data-inbox-missing]').innerText`), /not available/);
  assert.equal(await run(`Boolean(document.querySelector('[data-reader-item]'))`), false, "an unknown key rendered a card");
  assert.equal(await run(`document.querySelectorAll('[data-queue-row][aria-current="true"]').length`), 0,
    "an unknown key selected a row anyway");
  assert.equal(await run(`document.querySelector('[data-queue-row]')?.dataset.card`), `task:${seeded.report.itemId}`,
    "the queue itself is unaffected: the open rows are still listed");

  // ...and a location that names nothing clears the target it was showing: the sentence about a key goes with the key, and the
  // queue falls back to its own row. A shell that returned early on a URL with no link kept the stale target, so the pane went
  // on naming a row the address bar no longer named.
  await run(`(() => { history.pushState({}, "", "/"); dispatchEvent(new PopStateEvent("popstate")); return true; })()`);
  await wait(`!document.querySelector('[data-inbox-missing]')`, "a location with no link kept the target it no longer named");
  await wait(`Boolean(document.querySelector('[data-queue-row][aria-current="true"]'))`,
    "clearing the link did not fall back to the queue's own row");
  assert.equal(await run(`${selected}`), `task:${seeded.report.itemId}`, "the fallback is the row the queue selects by itself");
});

test("a link on a phone opens its row and never moves the focus to a control the owner did not press", {
  timeout: 180_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  // The phone case the earlier link tests missed: the reader starts on the wide layout (`narrow` is `false` until the media
  // query's answer lands a commit later), so a focus effect that reacted to that first wide run cleared the link's one fact and
  // then, on the narrow run, focused the leading "← Queue" control - a control nobody pressed, on arrival, with the page's own
  // focus thrown away.
  const { base, command, run, seeded, wait } = await open(t, { metrics: NARROW, path: s => `/?inbox=task:${s.openQuestion.itemId}` });
  const linked = `task:${seeded.openQuestion.itemId}`;
  await wait(`document.querySelector('[data-inbox-reader]')?.dataset.layout === "narrow"`, "the Inbox did not lay out as a phone");
  await wait(`Boolean(document.querySelector('[data-reader-item="${linked}"]'))`, "the linked row was not opened on a phone");
  await wait(`Boolean(document.querySelector('[data-queue-back]'))`, "the reader has no way back");
  // Give any effect that wanted the focus every chance to take it.
  await sleep(400);
  assert.equal(await run(`document.activeElement === document.querySelector('[data-queue-back]')`), false,
    "opening a link moved the focus to the Back control");
  assert.equal(await run(`document.activeElement === document.body || document.activeElement === document.documentElement`), true,
    `opening a link moved the focus (${await run(`document.activeElement?.outerHTML?.slice(0, 120)`)}`);
  // The row is still brought into view: taking no focus is not the same as not showing it.
  const inView = await run(`(() => {
    const item = document.querySelector('[data-reader-item]');
    const pane = document.querySelector('[data-reader-pane]');
    const box = item.getBoundingClientRect();
    const frame = pane.getBoundingClientRect();
    return { top: box.top, bottom: box.bottom, paneTop: frame.top, paneBottom: frame.bottom, height: innerHeight,
      visible: box.top >= frame.top - 1 && box.top < Math.min(frame.bottom, innerHeight) };
  })()`);
  assert.equal(inView.visible, true, `the linked item is not in view on a phone (${JSON.stringify(inView)})`);

  // A hard reload says the same thing, because the address bar still does.
  await command("Page.navigate", { url: `${base}/?inbox=${linked}` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, "the reloaded workspace did not load");
  await wait(`document.querySelector('[data-inbox-reader]')?.dataset.layout === "narrow"`, "the reload did not lay out as a phone");
  await wait(`Boolean(document.querySelector('[data-reader-item="${linked}"]'))`, "the reload did not open the linked row");
  await sleep(400);
  assert.equal(await run(`document.activeElement === document.querySelector('[data-queue-back]')`), false,
    "a reloaded link moved the focus to the Back control");

  // What the link suppresses is the *link's* focus move, not the reader's: the owner pressing a row still gets the reader's
  // first control focused, which is what the back gesture on a phone is for.
  await run(`document.querySelector('[data-queue-back]').click()`);
  await wait(`Boolean(document.querySelector('[data-queue] [data-queue-row]'))`, "the queue did not come back");
  await run(`document.querySelector('[data-queue] [data-queue-row]').click()`);
  await wait(`document.activeElement === document.querySelector('[data-queue-back]')`,
    "pressing a row on a phone did not hand the focus to the reader's first control");
});

test("a history traversal that leaves the Inbox target alone does not reopen the Inbox from another Task", {
  timeout: 180_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  // The link the page arrived on stays in the address bar for the life of the document: switching tabs is not a navigation,
  // so a Task opened from the Inbox keeps a location that still names the Inbox key. Every `popstate` in this document then
  // lands on that same key - a hash, an anchor, an entry made before the owner switched tabs - and re-reading it there is
  // what dragged the owner back to the Inbox from the Task they were reading.
  const { run, seeded, wait } = await open(t, { path: s => `/?inbox=task:${s.openQuestion.itemId}` });
  const tab = (key) => `document.querySelector('#${key}-tab').getAttribute('aria-selected')`;
  await wait(`${tab("inbox")} === "true"`, "the link did not open the Inbox tab");
  await wait(`Boolean(document.querySelector('[data-reader-item="task:${seeded.openQuestion.itemId}"]'))`,
    "the link did not open its row");

  // The owner opens the Task the linked item belongs to, and the Inbox is put away.
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`${tab("tasks")} === "true"`, "the Tasks tab did not open");
  await wait(`document.querySelector('#inbox-panel').hidden === true`, "the Inbox panel stayed on screen");
  assert.match(await run(`location.search`), new RegExp(`inbox=task:${seeded.openQuestion.itemId}`),
    "a tab switch is not a navigation: the address bar still names the link");

  // History traversal inside the document: an entry that differs only by its hash, and back to the entry that carries the
  // link. The Inbox target is the one the shell already handles, so neither event is a request for the Inbox.
  await run(`(() => { history.pushState({}, "", "#timeline"); return location.hash; })()`);
  assert.equal(await run(`location.hash`), "#timeline");
  await run(`history.back()`);
  await sleep(400);
  assert.equal(await run(tab("tasks")), "true", "a hash-only traversal reopened the Inbox from another Task");
  assert.equal(await run(`document.querySelector('#inbox-panel').hidden`), true, "the Inbox was shown again");
  // ...and it did not re-answer the link behind the owner's back either: the reader is where they left it.
  await run(`document.querySelector('#inbox-tab').click()`);
  await wait(`${tab("inbox")} === "true"`, "the Inbox tab did not come back");
  await wait(`Boolean(document.querySelector('[data-reader-item="task:${seeded.openQuestion.itemId}"]'))`,
    "the reader lost the row the link named");

  // The one request that does ask for the Inbox again is the one the sender makes in the document. Same target, no event, is
  // the guard above in its sharpest form - the location is bit-identical to the one the shell already answered, so nothing a
  // navigation can carry says the owner asked for the Inbox.
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`${tab("tasks")} === "true"`, "the Tasks tab did not open a second time");
  await run(`(() => {
    history.pushState({}, "", "/?inbox=task:${seeded.openQuestion.itemId}");
    dispatchEvent(new PopStateEvent("popstate"));
    return true;
  })()`);
  await sleep(400);
  assert.equal(await run(tab("tasks")), "true", "an unmarked navigation to the target the shell already handles reopened the Inbox");

  // ...and the sender's own request - "this is the same link, pressed again" - is answered: the Inbox tab comes back, and the
  // reader answers the key it names.
  await run(`(() => {
    dispatchEvent(new CustomEvent("manolo:inbox-link", { detail: { key: "task:${seeded.openQuestion.itemId}" } }));
    return true;
  })()`);
  await wait(`document.querySelector('#inbox-tab')?.getAttribute('aria-selected') === "true"`,
    "an explicit Inbox request did not open the Inbox");
  await wait(`Boolean(document.querySelector('[data-reader-item="task:${seeded.openQuestion.itemId}"]'))`,
    "the repeat press did not answer the link it named");
});

test("clearing a link gives back the queue's own row, and clearing it on a phone gives back the queue", {
  timeout: 180_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  // A valid, non-default row: the link names it, so it is selected - and the queue's own row is a different one.
  const { run, seeded, wait } = await open(t, { path: s => `/?inbox=task:${s.openQuestion.itemId}` });
  const selected = `document.querySelector('[data-queue-row][aria-current="true"]')?.dataset.card`;
  const linked = `task:${seeded.openQuestion.itemId}`;
  await wait(`${selected} === ${JSON.stringify(linked)}`, "the link did not select its row");
  const own = await run(`document.querySelector('[data-queue] [data-queue-row]')?.dataset.card`);
  assert.notEqual(own, linked, `the linked row is not the queue's own row (${own})`);
  assert.equal(await run(`document.querySelector('[data-reader-item]')?.dataset.readerItem`), linked, "the linked row is open");

  // The address stops naming a link - back to `/` - so the link stops naming a row. What is left is the queue's own
  // selection, not the row the address bar no longer mentions.
  await run(`(() => { history.pushState({}, "", "/"); dispatchEvent(new PopStateEvent("popstate")); return true; })()`);
  await wait(`${selected} === ${JSON.stringify(own)}`, "clearing the link left the row the link named selected");
  assert.equal(await run(`document.querySelector('[data-reader-item]')?.dataset.readerItem`), own,
    "the reading pane still showed the row the link named");
});

test("clearing a link on a phone hands the queue back instead of leaving the reader open", {
  timeout: 180_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  const { run, seeded, wait } = await open(t, {
    metrics: NARROW,
    path: s => `/?inbox=task:${s.openQuestion.itemId}`,
  });
  await wait(`document.querySelector('[data-inbox-reader]')?.dataset.layout === "narrow"`, "the Inbox did not lay out as a phone");
  await wait(`Boolean(document.querySelector('[data-reader-item="task:${seeded.openQuestion.itemId}"]'))`,
    "the link did not open the reader on a phone");

  // The queue is a screen of its own on a phone, and the reader is the other one. A link that went away names nothing, so the
  // screen the owner is left with is the queue - not a reader opened for a row no address names.
  await run(`(() => { history.pushState({}, "", "/"); dispatchEvent(new PopStateEvent("popstate")); return true; })()`);
  await wait(`Boolean(document.querySelector('[data-inbox-queue]')) && !document.querySelector('[data-reader-pane]')`,
    "clearing the link left the phone in the reader");
});

test("a resolved report is read-only, and a draft typed before it was closed is retired with it", {
  timeout: 180_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  // A declined report has no decision bar - there is nothing left to send - so the surface that draws it must not offer to
  // compose either: a comment written there would be text with no way to send it.
  const { run, seeded, wait } = await open(t, { path: s => `/?inbox=task:${s.declined.itemId}` });
  const card = `[data-reader-item="task:${seeded.declined.itemId}"]`;
  await wait(`Boolean(document.querySelector('${card}'))`, "the link did not open the resolved report");
  // The body has to be read and indexed before "no markers" means anything: a surface that has not drawn its blocks yet has
  // nothing to put a marker beside. One paragraph is one block, which is exactly one `+` on a report that can be reviewed.
  await wait(`Boolean(document.querySelector('${card} [data-review-block]'))`, "the report's body was not drawn");
  await sleep(200);
  assert.deepEqual(await run(`[...document.querySelectorAll('#inbox-panel [data-comment-add]')].map(button => button.dataset.commentAdd)`),
    [], "a resolved report offered comment markers");
  assert.equal(await run(`Boolean(document.querySelector('#inbox-panel [data-comment-rail]'))`), false,
    "a resolved report drew the comment rail");
  assert.equal(await run(`Boolean(document.querySelector('#inbox-panel [data-decision-bar]'))`), false,
    "a resolved report offered a decision bar");
  assert.equal(await run(`Boolean(document.querySelector('#inbox-panel [data-composer-text]'))`), false,
    "a resolved report offered a comment composer");
  // What is left is the reading: the body it was declined on, and nothing that would let a comment be written and stranded.
  assert.match(await run(`document.querySelector('${card} [data-review-region]').innerText`), /Two tariffs/,
    "the resolved report's body is still readable");
});

test("a draft whose report the ledger closed is retired, so the resolved row cannot show text it cannot send", {
  timeout: 180_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  // The open report: the owner writes a comment on it, and the Task is answered - or declined - somewhere else. The re-read
  // states that closure in the *resolved* list, which is the only list that carries the word: a prune that inspects the open
  // list alone never sees it, so the draft outlived the item and the resolved row drew a comment with no way to send it.
  const { dir, run, seeded, wait } = await open(t, { path: s => `/?inbox=task:${s.report.itemId}` });
  await wait(`[...document.querySelectorAll('[data-comment-add]')].length >= 1`, "the report's comment markers did not render");
  const block = await run(`document.querySelector('[data-comment-add]').dataset.commentAdd`);
  await run(`document.querySelector('[data-comment-add="${block}"]').click()`);
  await wait(`Boolean(document.querySelector('[data-composer-text]'))`, "the composer did not open");
  await run(`(() => {
    const text = document.querySelector('[data-composer-text]');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(text, "This sentence needs a citation.");
    text.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await wait(`!document.querySelector('[data-composer-save]').disabled`, "the save control stayed disabled");
  await run(`document.querySelector('[data-composer-save]').click()`);
  await wait(`document.querySelector('[data-review-count]')?.textContent.startsWith("1 comment")`,
    "the comment was not added to the draft");

  // The ledger closes the item while this page is open - the same write the worker would make for a decline - and one read is
  // what tells the panel: the row leaves the open list and appears in the resolved one.
  const store = openTaskStore(new DatabaseSync(join(dir, "harness.sqlite")));
  try {
    store.respond(scopeOf("owner"), seeded.report.itemId, null, Date.now());
  } finally {
    store.db.close();
  }
  await run(`document.querySelector('[aria-label="Refresh inbox"]').click()`);
  await wait(`!document.querySelector('[data-queue] [data-queue-row][data-card="task:${seeded.report.itemId}"]')`,
    "the closed report stayed in the open queue");

  // Its resolved row opens read-only, and the comment the owner typed before the closure is gone with the item it belonged to
  // rather than drawn beside a body that can no longer be reviewed.
  await run(`document.querySelector('[data-resolved] [data-queue-row][data-card="task:${seeded.report.itemId}"]').click()`);
  await wait(`Boolean(document.querySelector('[data-reader-item="task:${seeded.report.itemId}"]'))`,
    "the resolved row did not open");
  assert.equal(await run(`document.querySelector('[data-review-count]').textContent`), "No comments yet",
    "the closed report kept the draft it was answered without");
  assert.equal(await run(`Boolean(document.querySelector('#inbox-panel [data-comment-edit]'))`), false,
    "the closed report let its recorded comments be edited");
});

// The Inbox tab's own address, `/?section=inbox`: it names the surface and no card, which is the one link a surface outside
// this workspace may write (the relay answers `/inbox` in an owner's private chat with exactly this address - see
// `messaging.md#inbox-decisions-over-chat`). So it is measured here the way a reader arrives from that chat: by loading the
// address the relay sends, against the built export and a real relay.
test("the Inbox tab has its own address: `/?section=inbox` opens the queue and names no card", {
  timeout: 180_000,
  skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
}, async t => {
  const { base, command, run, wait } = await open(t, { path: () => "/?section=inbox" });
  // The link opens the Inbox tab itself, with its queue - not Chat, and not a reading pane invented from the address.
  await wait(`Boolean(document.querySelector('#inbox-panel [data-queue-row]'))`, "the Inbox did not open from the section link");
  assert.equal(await run(`document.querySelector('#inbox-tab').getAttribute('aria-selected')`), "true", "the Inbox tab is shown");
  assert.equal(await run(`document.querySelector('#chat-tab').getAttribute('aria-selected')`), "false", "Chat is not shown");
  assert.equal(await run(`document.querySelector('#inbox-panel').hidden`), false, "and its panel is visible");
  // The owner's own open rows are read: this is a live read behind the link, and the address promised no particular one.
  assert.match(await run(`document.querySelector('[data-inbox-queue]').innerText`), /Which day suits the visit/);
  // No card is named, so nothing claims one is missing, and no error sentence is shown in its place.
  assert.equal(await run(`Boolean(document.querySelector('[data-inbox-missing]'))`), false,
    "a section link named no card, so nothing may be reported missing");
  // Leaving the tab retires the section it named: the address stops claiming the Inbox the owner left.
  await run(`document.querySelector('#chat-tab').click()`);
  await wait(`!new URLSearchParams(location.search).has('section')`, "the address kept the section the owner left");
  // ...and the same address works again on arrival, so the link a chat message carries is not a one-shot.
  await command("Page.navigate", { url: `${base}/?section=inbox` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, "the reloaded workspace did not load");
  await wait(`document.querySelector('#inbox-tab').getAttribute('aria-selected') === "true"`, "the section link stopped working");
});
