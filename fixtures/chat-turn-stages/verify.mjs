// Read the finished comparison page back in Chromium: the layout at desktop and phone widths, the inert default, the
// step-through control, and the one claim the prototype makes per stage - a stable activity region that never falls back
// to a bare status sentence.
//
// The page is served from a throwaway loopback server; nothing here reaches the network or the repository's own relay.

import assert from "node:assert/strict";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, relative, isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { openBrowser, resize, screenshot } from "./browser.mjs";
import { writeFile } from "node:fs/promises";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".js": "text/javascript; charset=utf-8",
};

function serveDirectory(dir) {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const file = normalize(join(dir, path === "/" ? "compare.html" : decodeURIComponent(path)));
    const rel = relative(dir, file);
    if (rel.startsWith("..") || isAbsolute(rel) || !existsSync(file) || statSync(file).isDirectory()) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    createReadStream(file).pipe(res);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

// Everything the page can be asked about without reading its source.
const READ = `(() => {
  const stages = [...document.querySelectorAll(".cts-stage")];
  const visible = (node) => Boolean(node && node.getClientRects().length > 0);
  const prototypePane = (stage) => stage.querySelector("[data-cts-viewport=prototype]");
  const baselinePane = (stage) => stage.querySelector("[data-cts-viewport=baseline]");
  const activityParagraphs = (pane) =>
    [...pane.querySelectorAll("p")].map((p) => p.textContent.trim()).filter((text) =>
      ["Queued.", "Running.", "Reply pending."].includes(text));
  return JSON.stringify({
    mode: document.documentElement.dataset.ctsMode,
    stages: stages.length,
    shown: stages.filter(visible).length,
    current: stages.filter((stage) => stage.dataset.ctsCurrent === "true").length,
    pairColumns: stages.length ? getComputedStyle(stages[0].querySelector(".cts-pair")).gridTemplateColumns.split(" ").length : 0,
    pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
    perStage: stages.map((stage) => ({
      id: stage.dataset.stage,
      run: stage.dataset.run,
      phase: stage.dataset.phase,
      expectActivity: stage.dataset.activity === "yes",
      activityRegions: prototypePane(stage) ? prototypePane(stage).querySelectorAll("[data-activity]").length : 0,
      genericParagraphs: prototypePane(stage) ? activityParagraphs(prototypePane(stage)) : [],
      baselineParagraphs: baselinePane(stage) ? activityParagraphs(baselinePane(stage)) : [],
      baselineOverflow: baselinePane(stage) ? baselinePane(stage).scrollWidth - baselinePane(stage).clientWidth : null,
      prototypeOverflow: prototypePane(stage) ? prototypePane(stage).scrollWidth - prototypePane(stage).clientWidth : null,
    })),
  });
})()`;

async function read(run) {
  return JSON.parse(await run(READ));
}

export async function verifyComparison({ outDir, frames }) {
  const server = await serveDirectory(outDir);
  const browser = await openBrowser();
  const checks = [];
  const check = (name, detail) => checks.push({ name, ...(detail === undefined ? {} : { detail }) });
  try {
    await resize(browser.command, 1280, 1000);
    await browser.command("Page.navigate", { url: `${server.origin}/compare.html` });
    let bothPanes;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        bothPanes = await read(browser.run);
        if (bothPanes.stages > 0) break;
      } catch {
        // navigation still committing
      }
      await sleep(50);
    }
    assert.ok(bothPanes, "the comparison page did not render");
    const desktop = bothPanes;

    // 1. Inert by default: every stage is on the page, nothing hidden, no step mode.
    assert.equal(desktop.mode, "all", "the page did not open in its inert, all-stages mode");
    assert.equal(desktop.shown, frames.stages.length, "not every stage is visible without using the controls");
    check("every stage is visible on load without using the controls", `${desktop.shown}/${frames.stages.length}`);

    // 2. Layout: two panes side by side at desktop width, one below the other on a phone.
    assert.equal(desktop.pairColumns, 2, "the desktop layout is not two panes side by side");
    assert.ok(desktop.pageOverflow <= 1, `the page overflows horizontally at 1280px by ${desktop.pageOverflow}px`);
    check("desktop layout is two panes side by side; no horizontal overflow", `columns ${desktop.pairColumns}, overflow ${desktop.pageOverflow}px`);

    // 3. Per stage: the prototype has exactly one activity region, never a bare status sentence, whenever the turn exists.
    const withActivity = desktop.perStage.filter((stage) => stage.expectActivity);
    const missing = withActivity.filter((stage) => stage.activityRegions !== 1);
    assert.deepEqual(missing, [], "a prototype stage is missing its activity region");
    const generic = desktop.perStage.filter((stage) => stage.genericParagraphs.length > 0);
    assert.deepEqual(generic, [], "a prototype stage still shows a bare Queued./Running. paragraph");
    check("every prototype stage has exactly one activity region and no bare status paragraph", `${withActivity.length} stages`);

    // 4. The before/after difference is real on the baseline side too: the generic sentence really does come and go.
    const baselineParagraphs = desktop.perStage.filter((stage) => stage.baselineParagraphs.length > 0).map((stage) => `${stage.run}/${stage.id}`);
    assert.ok(baselineParagraphs.length > 0, "the baseline never showed the generic status paragraph");
    check("the captured baseline still flickers the generic status paragraph", baselineParagraphs.join(", "));

    const crowded = desktop.perStage.filter((stage) => (stage.baselineOverflow ?? 0) > 1 || (stage.prototypeOverflow ?? 0) > 1);
    assert.deepEqual(crowded.map((stage) => `${stage.run}/${stage.id}`), [], "a pane overflows its own viewport horizontally");

    await writeFile(join(outDir, "compare-desktop.png"), await screenshot(browser.command));

    // 5. The step-through control actually steps: one stage at a time, and back to all of them.
    const stepped = JSON.parse(await browser.run(`(() => {
      document.querySelector("[data-cts-next]").click();
      document.querySelector("[data-cts-next]").click();
      const visible = [...document.querySelectorAll(".cts-stage")].filter((stage) => stage.getClientRects().length > 0);
      const position = document.querySelector("[data-cts-position]").textContent;
      document.querySelector("[data-cts-all]").click();
      const all = [...document.querySelectorAll(".cts-stage")].filter((stage) => stage.getClientRects().length > 0).length;
      return JSON.stringify({ stepped: visible.length, position, all, mode: document.documentElement.dataset.ctsMode });
    })()`));
    assert.equal(stepped.stepped, 1, "the step-through control does not show one stage at a time");
    assert.equal(stepped.position, `3 / ${frames.stages.length}`, "the step-through position is wrong after two steps");
    assert.equal(stepped.all, frames.stages.length, "“Show all stages” did not restore every stage");
    check("step-through shows one stage at a time and returns to all", `${stepped.position}, mode ${stepped.mode}`);

    // 6. Phone width: the pair stacks, the page does not scroll sideways, and the activity regions are still there.
    await resize(browser.command, 390, 844);
    await sleep(150);
    const narrow = await read(browser.run);
    assert.equal(narrow.pairColumns, 1, "the pair does not stack on a narrow screen");
    assert.ok(narrow.pageOverflow <= 1, `the page overflows horizontally at 390px by ${narrow.pageOverflow}px`);
    const narrowMissing = narrow.perStage.filter((stage) => stage.expectActivity && stage.activityRegions !== 1);
    assert.deepEqual(narrowMissing, [], "a prototype stage lost its activity region at 390px");
    check("narrow layout stacks the panes and keeps every activity region", `columns ${narrow.pairColumns}, overflow ${narrow.pageOverflow}px`);

    await writeFile(join(outDir, "compare-narrow.png"), await screenshot(browser.command));

    const report = {
      verifiedAt: new Date().toISOString(),
      widths: [1280, 390],
      stageCount: frames.stages.length,
      baselineStatusParagraphStages: baselineParagraphs,
      checks,
    };
    await writeFile(join(outDir, "verify.json"), `${JSON.stringify(report, null, 2)}\n`);
    return report;
  } finally {
    await browser.close();
    await server.close();
  }
}
