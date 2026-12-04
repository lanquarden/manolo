// Render the sixteen captured stages of the #44 fixture as one pane page per stage and side.
//
// The input is a `fixtures/chat-turn-stages/run.mjs` output directory: `frames.json` (one entry per stage, with the
// labels and the illustrative flag) and `frames/<run>--<stage>.json` (the captured *markup* of the real Chat panel for
// that stage, and the prototype's markup for the same event). The output is what a Task's own browser can open and
// `preview_image` can capture:
//
//   panes/<n>-current.html    the real page's transcript, composer and model bar for stage n, as captured
//   panes/<n>-proposed.html   the prototype's answer body for the same event, with the same captured composer and bar
//   stages.json               the order, labels and revision a report names
//
// Both panes are inert markup styled by the export's own compiled stylesheet; the shell around each is the one the real
// page uses (`web/app/globals.css` `.workspace-chat`), copied from `fixtures/chat-turn-stages/compare.mjs` so a pane is
// laid out exactly as the comparison page lays it out. Nothing here runs a browser, reads the network or touches the
// repository's relay: `run.mjs` has already done the capture, and this file only re-writes its result.

import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { escape } from "../chat-turn-stages/prototype.mjs";

// The transcript wrapper of the real page, verbatim from `compare.mjs`: the same element, classes and role, so the
// proposed pane is drawn inside the same shell as the captured one.
const logShell = (label, body) =>
  `<div class="min-h-0 flex-1 overflow-y-hidden" aria-label="${escape(label)}" role="log">` +
  `<div class="flex h-full w-full flex-col-reverse overflow-y-auto chat-scroll">` +
  `<div class="flex min-h-full shrink-0 flex-col gap-4 p-4 px-0 py-2 sm:gap-5 sm:px-4">${body}</div>` +
  `</div></div>`;

const PAGE = (body) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Chat turn stage</title>
<link rel="stylesheet" href="/app.css">
<style>
  /* The screen the capture is of: the panel fills the viewport, which is what the Chat view does in the workspace. */
  html, body { margin: 0; height: 100%; }
  body { display: flex; flex-direction: column; background: var(--background); color: var(--foreground); }
  .workspace-chat { flex: 1 1 auto; justify-content: flex-end; }
</style>
</head>
<body>
<div class="workspace-chat">${body}</div>
</body>
</html>
`;

function revision(root) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
}

// `--flag`, `--flag=value` and `--flag value` all work.
function argument(name) {
  const index = process.argv.findIndex((value) => value === `--${name}` || value.startsWith(`--${name}=`));
  if (index === -1) return undefined;
  const [head, inline] = process.argv[index].split("=");
  if (inline !== undefined) return inline;
  if (head === `--${name}`) {
    const next = process.argv[index + 1];
    return next !== undefined && !next.startsWith("--") ? next : true;
  }
  return true;
}

export async function renderPanes({ framesDir, outDir, root }) {
  const manifest = JSON.parse(await readFile(join(framesDir, "frames.json"), "utf8"));
  if (!Array.isArray(manifest.stages) || manifest.stages.length === 0) throw new Error("frames.json carries no stages");
  const panesDir = join(outDir, "panes");
  await mkdir(panesDir, { recursive: true });
  await copyFile(join(framesDir, "app.css"), join(outDir, "app.css"));
  const stages = [];
  for (const [position, stage] of manifest.stages.entries()) {
    const frame = JSON.parse(await readFile(join(framesDir, "frames", `${stage.run}--${stage.id}.json`), "utf8"));
    const captured = frame.captured?.baseline;
    const prototype = frame.prototype?.html;
    if (!captured || typeof captured.composer !== "string" || typeof prototype !== "string") {
      throw new Error(`stage ${stage.run}/${stage.id} was not captured with both sides`);
    }
    const number = position + 1;
    const current = `${captured.log ?? ""}${captured.composer}${captured.rest ?? ""}`;
    const proposed = `${logShell("Prototype chat messages", prototype)}${captured.composer}${captured.rest ?? ""}`;
    await writeFile(join(panesDir, `${number}-current.html`), PAGE(current));
    await writeFile(join(panesDir, `${number}-proposed.html`), PAGE(proposed));
    stages.push({
      number,
      run: stage.run,
      id: stage.id,
      label: stage.label,
      illustrative: stage.illustrative === true,
      note: stage.note,
      current: `panes/${number}-current.html`,
      proposed: `panes/${number}-proposed.html`,
    });
  }
  const result = {
    // The revision the export was built from, i.e. the baseline the Current panes show. The report names it so a
    // reader can tell which main the comparison was captured against.
    baseline: { revision: revision(root), stages: "fixtures/chat-turn-stages @ 73c44fdca4b939928c62a8e6759bd04163b67401" },
    capturedAt: manifest.capturedAt,
    stages,
    illustrative: stages.filter((stage) => stage.illustrative).map((stage) => stage.number),
  };
  await writeFile(join(outDir, "stages.json"), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

async function main() {
  const root = fileURLToPathRoot();
  const framesDir = argument("frames");
  const outDir = argument("out");
  if (typeof framesDir !== "string") throw new Error("--frames <dir> is required (a chat-turn-stages run output)");
  if (typeof outDir !== "string") throw new Error("--out <dir> is required");
  if (!existsSync(join(framesDir, "frames.json"))) {
    throw new Error(`${framesDir} has no frames.json; run fixtures/chat-turn-stages/run.mjs --out ${framesDir} first`);
  }
  const result = await renderPanes({ framesDir: resolve(framesDir), outDir: resolve(outDir), root });
  process.stdout.write(
    `inbox comparison: ${result.stages.length} stages, ${result.stages.length * 2} panes in ${resolve(outDir)}\n` +
    `baseline revision: ${result.baseline.revision ?? "(not a git checkout)"}\n` +
    `illustrative: ${result.illustrative.join(", ") || "none"}\n`,
  );
}

function fileURLToPathRoot() {
  return resolve(new URL("../../", import.meta.url).pathname);
}

if (process.argv[1] && new URL(import.meta.url).pathname === resolve(process.argv[1])) {
  await main().catch((error) => {
    process.stderr.write(`\ninbox-comparison render: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
