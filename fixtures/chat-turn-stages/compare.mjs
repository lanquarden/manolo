// Build the before/after page and the stage frames a later Inbox preview can reuse.
//
// One stage = one event. The left pane is the captured markup of the real Chat panel for that event; the right pane is the
// prototype's answer body for the same event, with the real captured composer and model bar underneath so the only
// difference on screen is the one under review.
//
// The page is inert by default: every stage is on the page, stacked, with no script. The step-through controls are an
// addition, so a preview that cannot run script still shows the whole sequence.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { UNAVAILABLE } from "./stages.mjs";
import { escape, foldStages, mark, renderFrame } from "./prototype.mjs";

// The transcript wrapper the real page uses, so the captured and prototype panes are laid out by the same rules.
const logShell = (label, body) =>
  `<div class="min-h-0 flex-1 overflow-y-hidden" aria-label="${escape(label)}" role="log">` +
  `<div class="flex h-full w-full flex-col-reverse overflow-y-auto chat-scroll">` +
  `<div class="flex min-h-full shrink-0 flex-col gap-4 p-4 px-0 py-2 sm:gap-5 sm:px-4">${body}</div>` +
  `</div></div>`;

// Escaped text, with `backticks` rendered as inline code - the fixture's notes quote field names that way.
const rich = (text) => escape(text).replace(/`([^`]+)`/g, "<code>$1</code>");

const observedLine = (stage) => {
  const seen = stage.observed;
  const activity = seen.activityParagraphs.length > 0
    ? `a generic status paragraph ${seen.activityParagraphs.map((text) => `“${text}”`).join(", ")}`
    : "no status paragraph at all";
  const cards = seen.toolCards === 0 ? "no tool card" : `${seen.toolCards} tool card${seen.toolCards === 1 ? "" : "s"}` +
    (seen.toolStatuses.length ? ` (${seen.toolStatuses.join(", ")})` : "");
  return `Captured on screen: ${activity}; ${cards}; composer reads “${seen.composerStatus ?? "—"}”.`;
};

function stageArticle({ stage, position, total, run, model, promptHtml }) {
  const prototype = renderFrame(model, { promptHtml });
  const baselinePane =
    `<div class="workspace-chat">${stage.regions.log}${stage.regions.composer}${stage.regions.rest}</div>`;
  const prototypePane =
    `<div class="workspace-chat">${logShell("Prototype chat messages", prototype)}${stage.regions.composer}${stage.regions.rest}</div>`;
  const badge = stage.illustrative
    ? `<span class="cts-badge cts-badge-illustrative" title="The payload is not producible by today's relay">illustrative payload</span>`
    : `<span class="cts-badge">captured</span>`;
  return (
    `<article class="cts-stage" data-cts-stage="${position + 1}" data-run="${escape(run.run)}" data-stage="${escape(stage.id)}" ` +
    `data-phase="${escape(model.phase)}" data-activity="${model.phase === "idle" ? "no" : "yes"}" ` +
    `data-prose="${model.proseKind === "none" ? "no" : "yes"}" data-illustrative="${stage.illustrative ? "true" : "false"}" ` +
    `id="stage-${position + 1}">` +
    `<header class="cts-stage-head">` +
    `<h2><span class="cts-num">${position + 1}/${total}</span> ${escape(stage.label)} ` +
    `<span class="cts-run">${escape(run.run)}</span>${badge}</h2>` +
    `<p class="cts-note">${rich(stage.note ?? "")}</p>` +
    `<p class="cts-observed">${escape(observedLine(stage))}</p>` +
    `<p class="cts-observed cts-prototype-fact">Prototype on screen: ${escape(prototypeFact(model))}.</p>` +
    `</header>` +
    `<div class="cts-pair">` +
    `<figure class="cts-pane"><figcaption>Baseline — current main, captured</figcaption>` +
    `<div class="cts-viewport" data-cts-viewport="baseline">${baselinePane}</div></figure>` +
    `<figure class="cts-pane"><figcaption>Prototype — one stable activity region</figcaption>` +
    `<div class="cts-viewport" data-cts-viewport="prototype">${prototypePane}</div></figure>` +
    `</div></article>`
  );
}

function prototypeFact(model) {
  const parts = [];
  if (model.phase === "idle") parts.push("no activity region yet (nothing has been sent)");
  else parts.push(`activity region “${model.phase}”`);
  const calls = model.rounds.flatMap((round) => round.tools).length + (model.current?.tools.length ?? 0);
  if (calls) parts.push(`${calls} tool call${calls === 1 ? "" : "s"} listed`);
  if (model.prose) parts.push(`prose ${model.proseKind}`);
  if (model.terminal) parts.push(`terminal: ${model.terminal}`);
  return parts.join("; ");
}

function legend() {
  const tones = ["running", "queued", "waiting", "success", "failure", "cancelled", "unknown"];
  const names = {
    running: "a call or the model is working",
    queued: "work has not started",
    waiting: "paused, or a retry is scheduled",
    success: "finished and succeeded",
    failure: "finished and failed",
    cancelled: "skipped, cancelled or aborted",
    unknown: "no status recorded",
  };
  return (
    `<section class="cts-card"><h2>State cues</h2>` +
    `<p class="cts-muted">The prototype reuses the workspace's one status vocabulary (<code>web/lib/status.ts</code> and <code>web/components/status-cue.tsx</code>): the same shape, colour and screen-reader label a Task row and the real tool cards use.</p>` +
    `<ul class="cts-legend">${tones
      .map((tone) => `<li>${mark(tone, names[tone])}<span>${escape(names[tone])}</span></li>`)
      .join("")}</ul></section>`
  );
}

