import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { workspaceChromium } from "../fixtures/workspace-chromium.mjs";
import { AGENT, basic, builtDir, launchWorker, scopeOf, startRelay } from "../fixtures/workspace-freshness.mjs";
import { openTaskStore } from "../src/task-store.mjs";

const WIDE = { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false };
const T0 = 1_700_000_000_000;

function seed(dir) {
  const store = openTaskStore(new DatabaseSync(join(dir, "harness.sqlite")));
  const scope = scopeOf("owner");
  const task = store.create({
    owner: "owner",
    agent: AGENT,
    scope,
    originTurnId: "turn-origin",
    input: "Evaluate rollout strategy",
    title: "Rollout strategy",
    finishRequired: false,
    key: "seed-typed-1",
    now: T0,
  });
  const claimed = store.claim(T0 + 1);
  assert.equal(claimed.id, task.id);
  store.recordAdmission({
    taskId: task.id,
    executionId: claimed.execution_id,
    submissionId: "submission-typed-1",
    now: T0 + 2,
  });
  const parked = store.park({
    taskId: task.id,
    executionId: claimed.execution_id,
    submissionId: "submission-typed-1",
    kind: "question",
    title: "Which deployment plan should proceed?",
    body: "## Options\n\nPick one rollout option below.",
    choices: [
      { id: "canary_10", label: "Canary 10% traffic", recommended: true },
      { id: "blue_green", label: "Blue/green instant switch" },
      { id: "hold_release", label: "Hold release until Monday" },
    ],
    key: "park-typed-1",
    now: T0 + 100,
    // A typed offer's author is its own fact, not the responder: the owner who answers is read off the receipt.
    author: "scout",
  });

  // Seed a second Task whose typed-choice REPORT is already resolved so we can verify
  // Inbox's Resolved group displays DecisionReceipt for resolved reports and clears on 403.
  const reportTask = store.create({
    owner: "owner",
    agent: AGENT,
    scope,
    originTurnId: "turn-origin-report",
    input: "Review release report",
    title: "Release report",
    finishRequired: false,
    key: "seed-typed-report",
    now: T0 + 200,
  });
  const reportClaimed = store.claim(T0 + 201);
  assert.equal(reportClaimed.id, reportTask.id);
  store.recordAdmission({
    taskId: reportTask.id,
    executionId: reportClaimed.execution_id,
    submissionId: "submission-typed-report",
    now: T0 + 202,
  });
  const reportParked = store.park({
    taskId: reportTask.id,
    executionId: reportClaimed.execution_id,
    submissionId: "submission-typed-report",
    kind: "report",
    title: "Sign off staging verification report",
    body: "## Staging Report\n\nAll smoke checks passed.",
    choices: [
      { id: "approve_ship", label: "Approve and ship", recommended: true },
      { id: "hold_fix", label: "Hold for another pass" },
    ],
    key: "park-typed-report",
    now: T0 + 210,
  });
  // Two more Tasks whose only item is fenced, because one status word hides two different facts: an offer the agent withdrew
  // and an offer a newer one replaced. Neither is an answer, so neither may draw a decision receipt or a control.
  const fencedTask = (key, title, now) => {
    const created = store.create({
      owner: "owner",
      agent: AGENT,
      scope,
      originTurnId: `turn-${key}`,
      input: title,
      title,
      finishRequired: false,
      key: `seed-${key}`,
      now,
    });
    const claimedTask = store.claim(now + 1);
    assert.equal(claimedTask.id, created.id);
    store.recordAdmission({
      taskId: created.id,
      executionId: claimedTask.execution_id,
      submissionId: `submission-${key}`,
      now: now + 2,
    });
    const item = store.park({
      taskId: created.id,
      executionId: claimedTask.execution_id,
      submissionId: `submission-${key}`,
      kind: "question",
      title,
      body: `## ${title}\n\nPick one window.`,
      key: `park-${key}`,
      now: now + 3,
    });
    return { taskId: created.id, item };
  };
  const superseding = fencedTask("fenced-supersede", "Which cutover window should proceed?", T0 + 300);
  // A fenced row a newer offer replaced carries the replacement's id as its marker. A pod can still serve that row shape, so
  // the Inbox has to say which of the two fenced facts it is; the marker here is the ledger's own withdrawal write with an
  // explicit replacement id, not a second supersede path.
  const replacementItemId = "0123456789abcdef0123456789abcdef";
  store.withdrawOffer({
    scope,
    itemId: superseding.item.itemId,
    supersededBy: replacementItemId,
    reason: "A newer offer replaced this one",
    now: T0 + 310,
  });
  const withdrawing = fencedTask("fenced-withdraw", "Which cache should we warm?", T0 + 400);
  store.withdrawOffer({ scope, itemId: withdrawing.item.itemId, reason: "Context changed", now: T0 + 410 });

  // Seed an item restricted to ['coowner'] on owner's Task: Web Inbox and #104 detail must never leak it to owner.
  const hiddenTask = fencedTask("hidden-coowner", "Confidential delegation task", T0 + 412);
  // fencedTask parked a default item; supersede it with a coowner-only offer so offer_audience excludes 'owner'.
  const hiddenOffer = store.supersedeOffer({
    scope,
    taskId: hiddenTask.taskId,
    itemId: hiddenTask.item.itemId,
    kind: "question",
    title: "Secret coowner offer",
    body: "Confidential body",
    choices: [
      { id: "co_yes", label: "Coowner approve", recommended: true },
      { id: "co_no", label: "Coowner reject" },
    ],
    audience: ["coowner"],
    key: "sup-hidden-co",
    now: T0 + 413,
  });

  // Seed a Task whose offer was superseded and then answered with multi-owner audience so #104 shows offer history + audience.
  const chainBase = store.create({
    owner: "owner",
    agent: AGENT,
    scope,
    originTurnId: "turn-chain",
    input: "Cutover chain",
    title: "Cutover chain",
    finishRequired: false,
    key: "seed-chain",
    now: T0 + 415,
  });
  const chainClaim = store.claim(T0 + 416);
  assert.equal(chainClaim.id, chainBase.id);
  store.recordAdmission({
    taskId: chainBase.id,
    executionId: chainClaim.execution_id,
    submissionId: "submission-chain",
    now: T0 + 417,
  });
  const chainOrig = store.park({
    taskId: chainBase.id,
    executionId: chainClaim.execution_id,
    submissionId: "submission-chain",
    kind: "question",
    title: "Original cutover window?",
    body: "Original body",
    choices: [
      { id: "win_am", label: "Morning window", recommended: true },
      { id: "win_pm", label: "Evening window" },
    ],
    audience: ["coowner", "owner"],
    key: "park-chain-1",
    now: T0 + 418,
  });
  const chainReplaced = store.supersedeOffer({
    scope,
    taskId: chainBase.id,
    itemId: chainOrig.itemId,
    executionId: chainClaim.execution_id,
    submissionId: "submission-chain",
    kind: "question",
    title: "Updated cutover window?",
    body: "Updated body",
    choices: [
      { id: "win_now", label: "Deploy now", recommended: true },
      { id: "win_later", label: "Wait for midnight" },
    ],
    audience: ["coowner", "owner"],
    key: "sup-chain-1",
    now: T0 + 419,
  });
  const chainReceipt = store.respond(scope, chainReplaced.itemId, "Proceed at midnight.", T0 + 425, {
    choiceId: "win_later",
    offerRevision: chainReplaced.offerRevision,
    actor: "owner",
  });

  // The report's answer queues its Task, which the next `claim` would take instead of the Task being seeded, so the decision
  // is recorded only once every Task that has to be claimed has been parked.
  const reportReceipt = store.respond(scope, reportParked.itemId, "Looks solid.", T0 + 430, {
    choiceId: "approve_ship",
    offerRevision: reportParked.offerRevision,
    actor: "owner",
  });
  store.db.close();
  return {
    taskId: task.id,
    executionId: claimed.execution_id,
    itemId: parked.itemId,
    offerRevision: parked.offerRevision,
    reportItemId: reportParked.itemId,
    reportReceiptId: reportReceipt.receiptId,
    reportOfferRevision: reportParked.offerRevision,
    withdrawnTaskId: withdrawing.taskId,
    withdrawnItemId: withdrawing.item.itemId,
    supersededItemId: superseding.item.itemId,
    replacementItemId,
    hiddenTaskId: hiddenTask.taskId,
    hiddenItemId: hiddenOffer.itemId,
    chainTaskId: chainBase.id,
    chainOrigItemId: chainOrig.itemId,
    chainReplacedItemId: chainReplaced.itemId,
    chainReceiptId: chainReceipt.receiptId,
    chainExecutionId: chainClaim.execution_id,
  };
}

