// A headless Chromium tab for the capture, on top of the repository's own CDP helper (`fixtures/workspace-chromium.mjs`,
// the one the web tests drive the real page with). Nothing here is special-cased for the fixture: the page, its scripts
// and its requests are the built export's own.
//
// The browser binary is `CHROMIUM_BIN`, as `mise.toml` sets it for the test suite (`chrome-headless-shell`). A capture is
// not a test: a missing browser stops it with a message instead of skipping.

import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { workspaceChromium } from "../workspace-chromium.mjs";

export const CHROMIUM = process.env.CHROMIUM_BIN ?? "chrome-headless-shell";

export function browserAvailable() {
  const probe = spawnSync(CHROMIUM, ["--version"], { encoding: "utf8" });
  return !probe.error && probe.status === 0;
}

export async function openBrowser() {
  // `workspaceChromium` takes a test context only to register its own cleanup.
  const cleanups = [];
  const t = { after: (fn) => cleanups.push(fn) };
  const { command, run, security } = await workspaceChromium(t);
  await command("Page.enable");
  return {
    command,
    run,
    security,
    async close() {
      for (const cleanup of cleanups.reverse()) await cleanup();
    },
  };
}

// Leave a marker on the current document and navigate away; the next document cannot see it, so a wait for `fresh`
// cannot be satisfied by the page that is being replaced.
export async function navigate(command, run, url) {
  await run("window.__chatTurnStagesOld = true").catch(() => {});
  await command("Page.navigate", { url });
}

export async function resize(command, width, height) {
  await command("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width < 500,
  });
}

// One page evaluation that returns the whole observable state of the Chat panel.
const FACTS = `(() => {
  const turns = [...document.querySelectorAll("[data-turn-id]")];
  const turn = turns.length ? turns[turns.length - 1] : null;
  const answer = turn ? turn.querySelector(".is-assistant") : null;
  const text = (node) => (node ? node.innerText : "");
  const paragraphs = answer ? [...answer.querySelectorAll("p")].map((p) => p.textContent.trim()) : [];
  const activity = paragraphs.filter((value) => ["Queued.", "Running.", "Reply pending."].includes(value));
  const cards = answer ? [...answer.querySelectorAll("details.tool-card")] : [];
  const chat = document.querySelector(".workspace-chat");
  const form = chat ? chat.querySelector("form") : null;
  const status = form ? form.querySelector("p[role=status]") : null;
  const textarea = form ? form.querySelector("textarea") : null;
  const send = form ? form.querySelector("button[type=submit]") : null;
  const buttons = answer ? [...answer.querySelectorAll("button")].map((b) => b.textContent.trim()) : [];
  return JSON.stringify({
    loaded: Boolean(chat),
    ready: Boolean(document.querySelector("[data-testid=next-workspace-ready]")),
    // A marker set on the previous document: a navigation that has not committed yet still answers for the old page.
    fresh: typeof window.__chatTurnStagesOld === "undefined",
    turns: turns.length,
    hasAnswer: Boolean(answer),
    answerText: text(answer),
    answerSource: answer ? answer.textContent : "",
    paragraphs,
    activityParagraphs: activity,
    toolCards: cards.length,
    toolStatuses: cards.map((card) => card.getAttribute("data-status")),
    toolNames: cards.map((card) => (card.querySelector(".font-mono") || {}).textContent || "").map((v) => v.trim()),
    thinking: Boolean(answer && [...answer.querySelectorAll("details > summary")].some((s) => s.textContent.trim() === "Thinking")),
    checkStatus: buttons.includes("Check status"),

    composerStatus: status ? status.textContent.trim() : null,
    draft: textarea ? textarea.value : null,
    sendDisabled: send ? Boolean(send.disabled) : null,
    sentPrompt: turns.length ? (turns[turns.length - 1].querySelector(".is-user") || {}).innerText || "" : "",
  });
})()`;

export async function facts(run) {
  const raw = await run(FACTS);
  return JSON.parse(raw);
}

export async function waitFor(run, check, { label = "condition", tries = 160 } = {}) {
  let last;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      last = await facts(run);
      if (check(last)) return last;
    } catch (error) {
      // A navigation interrupts an evaluation; the next attempt reads the new document.
      last = { error: error.message.split("\n")[0] };
    }
    await sleep(50);
  }
  assert.fail(`the page never reached ${label}; last state: ${JSON.stringify(last).slice(0, 2400)}`);
}

// The markup of the three regions a frame needs: the transcript, the composer and whatever follows it (the model bar).
export async function regions(run) {
  const raw = await run(`(() => {
    const chat = document.querySelector(".workspace-chat");
    if (!chat) return JSON.stringify(null);
    const log = chat.querySelector(":scope > [role=log]");
    const form = chat.querySelector(":scope > form");
    const kids = [...chat.children];
    const afterForm = form ? kids.slice(kids.indexOf(form) + 1).map((node) => node.outerHTML).join("") : "";
    const prompt = chat.querySelector("[data-turn-id] .is-user");
    return JSON.stringify({
      log: log ? log.outerHTML : "",
      prompt: prompt ? prompt.outerHTML : "",
      composer: form ? form.outerHTML : "",
      rest: afterForm,
      width: chat.getBoundingClientRect().width,
    });
  })()`);
  return JSON.parse(raw);
}

export async function screenshot(command) {
  const { data } = await command("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  return Buffer.from(data, "base64");
}

// The composer's own input path: set the value the way React's onChange sees it, then submit the form the way the
// keyboard shortcut does. Both are the page's real handlers, not a fixture hook.
export async function typePrompt(run, text) {
  const value = await run(`(() => {
    const textarea = document.querySelector(".workspace-chat textarea");
    if (!textarea) return null;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(textarea, ${JSON.stringify(text)});
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    return textarea.value;
  })()`);
  assert.equal(value, text, "the composer did not take the prompt");
}

export async function submit(run) {
  const submitted = await run(`(() => {
    const form = document.querySelector(".workspace-chat form");
    if (!form) return false;
    form.requestSubmit();
    return true;
  })()`);
  assert.ok(submitted, "the composer form was not on screen");
}

export async function clickCheckStatus(run) {
  const outcome = JSON.parse(await run(`(() => {
    const button = [...document.querySelectorAll(".workspace-chat button")].find((b) => b.textContent.trim() === "Check status");
    const labels = [...document.querySelectorAll(".workspace-chat button")].map((b) => b.textContent.trim());
    const status = document.querySelector(".workspace-chat form p[role=status]");
    if (!button) return JSON.stringify({ clicked: false, labels, status: status ? status.textContent.trim() : null });
    button.click();
    return JSON.stringify({ clicked: true });
  })()`));
  assert.ok(outcome.clicked, `the Check status button was not on screen: ${JSON.stringify(outcome)}`);
}