export async function writeComparison({ capture, outDir, cssFile, runNames, provenance }) {
  const framesDir = join(outDir, "frames");
  await mkdir(framesDir, { recursive: true });

  const runs = capture.runs.filter((run) => runNames.includes(run.run));
  const stages = [];
  const articles = [];
  for (const run of runs) {
    const models = foldStages(run.stages);
    for (const [index, stage] of run.stages.entries()) {
      const model = models[index];
      articles.push(
        stageArticle({
          stage: { ...stage, regions: stage.regions, observed: stage.observed, illustrative: stage.illustrative === true },
          position: stages.length,
          total: capture.captured.length,
          run,
          model,
          promptHtml: stage.regions.prompt ?? "",
        })
      );
      const promptHtml = stage.regions.prompt ?? "";
      const prototype = renderFrame(model, { promptHtml });
      stages.push({
        run: run.run,
        runLabel: run.label,
        id: stage.id,
        label: stage.label,
        note: stage.note,
        illustrative: stage.illustrative === true,
        phase: model.phase,
        scratch: {
          activity: model.phase !== "idle",
          prose: model.proseKind !== "none",
          terminal: model.terminal,
          calls: model.rounds.flatMap((round) => round.tools).length + (model.current?.tools.length ?? 0),
          proseKind: model.proseKind,
        },
        shots: stage.shots,
        baseline: stage.regions,
        prototype,
        observed: stage.observed,
        event: stage.event,
        capturedAt: stage.capturedAt,
      });
      await writeFile(
        join(framesDir, `${run.run}--${stage.id}.json`),
        `${JSON.stringify(
          {
            run: run.run,
            id: stage.id,
            label: stage.label,
            note: stage.note,
            illustrative: stage.illustrative === true,
            phase: model.phase,
            event: stage.event,
            captured: { baseline: stage.regions, observed: stage.observed, shots: stage.shots },
            prototype: { html: prototype, activity: model.phase !== "idle", prose: model.proseKind !== "none" },
            needs: ["app.css"],
          },
          null,
          2
        )}\n`
      );
    }
  }

  await writeFile(
    join(outDir, "frames.json"),
    `${JSON.stringify(
      {
        note: "One entry per captured stage. `baseline` is the page's own markup, `prototype` its markup for the same event. Both render with app.css and no script.",
        capturedAt: capture.capturedAt,
        stages: stages.map(({ prototype, baseline, ...rest }) => rest),
        unavailable: UNAVAILABLE,
        illustrative: stages.filter((stage) => stage.illustrative).map((stage) => `${stage.run}/${stage.id}`),
      },
      null,
      2
    )}\n`
  );

  const total = stages.length;
  const articleHtml = articles.join("\n");

  const stageOptions = stages
    .map((stage, index) => `<option value="${index + 1}">${index + 1}. ${escape(stage.label)} (${escape(stage.run)})</option>`)
    .join("");

  const unavailable = UNAVAILABLE
    .map((entry) => `<li><strong>${rich(entry.stage)}</strong> — ${rich(entry.why)}</li>`)
    .join("");

  // Where the left pane came from, in the reader's own view of the page: a build of a named commit, captured now.
  const captured = provenance
    ? `<p class="cts-sub cts-provenance">Baseline captured for this page: <code>web/out</code> built from commit
      <code>${escape(provenance.commit)}</code> and driven in ${escape(provenance.browser)} on
      ${escape(provenance.capturedAt)}. It is a fresh capture of that screen, not a stored screenshot.</p>`
    : "";

  const html = `<!doctype html>
<html lang="en" data-cts-mode="all">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Chat turn stages — before/after</title>
<link rel="stylesheet" href="${escape(cssFile)}">
<style>
  /* Page chrome only. Every element inside a pane is styled by the export's own stylesheet. */
  html, body { margin: 0; }
  body { background: var(--background); color: var(--foreground); font: 15px/1.55 Inter, ui-sans-serif, system-ui, sans-serif; }
  .cts-wrap { max-width: 92rem; margin: 0 auto; padding: 1.5rem clamp(.8rem, 2vw, 2rem) 4rem; }
  .cts-title { font-size: 1.35rem; font-weight: 650; margin: 0 0 .35rem; }
  .cts-sub { margin: 0; color: var(--muted-foreground); }
  .cts-provenance { margin-top: .5rem; font-size: .82rem; }
  .cts-card { border: 1px solid var(--border); border-radius: .75rem; padding: 1rem; margin: 1.25rem 0; background: var(--card); }
  .cts-card h2 { font-size: .95rem; font-weight: 600; margin: 0 0 .4rem; }
  .cts-card p, .cts-card li { color: var(--muted-foreground); }
  .cts-muted { color: var(--muted-foreground); }
  .cts-legend { display: flex; flex-wrap: wrap; gap: .35rem 1rem; list-style: none; padding: 0; margin: .6rem 0 0; }
  .cts-legend li { display: flex; align-items: center; gap: .35rem; }
  .cts-controls { position: sticky; top: 0; z-index: 5; display: flex; flex-wrap: wrap; align-items: center; gap: .5rem;
    padding: .6rem 0; background: color-mix(in srgb, var(--background) 92%, transparent); backdrop-filter: blur(6px); }
  .cts-controls button, .cts-controls select { font: inherit; color: var(--foreground); background: var(--raised, var(--card));
    border: 1px solid var(--border); border-radius: .5rem; padding: .3rem .7rem; }
  .cts-controls button { cursor: pointer; }
  .cts-controls button:disabled { opacity: .45; cursor: default; }
  .cts-position { color: var(--muted-foreground); font-variant-numeric: tabular-nums; min-width: 5rem; text-align: center; }
  .cts-stage { border-top: 1px solid var(--border); padding: 1.1rem 0 1.6rem; }
  .cts-stage-head h2 { font-size: 1rem; font-weight: 650; margin: 0 0 .25rem; display: flex; flex-wrap: wrap; align-items: center; gap: .45rem; }
  .cts-num { font-family: ui-monospace, monospace; color: var(--muted-foreground); font-size: .8rem; }
  .cts-run { font-family: ui-monospace, monospace; font-size: .72rem; color: var(--muted-foreground); border: 1px solid var(--border); border-radius: 99rem; padding: 0 .45rem; }
  .cts-badge { font-size: .7rem; border-radius: 99rem; padding: .05rem .5rem; border: 1px solid var(--border); color: var(--status-success, #6ee7a8); }
  .cts-badge-illustrative { color: var(--status-running, #f5a524); }
  .cts-note { margin: .2rem 0; color: var(--foreground); }
  .cts-observed { margin: .15rem 0; color: var(--muted-foreground); font-size: .82rem; }
  .cts-prototype-fact { color: var(--foreground); }
  .cts-pair { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 1rem; margin-top: .7rem; align-items: start; }
  .cts-pane { margin: 0; min-width: 0; }
  .cts-pane figcaption { font-size: .74rem; text-transform: uppercase; letter-spacing: .04em; color: var(--muted-foreground); margin-bottom: .35rem; }
  .cts-viewport { height: 34rem; display: flex; flex-direction: column; overflow: hidden; border: 1px solid var(--border);
    border-radius: .75rem; background: var(--background); }
  .cts-viewport > .workspace-chat { flex: 1; min-height: 0; padding-top: .2rem; }
  html[data-cts-mode="single"] .cts-stage { display: none; }
  html[data-cts-mode="single"] .cts-stage[data-cts-current="true"] { display: block; }
  @media (max-width: 62rem) {
    .cts-pair { grid-template-columns: minmax(0, 1fr); }
    .cts-viewport { height: 28rem; }
  }
</style>
</head>
<body>
<main class="cts-wrap">
  <h1 class="cts-title">Chat turn stages — before and after</h1>
  <p class="cts-sub">${total} captured stages across ${runs.length} runs. The left pane of each pair is the real Chat panel's markup for
    that event, captured from Chromium; the right pane is the prototype for the same event. Both are driven by the event shown
    in the stage's <code>event</code> field in <code>frames.json</code>.</p>
  ${captured}

  <section class="cts-card">
    <h2>What this fixture is proving</h2>
    <ul>
      <li><strong>Before:</strong> the answer mounts a generic status paragraph only while the turn is pending and no tool call is
        projected (<code>web/features/chat/turn-view.tsx</code>, <code>Answer</code>). It therefore disappears the moment a tool
        card appears, and comes back between rounds — the flicker is in the mount condition, not in the wording.</li>
      <li><strong>After:</strong> one activity region owns the state for the whole turn. Its head changes (queued → thinking → using
        tools → waiting for the model → retrying → writing → done/failed) and never unmounts; finished rounds stay listed; prose
        lives in its own block below it and is never replaced by a status sentence.</li>
      <li>Both panes are inert markup. The only script on this page is the optional step-through control.</li>
    </ul>
  </section>

  <section class="cts-card">
    <h2>How the left pane was captured</h2>
    <ul>
      <li>The page is the repository's own <code>web/out</code> export, loaded in Chromium with no modification.</li>
      <li>A loopback fixture relay answers the four Chat routes with the scripted frames in <code>fixtures/chat-turn-stages/stages.mjs</code>;
        the prompt is typed into the real composer and submitted, and the screen's own 800 ms poll pulls one frame per stage.</li>
      <li>Each stage was recorded only after the live DOM matched that frame's expectation, and the capture asserts the order in
        which the relay served the frames. What was observed is printed under each stage heading.</li>
      <li>${escape(`${capture.captured.length} stage frames captured; ${stages.filter((stage) => stage.illustrative).length} frame uses an illustrative payload.`)}</li>
    </ul>
  </section>

  ${legend()}

  <section class="cts-card">
    <h2>Stages this script cannot show</h2>
    <ul>${unavailable}</ul>
  </section>

  <div class="cts-controls" hidden>
    <button type="button" data-cts-prev>◀ Previous</button>
    <span class="cts-position" data-cts-position>1 / ${total}</span>
    <button type="button" data-cts-next>Next ▶</button>
    <select data-cts-jump aria-label="Jump to stage">${stageOptions}</select>
    <button type="button" data-cts-all>Show all stages</button>
  </div>

  <div id="cts-stages">
${articleHtml}
  </div>
</main>
<script>
  (() => {
    const root = document.documentElement;
    const controls = document.querySelector(".cts-controls");
    const stages = [...document.querySelectorAll(".cts-stage")];
    const position = document.querySelector("[data-cts-position]");
    const previous = document.querySelector("[data-cts-prev]");
    const next = document.querySelector("[data-cts-next]");
    const jump = document.querySelector("[data-cts-jump]");
    const showAll = document.querySelector("[data-cts-all]");
    let index = 0;

    // Without script every stage is simply on the page. The controls only appear once they can work.
    controls.hidden = false;
    const render = () => {
      stages.forEach((stage, at) => { stage.dataset.ctsCurrent = String(at === index); });
      position.textContent = (index + 1) + " / " + stages.length;
      previous.disabled = index === 0;
      next.disabled = index === stages.length - 1;
      jump.value = String(index + 1);
      location.hash = "stage-" + (index + 1);
    };
    const stepOnly = () => {
      root.dataset.ctsMode = "single";
      render();
    };
    const step = (by) => {
      index = Math.min(stages.length - 1, Math.max(0, index + by));
      stepOnly();
      stages[index].scrollIntoView({ block: "start", behavior: "smooth" });
    };
    previous.addEventListener("click", () => step(-1));
    next.addEventListener("click", () => step(1));
    jump.addEventListener("change", () => {
      index = Number(jump.value) - 1;
      stepOnly();
      stages[index].scrollIntoView({ block: "start", behavior: "smooth" });
    });
    showAll.addEventListener("click", () => {
      root.dataset.ctsMode = "all";
      stages.forEach((stage) => delete stage.dataset.ctsCurrent);
    });
    addEventListener("keydown", (event) => {
      if (event.key === "ArrowRight") step(1);
      else if (event.key === "ArrowLeft") step(-1);
    });
    // The transcript scroller is column-reverse (newest at the bottom, negative offsets for older content), so a static
    // frame would otherwise open on the end of a long answer. Show the head of the answer instead: this is a mockup, not
    // the live screen, and the activity region is what the reader came for.
    document.querySelectorAll(".cts-viewport .chat-scroll").forEach((node) => { node.scrollTop = -node.scrollHeight; });

    // A deep link opens on its stage; nothing else switches to step mode, so the page stays inert by default.
    const deepLink = /^#stage-(\\d+)$/.exec(location.hash);
    if (deepLink) {
      index = Math.min(stages.length - 1, Math.max(0, Number(deepLink[1]) - 1));
      stepOnly();
    }
  })();
</script>
</body>
</html>
`;

  await writeFile(join(outDir, "compare.html"), html);

  // What the capture and the fold together establish, in the words the report uses.
  const activityStages = stages.filter((stage) => stage.observed.activityParagraphs.length > 0);
  const toolStages = stages.filter((stage) => stage.observed.toolCards > 0);
  const noRegion = stages.filter((stage) => stage.phase !== "idle" && !stage.scratch.activity);
  const proseDropped = stages.filter((stage) => stage.scratch.proseKind !== "none" && !stage.scratch.prose);
  const summary = [
    `stages captured: ${stages.length} across ${runs.length} runs (${runs.map((run) => `${run.run} ${run.stages.length}`).join(", ")})`,
    `baseline generic status paragraph on screen in: ${activityStages.map((stage) => `${stage.run}/${stage.id}`).join(", ") || "no stage"}`,
    `baseline tool cards on screen in: ${toolStages.map((stage) => `${stage.run}/${stage.id} (${stage.observed.toolCards})`).join(", ") || "no stage"}`,
    `prototype frames missing the stable activity region: ${noRegion.length}`,
    `prototype frames missing prose the event carried: ${proseDropped.length}`,
    `illustrative payload frames: ${stages.filter((stage) => stage.illustrative).map((stage) => `${stage.run}/${stage.id}`).join(", ") || "none"}`,
    `comparison page: ${join(outDir, "compare.html")}`,
    `frame index: ${join(outDir, "frames.json")}`,
  ].join("\n");

  return { summary, stages, page: join(outDir, "compare.html") };
}