test(
  "typed Inbox choices render with none pre-selected, recommended badge shown, submit sends choiceId+offerRevision, and Task detail displays decision receipt",
  {
    timeout: 180_000,
    skip: !builtDir && "opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export",
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "manolo-typed-browser-"));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const seeded = seed(dir);
    const worker = launchWorker(t, dir);
    const relay = await startRelay(t, { workerUrl: await worker.url() });
    const { command, run } = await workspaceChromium(t);
    await command("Network.setExtraHTTPHeaders", { headers: basic });
    await command("Emulation.setDeviceMetricsOverride", WIDE);

    const wait = async (js, label, attempts = 300) => {
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        if (await run(js)) return;
        await sleep(50);
      }
      assert.fail(label);
    };

    await command("Page.navigate", { url: `${relay.base}/?inbox=task:${seeded.itemId}` });
    await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, "workspace did not load");
    await wait(`Boolean(document.querySelector('[data-choice-group="true"]'))`, "typed choices did not render");

    // 1. None pre-selected, recommended badge shown on the recommended option, Submit decision initially disabled.
    const initial = await run(`(() => {
      const inputs = [...document.querySelectorAll('[data-choice-input]')];
      const recommended = [...document.querySelectorAll('[data-choice-option]')].filter(
        el => Boolean(el.querySelector('[data-choice-recommended="true"]'))
      ).map(el => el.dataset.choiceOption);
      const submit = [...document.querySelectorAll('#inbox-panel button[type="submit"]')]
        .find(btn => btn.textContent.trim() === 'Submit decision');
      return {
        choices: inputs.map(i => ({ id: i.value, checked: i.checked })),
        recommended,
        submitDisabled: Boolean(submit?.disabled),
      };
    })()`);

    assert.deepEqual(
      initial.choices,
      [
        { id: "canary_10", checked: false },
        { id: "blue_green", checked: false },
        { id: "hold_release", checked: false },
      ],
      "no choice may ever be pre-selected",
    );
    assert.deepEqual(initial.recommended, ["canary_10"]);
    assert.equal(initial.submitDisabled, true, "Submit decision must stay disabled until a choice is picked");

    // The offer's author is attribution and nothing else, and it is not the responder: an open card names who offered the
    // choices and carries no actor line at all, because nobody has answered it yet.
    const authorDom = await run(`(() => {
      const item = document.querySelector('#inbox-panel [data-reader-item]');
      return {
        author: item?.querySelector('[data-offer-author]')?.textContent ?? '',
        authorOutsideOffer: document.querySelectorAll('#inbox-panel [data-decision-actor]').length,
      };
    })()`);
    assert.equal(authorDom.author, "Offered by scout");
    assert.equal(authorDom.authorOutsideOffer, 0, "an unanswered offer names no responder");

    // 2. Spy on fetch in-page to verify exact { choiceId, offerRevision, answer } payload, then pick blue_green + note and submit.
    await run(`(() => {
      window.__typedRespondPosts = [];
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input?.url ?? '';
        if (url.includes('/respond') && init?.method === 'POST') {
          window.__typedRespondPosts.push(JSON.parse(init.body));
        }
        return origFetch(input, init);
      };
      return true;
    })()`);

    await run(`document.querySelector('[data-choice-input="blue_green"]').click()`);
    await wait(
      `!([...document.querySelectorAll('#inbox-panel button[type="submit"]')].find(b => b.textContent.trim() === 'Submit decision')?.disabled)`,
      "Submit decision should enable once a choice is selected",
    );
    await run(`(() => {
      const box = document.querySelector('#inbox-panel textarea');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(box, 'Switch immediately during low traffic.');
      box.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);

    await run(`([...document.querySelectorAll('#inbox-panel button[type="submit"]')].find(b => b.textContent.trim() === 'Submit decision')).click()`);
    await wait(`window.__typedRespondPosts.length === 1`, "the decision POST did not fire");
    const sent = await run(`window.__typedRespondPosts[0]`);
    assert.deepEqual(sent, {
      choiceId: "blue_green",
      offerRevision: seeded.offerRevision,
      answer: "Switch immediately during low traffic.",
    });

    // Wait for the item to leave the open queue.
    await wait(`!document.querySelector('#inbox-panel [data-choice-group="true"]')`, "the open choice form did not close");

    // 3. Open #104 Task detail and verify the recorded decision receipt renders all required fields.
    await command("Page.navigate", { url: `${relay.base}/?task=${seeded.taskId}` });
    await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, "task detail workspace did not load");
    await wait(`Boolean(document.querySelector('[data-decision-receipt="true"]'))`, "decision receipt did not render in Task detail");

    const receiptDom = await run(`(() => {
      const box = document.querySelector('[data-decision-receipt="true"]');
      return {
        text: box?.textContent ?? '',
        receiptId: box?.dataset.receiptId ?? '',
        offerRevision: box?.dataset.offerRevision ?? '',
        actor: box?.querySelector('[data-decision-actor]')?.textContent ?? '',
        revisionShort: box?.querySelector('[data-decision-revision]')?.textContent ?? '',
        receiptLine: box?.querySelector('[data-decision-receipt-id]')?.textContent ?? '',
      };
    })()`);

    assert.match(receiptDom.text, /Blue\/green instant switch \(blue_green\)/);
    assert.match(receiptDom.text, /Switch immediately during low traffic\./);
    assert.equal(receiptDom.actor, "Actor: owner (human)");
    assert.equal(receiptDom.offerRevision, seeded.offerRevision);
    assert.equal(receiptDom.revisionShort, `Offer ${seeded.offerRevision.slice(0, 12)}`);
    assert.match(receiptDom.receiptId, /^[0-9a-f]{32}$/);
    assert.equal(receiptDom.receiptLine, `Receipt ${receiptDom.receiptId}`);
    // The receipt keeps the two people apart: the actor answered it, the author offered it.
    assert.equal(
      await run(`document.querySelector('[data-decision-receipt] [data-offer-author]')?.textContent ?? ''`),
      "Offered by scout",
    );

    // 4. Open resolved REPORT item in Inbox and verify Inbox renders its DecisionReceipt, then force 403 and ensure Inbox clears stale state.
    await command("Page.navigate", { url: `${relay.base}/?inbox=task:${seeded.reportItemId}` });
    await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, "workspace did not reload for resolved report");
    await wait(`Boolean(document.querySelector('#inbox-panel [data-decision-receipt="true"]'))`, "resolved report decision receipt did not render in Inbox");
    const inboxReportReceipt = await run(`(() => {
      const box = document.querySelector('#inbox-panel [data-decision-receipt="true"]');
      return {
        text: box?.textContent ?? '',
        receiptId: box?.dataset.receiptId ?? '',
      };
    })()`);
    assert.match(inboxReportReceipt.text, /Approve and ship \(approve_ship\)/);
    assert.match(inboxReportReceipt.text, /Actor: owner \(human\)/);
    assert.match(inboxReportReceipt.text, new RegExp(`Offer ${seeded.reportOfferRevision.slice(0, 12)}`));
    assert.equal(inboxReportReceipt.receiptId, seeded.reportReceiptId);

    // The resolved report names the agent that offered it above the receipt that names the owner who answered it.
    assert.equal(
      await run(`document.querySelector('#inbox-panel [data-reader-item] [data-offer-author]')?.textContent ?? ''`),
      "Offered by primary",
    );

    // Triggering a 403 membership_revoked on GET /api/inbox clears stale offers/receipts and renders explicit 403 banner.
    await run(`(() => {
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input?.url ?? '';
        if (url.endsWith('/api/inbox') || url.includes('/api/inbox?')) {
          return new Response(JSON.stringify({ error: 'Request rejected', code: 'membership_revoked' }), {
            status: 403,
            headers: { 'content-type': 'application/json' },
          });
        }
        return origFetch(input, init);
      };
      return true;
    })()`);
    await run(`([...document.querySelectorAll('#inbox-panel button')].find(b => b.textContent.includes('Refresh')))?.click()`);
    await wait(
      `document.querySelectorAll('#inbox-panel [data-decision-receipt="true"]').length === 0 && document.querySelectorAll('#inbox-panel [data-choice-group="true"]').length === 0 && Boolean(document.querySelector('#inbox-panel [data-inbox-forbidden="true"]'))`,
      "403 Inbox error should clear stale offers/receipts and display forbidden banner",
    );
    const forbiddenBanner = await run(`document.querySelector('#inbox-panel [data-inbox-forbidden="true"]')?.textContent ?? ''`);
    assert.match(forbiddenBanner, /Access revoked \(403\)/);

    // 5. A fenced offer is one of two different facts under one status, and neither of them is an answer: a withdrawn offer
    // says so, an offer replaced by a newer one says so, and neither draws a receipt or a control.
    const readFenced = async (itemId, label) => {
      await command("Page.navigate", { url: `${relay.base}/?inbox=task:${itemId}` });
      await wait(
        `Boolean(document.querySelector('#inbox-panel [data-reader-item] [data-offer-state]'))`,
        `reader did not open for ${label}`,
      );
      return run(`(() => {
        const item = document.querySelector('#inbox-panel [data-reader-item]');
        return {
          state: item?.querySelector('[data-offer-state]')?.textContent ?? '',
          fencedBanner: item?.querySelector('[data-offer-fenced="true"]')?.textContent ?? '',
          controls: item?.querySelectorAll('form, [data-choice-group="true"]').length ?? 0,
          receipts: item?.querySelectorAll('[data-decision-receipt="true"]').length ?? 0,
        };
      })()`);
    };
    const withdrawnDom = await readFenced(seeded.withdrawnItemId, "a withdrawn offer");
    assert.match(withdrawnDom.state, /Withdrawn/);
    assert.match(withdrawnDom.fencedBanner, /withdrawn and cannot be answered or resumed/);
    assert.doesNotMatch(withdrawnDom.state, /Replaced/);
    const supersededDom = await readFenced(seeded.supersededItemId, "a superseded offer");
    assert.match(supersededDom.state, /Replaced by a newer offer/);
    assert.match(supersededDom.fencedBanner, /replaced by a newer offer/);
    assert.doesNotMatch(supersededDom.state, /Withdrawn/);
    for (const row of [withdrawnDom, supersededDom]) {
      assert.equal(row.controls, 0, "a fenced offer has no response control");
      assert.equal(row.receipts, 0, "a fenced offer is not a recorded decision");
    }

    // 6. Audience filtering in Web Inbox & #104 Task detail: coowner-only item never appears for owner.
    await command("Page.navigate", { url: `${relay.base}/?inbox=task:${seeded.hiddenItemId}` });
    await wait(`Boolean(document.querySelector('#inbox-panel [data-inbox-missing]'))`, "hidden coowner item should be missing in owner Inbox");
    assert.equal(await run(`document.body.innerText.includes('Secret coowner offer')`), false);
    assert.equal(await run(`document.body.innerText.includes('Coowner approve')`), false);
    await command("Page.navigate", { url: `${relay.base}/?task=${seeded.hiddenTaskId}` });
    await wait(`Boolean(document.querySelector('[data-task-heading="true"]'))`, "hidden task detail did not load");
    assert.equal(await run(`document.body.innerText.includes('Secret coowner offer')`), false);
    assert.equal(await run(`document.body.innerText.includes('Coowner approve')`), false);

    // 7. #104 Task detail displays withdrawn banner on withdrawn task, and full offer history + audience + choices + receipt + execution on superseded+answered task.
    await command("Page.navigate", { url: `${relay.base}/?task=${seeded.withdrawnTaskId}` });
    await wait(`Boolean(document.querySelector('[data-offer-fenced="true"]'))`, "withdrawn banner did not render in Task detail");
    assert.match(await run(`document.querySelector('[data-offer-fenced="true"]')?.textContent ?? ''`), /withdrawn and cannot be answered/);

    await command("Page.navigate", { url: `${relay.base}/?task=${seeded.chainTaskId}` });
    await wait(`Boolean(document.querySelector('[data-offer-history="true"]'))`, "offer history did not render in Task detail");
    const chainDom = await run(`(() => ({
      audience: document.querySelector('[data-offer-audience="true"]')?.textContent ?? '',
      choices: document.querySelector('[data-offer-choices="true"]')?.textContent ?? '',
      recommended: document.querySelector('[data-offer-choices="true"] [data-choice-recommended="true"]')?.textContent ?? '',
      selected: document.querySelector('[data-offer-choices="true"] [data-choice-selected="true"]')?.textContent ?? '',
      execution: document.querySelector('[data-decision-execution]')?.dataset.decisionExecution ?? '',
      receiptId: document.querySelector('[data-decision-receipt="true"]')?.dataset.receiptId ?? '',
      historyState: document.querySelector('[data-offer-history="true"] [data-history-item-state="true"]')?.textContent ?? '',
    }))()`);
    assert.equal(chainDom.audience, "Audience: coowner, owner");
    assert.match(chainDom.choices, /Deploy now \(win_now\)/);
    assert.match(chainDom.choices, /Wait for midnight \(win_later\)/);
    assert.equal(chainDom.recommended, "Recommended");
    assert.equal(chainDom.selected, "Selected");
    assert.equal(chainDom.execution, seeded.chainExecutionId);
    assert.equal(chainDom.receiptId, seeded.chainReceiptId);
    assert.match(chainDom.historyState, /Replaced by a newer offer/);
  },
);
