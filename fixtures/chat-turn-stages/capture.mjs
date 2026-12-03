// Walk every stage of every run in a real browser, record what the page actually shows, and keep the markup.
//
// The sequence is not scripted into the page: the driver types the prompt and submits the real composer, and the page's
// own POST + 800 ms poll loop pulls one frame per poll out of the fixture relay. A stage is captured when the observable
// state of the real Chat panel matches that frame's own expectation, so a frame that never reached the screen fails the
// capture instead of being illustrated after the fact.

import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  clickCheckStatus,
  facts,
  navigate,
  openBrowser,
  regions,
  resize,
  screenshot,
  submit,
  typePrompt,
  waitFor,
} from "./browser.mjs";
import { PROMPT, RUNS } from "./stages.mjs";

const DESKTOP = { width: 1280, height: 900, name: "desktop" };
const NARROW = { width: 390, height: 844, name: "narrow" };

// Every key an expectation may state, and the fact it is checked against.
export function matchesStage(expect, seen) {
  if (expect.activity && JSON.stringify(expect.activity) !== JSON.stringify(seen.activityParagraphs)) return false;
  if (expect.toolCards !== undefined && seen.toolCards !== expect.toolCards) return false;
  if (expect.toolStatuses && JSON.stringify(expect.toolStatuses) !== JSON.stringify(seen.toolStatuses)) return false;
  if (expect.contains && !expect.contains.every((value) => seen.answerText.includes(value))) return false;
  if (expect.absent && expect.absent.some((value) => seen.answerText.includes(value))) return false;
  if (expect.sourceContains && !expect.sourceContains.every((value) => seen.answerSource.includes(value))) return false;
  if (expect.composerStatus !== undefined && !(seen.composerStatus ?? "").includes(expect.composerStatus)) return false;
  if (expect.draft !== undefined && seen.draft !== expect.draft) return false;
  if (expect.send === "enabled" && seen.sendDisabled !== false) return false;
  if (expect.send === "disabled" && seen.sendDisabled !== true) return false;
  if (expect.transcripts !== undefined && seen.turns !== expect.transcripts) return false;
  return true;
}

// What the frame says about itself, in the words the report and the comparison page use.
function describe(seen) {
  return {
    activityParagraphs: seen.activityParagraphs,
    activityVisible: seen.activityParagraphs.length > 0,
    toolCards: seen.toolCards,
    toolStatuses: seen.toolStatuses,
    toolNames: seen.toolNames,
    thinking: seen.thinking,
    composerStatus: seen.composerStatus,
    sendDisabled: seen.sendDisabled,
    answerLength: seen.answerText.length,
  };
}

export async function capture({ origin, page, outDir, runNames = Object.keys(RUNS), onStage = () => {} }) {
  const shotsDir = join(outDir, "shots");
  await mkdir(shotsDir, { recursive: true });
  const browser = await openBrowser();
  const runs = [];
  try {
    for (const runName of runNames) {
      const selected = await (await fetch(`${origin}/__fixture/select?run=${encodeURIComponent(runName)}`)).json();
      assert.equal(selected.run, runName);
      if (process.env.CTS_DEBUG) {
        process.stdout.write(`select ${runName}: initial=${selected.initial?.id ?? "none"} frames=${selected.frames.map((f) => f.id).join(",")}\n`);
      }

      await resize(browser.command, DESKTOP.width, DESKTOP.height);
      await navigate(browser.command, browser.run, page);
      await waitFor(browser.run, (seen) => seen.fresh && seen.loaded && seen.ready, {
        label: "the Chat panel with a session on the new document",
      });

      const stages = [];
      const record = async (stage) => {
        const seen = await waitFor(browser.run, (candidate) => matchesStage(stage.expect, candidate), {
          label: `stage ${stage.id} (${JSON.stringify(stage.expect)})`,
        });
        const markup = await regions(browser.run);
        const shots = {};
        for (const size of [DESKTOP, NARROW]) {
          await resize(browser.command, size.width, size.height);
          await sleep(80);
          shots[size.name] = await screenshot(browser.command);
          await writeFile(join(shotsDir, `${runName}-${stage.id}-${size.name}.png`), shots[size.name]);
        }
        await resize(browser.command, DESKTOP.width, DESKTOP.height);
        const captured = {
          run: runName,
          runLabel: selected.label,
          illustrative: selected.illustrative === true,
          id: stage.id,
          label: stage.label,
          note: stage.note,
          expect: stage.expect,
          event: stage.event ?? null,
          capturedAt: Date.now(),
          observed: describe(seen),
          facts: seen,
          regions: markup,
          shots: { desktop: `${runName}-${stage.id}-desktop.png`, narrow: `${runName}-${stage.id}-narrow.png` },
        };
        stages.push(captured);
        onStage(captured);
        return captured;
      };

      // The state a load lands on: the typed draft, a pending turn from history, or a settled transcript.
      if (selected.prepare === "draft") await typePrompt(browser.run, PROMPT);
      if (selected.initial) await record(selected.initial);

      if (selected.action === "submit") await submit(browser.run);
      else if (selected.action === "check") await clickCheckStatus(browser.run);

      for (const [index, stage] of selected.frames.entries()) {
        await record(stage);
        // Move the script on only once the state it is on has been captured and kept.
        if (index < selected.frames.length - 1) {
          const advanced = await (await fetch(`${origin}/__fixture/advance`)).json();
          assert.equal(advanced.stage?.id, selected.frames[index + 1].id, "the fixture script and the capture disagree");
        }
      }

      const state = await (await fetch(`${origin}/__fixture/state`)).json();
      // A poll answers with the frame it is on for as long as the page keeps asking, so the script's order is the order
      // in which frames first appear.
      const served = [...new Set(state.served.map((entry) => entry.id))];
      const expected = selected.frames.map((stage) => stage.id);
      assert.deepEqual(served, expected, `${runName}: the relay served a different sequence than the script names`);
      if (selected.action === "submit") {
        assert.equal(state.submitted.text, PROMPT, `${runName}: the composer submitted different text`);
      }
      runs.push({ run: runName, label: selected.label, illustrative: selected.illustrative === true,
        stages, served, submitted: state.submitted ?? null });
    }
  } finally {
    await browser.close();
  }

  const capture = {
    capturedAt: new Date().toISOString(),
    // Captured: every stage below was reached on screen in Chromium and recorded from the live DOM.
    captured: runs.flatMap((run) => run.stages.map((stage) => `${run.run}/${stage.id}`)),
    runs,
    security: browser.security,
  };
  await writeFile(join(outDir, "capture.json"), `${JSON.stringify(capture, null, 2)}\n`);
  return capture;
}
