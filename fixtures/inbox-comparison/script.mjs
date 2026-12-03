// Write the tool script a Task executes to capture the comparison and post it as one report.
//
// A Task has no way to upload a picture: the only picture it can put in an Inbox item is a capture of the browser it
// already drives (`preview_image`). So the script is exactly that work, written out: open each pane in the pod's own
// browser, capture it, and finally post one report whose sixteen frames name the thirty-two captures as their
// labelled Current/Proposed pairs.
//
// `fixture-tool-script:<path>` is fixture-only plumbing (`src/worker-runtime.mjs`, `MANOLO_MODE=fixture`): it lets a
// test drive that many real tool calls in one Task execution. A real Task makes the same calls itself.
//
// The payload is put through the product's own admission gate before it is written, so a fixture that drifted out of the
// contract fails here rather than in a Task.

import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { MAX_PREVIEW_BYTES, normaliseInboxPreview } from "../../src/inbox-preview.mjs";

const MAX_PROMPT = 2000;
const MAX_LABEL = 40;
const MAX_ALT = 200;
const MAX_TEXT = 400;

const fit = (value, max) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};

// The stage's own label: what the card's frame and the selector's option say. The selector numbers the options itself,
// so the label does not repeat the number, and the one illustrative stage keeps its marker visible inside the contract's
// 40-character cap by shortening the stage's own words instead of the marker.
const stageLabel = (stage) =>
  stage.illustrative ? fit(`${stage.label.slice(0, 22)} · illustrative`, MAX_LABEL) : fit(stage.label, MAX_LABEL);

export function previewFor(manifest) {
  const revision = manifest.baseline?.revision ? manifest.baseline.revision.slice(0, 12) : "an unrecorded revision";
  return {
    title: fit("Chat turn activity region — Current vs Proposed", 120),
    caption: fit(
      `Sixteen stages of the same synthetic turn, Current beside Proposed. Current is the built workspace as captured ` +
      `against main ${revision}; Proposed is the one stable activity region from the design review. ` +
      (manifest.illustrative?.length ? `Stage ${manifest.illustrative.join(", ")} is an illustrative payload.` : ""),
      500,
    ),
    frames: manifest.stages.map((stage) => ({
      label: stageLabel(stage),
      blocks: [{ kind: "text", text: fit(stage.note, MAX_TEXT) }],
      images: {
        before: {
          asset: `$${`current-${stage.number}`}.asset`,
          label: fit("Current", MAX_LABEL),
          alt: fit(`Stage ${stage.number} “${stage.label}” in the current Chat panel, as captured: ${stage.note}`, MAX_ALT),
        },
        after: {
          asset: `$${`proposed-${stage.number}`}.asset`,
          label: fit("Proposed", MAX_LABEL),
          alt: fit(`Stage ${stage.number} “${stage.label}” in the proposed one-region design for the same event.`, MAX_ALT),
        },
      },
    })),
  };
}

export function reportPrompt(manifest) {
  const revision = manifest.baseline?.revision ?? "an unrecorded revision";
  const illustrative = manifest.illustrative?.length
    ? ` Stage ${manifest.illustrative.join(", ")} is an illustrative payload: the view knows a settled skipped call but no relay projection emits one, and the frame says so.`
    : "";
  return fit(
    `Review the Chat turn’s status region across all ${manifest.stages.length} captured stages. Every stage shows the same ` +
    `synthetic event twice: Current is the built workspace captured against main ${revision}, proposed is the design ` +
    `review’s single stable activity region for the same frame. Choose a stage to compare the pair.${illustrative}`,
    MAX_PROMPT,
  );
}

// The whole sequence: one open and one capture per pane, then the report. Each capture is named, so the report can
// reference the asset it returned without guessing.
export function buildScript({ manifest, base }) {
  const preview = previewFor(manifest);
  const steps = [];
  for (const stage of manifest.stages) {
    for (const side of ["current", "proposed"]) {
      steps.push({
        call: `${side}-${stage.number}-open`,
        name: "browser_open",
        args: { url: `${base}/${stage[side]}` },
      });
      steps.push({ call: `${side}-${stage.number}`, name: "preview_image", args: {} });
    }
  }
  steps.push({
    call: "report",
    name: "post_inbox",
    args: { kind: "report", prompt: reportPrompt(manifest), preview },
  });
  return { base, prompt: reportPrompt(manifest), preview, steps };
}

// The template names the capture each side will be *after* the work runs, so the gate sees the same payload with a
// stand-in id of the exact shape the ledger mints. A placeholder and an id are the same length, so the byte count the
// contract caps here is the byte count of the real report.
export function normaliseScript(script) {
  const stand = (value) => {
    if (typeof value === "string" && value.startsWith("$")) return "0".repeat(32);
    if (Array.isArray(value)) return value.map(stand);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, stand(entry)]));
    return value;
  };
  const checked = normaliseInboxPreview(stand(script.preview));
  const bytes = Buffer.byteLength(JSON.stringify(checked), "utf8");
  if (bytes > MAX_PREVIEW_BYTES) throw new Error(`the assembled preview is ${bytes} bytes`);
  return { ...script, bytes };
}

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

async function main() {
  const dir = argument("dir");
  const base = argument("base");
  const out = argument("out");
  if (typeof dir !== "string" || typeof base !== "string") throw new Error("--dir <rendered panes> and --base <url> are required");
  const manifest = JSON.parse(await readFile(resolve(dir, "stages.json"), "utf8"));
  const script = normaliseScript(buildScript({ manifest, base: base.replace(/\/$/, "") }));
  const text = `${JSON.stringify({ prompt: script.prompt, steps: script.steps }, null, 2)}\n`;
  if (typeof out === "string") await writeFile(resolve(out), text);
  else process.stdout.write(text);
  process.stderr.write(`inbox comparison script: ${script.steps.length} tool calls, preview ${script.bytes} bytes\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  await main().catch((error) => {
    process.stderr.write(`\ninbox-comparison script: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
