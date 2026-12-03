// Package a finished capture as one offline file the owner can download and open, and prove the package by reading it
// back: every entry is extracted again, its bytes are compared with the file it came from, and the extracted copy of
// compare.html is loaded from `file://` in Chromium to check that all stages, the step controls and the stylesheet work
// with no server and no network.
//
//   node fixtures/chat-turn-stages/package.mjs --from /tmp/chat-turn-stages --out /tmp/chat-turn-stages-review.zip
//
// `--commit <sha>` names the commit the package should say it captured (CI passes the pull request's head commit,
// because a CI checkout's own HEAD is the merge ref). It defaults to this checkout's HEAD.
//
// The archive holds one top-level folder, so unzipping it anywhere and opening `chat-turn-stages/compare.html` is the
// whole procedure. Nothing here reads a credential, and nothing leaves the machine: the only page loads are `file://`.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CHROMIUM, browserAvailable, resize } from "./browser.mjs";
import { workspaceChromium } from "../workspace-chromium.mjs";
import { readZip, writeZip } from "./zip.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const FOLDER = "chat-turn-stages";
const STAGES = 16;

function argument(name) {
  const index = process.argv.findIndex((value) => value === `--${name}` || value.startsWith(`--${name}=`));
  if (index === -1) return undefined;
  const [head, inline] = process.argv[index].split("=");
  if (inline !== undefined) return inline;
  const next = process.argv[index + 1];
  return next !== undefined && !next.startsWith("--") ? next : true;
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

// Every file under `dir`, as paths relative to it, sorted so two packages of the same capture list identically.
function walk(dir, prefix = "") {
  const found = [];
  for (const name of readdirSync(join(dir, prefix), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${name.name}` : name.name;
    if (name.isDirectory()) found.push(...walk(dir, rel));
    else if (name.isFile()) found.push(rel);
  }
  return found;
}

// What the package states about its own baseline. "Captured from this commit" has to mean the commit the reviewer can
// look at, so a CI checkout passes the branch commit in with `--commit` rather than reporting the merge ref it sits on.
function provenance(browser, commitOverride) {
  const rev = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  const commit = typeof commitOverride === "string" && commitOverride !== "" ? commitOverride : rev.status === 0 ? rev.stdout.trim() : "unknown";
  const subject = spawnSync("git", ["show", "-s", "--pretty=%s", commit], { cwd: root, encoding: "utf8" });
  const version = spawnSync(browser, ["--version"], { encoding: "utf8" });
  return {
    commit,
    subject: subject.status === 0 ? subject.stdout.trim() : "",
    browser: version.status === 0 ? version.stdout.trim() : "unknown",
    packagedAt: new Date().toISOString(),
  };
}

function openMe(info, illustrative, files) {
  return [
    "Chat turn stages — before/after, for design review (Manolo PR #44).",
    "",
    "OPEN THIS FILE: chat-turn-stages/compare.html",
    "",
    "Open it by double-clicking (file://). No server, no npm install, no network: compare.html links only the app.css",
    "next to it, and its one script is inline.",
    "",
    "What it shows: 16 stages of one Chat turn, each as a pair. The left pane of a pair is the real Chat screen — the",
    "repository's own web/out export, built from the commit below, driven in Chromium through the fixture relay by the",
    "real composer and the screen's own poll loop — captured as markup with the export's own stylesheet. The right pane",
    "is the proposed activity region for the same event, with the same captured composer and model bar underneath.",
    "Nothing in either pane comes from a live session, a credential or a real transcript: the prompt, tool arguments,",
    "output and reply are synthetic text written in fixtures/chat-turn-stages/stages.mjs.",
    "",
    "Baseline captured for this package:",
    `  commit  ${info.commit}`,
    `  subject ${info.subject || "(the commit is not in this checkout)"}`,
    `  export  built from that commit (npm --prefix web run build), captured ${info.packagedAt}`,
    `  browser ${info.browser}`,
    "",
    "This is a fresh capture from the commit above, not a reused screenshot of an older build.",
    "",
    "Illustrative stage (the payload cannot be produced by today's relay, it is labelled on the page and in frames.json):",
    ...(illustrative.length ? illustrative.map((id) => `  - ${id}`) : ["  (none)"]),
    "All other stages were captured from the real screen only after the live DOM matched the scripted frame.",
    "",
    "Also inside this folder:",
    "  app.css                  the export's compiled stylesheet both panes are rendered with",
    "  shots/*.png              the real app's screen for each stage, at 1280x900 and 390x844",
    "  frames.json              the stage index (event payload, what was observed, illustrative flags)",
    "  frames/<run>--<id>.json  one file per stage: event, captured baseline markup, prototype markup",
    "  capture.json             every stage's observed DOM facts and screenshots",
    "  verify.json              the in-browser checks and measured values for the comparison page",
    "  summary.txt              the capture run's printed summary",
    "  compare-desktop.png      the page at 1280 px; compare-narrow.png at 390 px",
    "  manifest.json            every file with its size and SHA-256",
    "",
    `Files in this package: ${files.length + 2} — the ${files.length} files listed above, this note, and manifest.json.`,
    "",
  ].join("\n");
}

function fileTree(dir) {
  const files = [];
  for (const rel of walk(dir)) {
    const path = join(dir, rel);
    files.push({ name: `${FOLDER}/${rel}`, data: readFileSync(path), mtime: statSync(path).mtime });
  }
  return files;
}

// The page as it exists on disk in the archive: all stages, the stylesheet from the folder, the step controls. The
// stylesheet's own rules are not read back (a `file://` document is its own origin, so `cssRules` throws there); what
// proves it loaded is the theme token it defines, as resolved on the page's own <body>.
const READ = `(() => {
  const stages = [...document.querySelectorAll(".cts-stage")];
  const visible = (node) => Boolean(node && node.getClientRects().length > 0);
  return JSON.stringify({
    stages: stages.length,
    shown: stages.filter(visible).length,
    mode: document.documentElement.dataset.ctsMode,
    sheets: document.styleSheets.length,
    background: getComputedStyle(document.body).backgroundColor,
    controls: !document.querySelector(".cts-controls").hidden,
    position: document.querySelector("[data-cts-position]").textContent,
    pairColumns: stages.length ? getComputedStyle(stages[0].querySelector(".cts-pair")).gridTemplateColumns.split(" ").length : 0,
    overflow: document.documentElement.scrollWidth - window.innerWidth,
  });
})()`;

async function checkExtracted(dir) {
  const page = pathToFileURL(join(dir, FOLDER, "compare.html")).href;
  const cleanups = [];
  const { command, run, requests } = await workspaceChromium({ after: (fn) => cleanups.push(fn) });
  await command("Page.enable");
  const read = async () => JSON.parse(await run(READ));
  const checks = [];
  const check = (name, ok, detail) => {
    checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
    assert.ok(ok, `${name}${detail === undefined ? "" : ` (${detail})`}`);
  };
  try {
    await resize(command, 1280, 1000);
    await command("Page.navigate", { url: page });
    let seen;
    for (let attempt = 0; attempt < 100; attempt++) {
      seen = await read().catch(() => null);
      if (seen && seen.stages > 0 && seen.sheets > 1) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    check("the downloaded page opens from file:// with every stage on it", seen && seen.stages === STAGES, `${seen?.stages ?? 0} stages`);
    check("the stages are all visible on load, without the controls", seen?.shown === STAGES, `${seen?.shown ?? 0}/${STAGES} shown`);
    check("the export's stylesheet loads from the folder itself", seen?.sheets > 1 && !/rgba\(0, 0, 0, 0\)|transparent|""|undefined/.test(seen?.background ?? ""), `styleSheets ${seen?.sheets}, body background ${seen?.background}`);
    check("both panes sit side by side at 1280 px", seen?.pairColumns === 2, `${seen?.pairColumns} columns`);
    check("no horizontal page overflow at 1280 px", (seen?.overflow ?? 999) <= 1, `${seen?.overflow}px`);

    // Step-through: next shows one stage, "show all" returns to every stage.
    const stepped = JSON.parse(await run(`(() => {
      document.querySelector("[data-cts-next]").click();
      const stages = [...document.querySelectorAll(".cts-stage")];
      const visible = (node) => Boolean(node && node.getClientRects().length > 0);
      return JSON.stringify({ shown: stages.filter(visible).length, position: document.querySelector("[data-cts-position]").textContent });
    })()`));
    check("the step control shows one stage at a time", stepped.shown === 1, `${stepped.shown} shown, position ${stepped.position}`);
    const back = JSON.parse(await run(`(() => {
      document.querySelector("[data-cts-all]").click();
      const stages = [...document.querySelectorAll(".cts-stage")];
      const visible = (node) => Boolean(node && node.getClientRects().length > 0);
      return JSON.stringify({ shown: stages.filter(visible).length });
    })()`));
    check("“Show all stages” puts every stage back", back.shown === STAGES, `${back.shown} shown`);

    await resize(command, 390, 844);
    const narrow = await read();
    check("the phone layout stacks the panes", narrow.pairColumns === 1, `${narrow.pairColumns} columns`);
    check("no horizontal page overflow at 390 px", narrow.overflow <= 1, `${narrow.overflow}px`);

    const remote = requests.filter((entry) => !/^(file|data|about):/.test(entry.url));
    check("the page made no network request", remote.length === 0, `${requests.length} requests, ${remote.length} remote`);
    return checks;
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}

async function main() {
  const fromArg = argument("from");
  if (typeof fromArg !== "string") throw new Error("--from <capture dir> is required (the directory run.mjs wrote)");
  const from = resolve(fromArg);
  if (!existsSync(join(from, "compare.html"))) throw new Error(`${from} has no compare.html; run the fixture first`);
  const out = resolve(
    typeof argument("out") === "string" ? argument("out") : join(from, "..", "chat-turn-stages-review.zip")
  );
  if (!browserAvailable()) {
    throw new Error(`no headless browser to verify the package with: ${CHROMIUM} did not answer --version (set CHROMIUM_BIN)`);
  }

  const frames = JSON.parse(readFileSync(join(from, "frames.json"), "utf8"));
  assert.equal(frames.stages.length, STAGES, `frames.json lists ${frames.stages.length} stages, not ${STAGES}`);
  const illustrative = frames.illustrative ?? [];

  const info = provenance(CHROMIUM, argument("commit"));
  const files = fileTree(from);
  files.push({ name: `${FOLDER}/OPEN-ME.txt`, data: Buffer.from(openMe(info, illustrative, files), "utf8"), mtime: new Date() });
  const manifest = {
    what: "Chat turn stages before/after review package (Manolo PR #44)",
    provenance: info,
    stages: frames.stages.length,
    illustrative,
    files: files.map((file) => ({ name: file.name, bytes: file.data.length, sha256: sha256(file.data) })),
  };
  files.push({ name: `${FOLDER}/manifest.json`, data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"), mtime: new Date() });

  const archive = writeZip(files);
  mkdirSync(resolve(out, ".."), { recursive: true });
  writeFileSync(out, archive);
  writeFileSync(`${out}.sha256`, `${sha256(archive)}  ${out.split("/").pop()}\n`);

  // Read the archive back and compare it with what went in: the package is proved by its own bytes, not by the write.
  const entries = readZip(readFileSync(out));
  assert.deepEqual(entries.map((entry) => entry.name), files.map((file) => file.name), "the archive's entry list differs");
  for (const entry of entries) {
    const source = files.find((file) => file.name === entry.name);
    assert.deepEqual(sha256(entry.data), sha256(source.data), `${entry.name} changed in the archive`);
  }

  const scratch = await mkdtemp(join(tmpdir(), "chat-turn-stages-package-"));
  const checks = [];
  try {
    for (const entry of entries) {
      const path = join(scratch, entry.name);
      mkdirSync(resolve(path, ".."), { recursive: true });
      writeFileSync(path, entry.data);
    }
    checks.push(...(await checkExtracted(scratch)));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }

  const printed = checks.map((entry) => `  ok  ${entry.name}${entry.detail === undefined ? "" : ` (${entry.detail})`}`).join("\n");
  process.stdout.write(
    `\npackaged ${entries.length} files into ${out}\n` +
      `  bytes  ${archive.length}\n  sha256 ${sha256(archive)}\n` +
      `  baseline commit ${info.commit} (${info.browser})\n` +
      `  stages ${frames.stages.length}, illustrative ${illustrative.length ? illustrative.join(", ") : "none"}\n\n` +
      `package verification, from the archive read back and opened from file:// in Chromium:\n${printed}\n\n` +
      `open after unzipping: ${FOLDER}/compare.html\n`
  );
}

await main().catch((error) => {
  process.stderr.write(`\nchat-turn-stages package: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
