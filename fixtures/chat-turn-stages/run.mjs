// The one entry point: build (if needed), serve the export behind the fixture relay, walk every stage in Chromium, write
// the comparison page and the stage frames.
//
//   node fixtures/chat-turn-stages/run.mjs                 # full capture + comparison page
//   node fixtures/chat-turn-stages/run.mjs --out ./tmp/x   # write the artifacts somewhere else
//   node fixtures/chat-turn-stages/run.mjs --only=success  # one run only (faster while iterating)
//   node fixtures/chat-turn-stages/run.mjs --no-build      # reuse web/out as it is
//   node fixtures/chat-turn-stages/run.mjs --build         # rebuild web/out first
//
// Output defaults to a fresh directory under the OS temp dir: the capture never writes into the checkout. `--out` is for
// putting the same artifacts where a reviewer can open them.

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { browserAvailable, CHROMIUM } from "./browser.mjs";
import { capture } from "./capture.mjs";
import { writeComparison } from "./compare.mjs";
import { verifyComparison } from "./verify.mjs";
import { startFixtureServer } from "./server.mjs";
import { RUNS } from "./stages.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const exportDir = join(root, "web", "out");

// `--flag`, `--flag=value` and `--flag value` all work; a flag with no value is `true`.
function argument(name) {
  const index = process.argv.findIndex((value) => value === `--${name}` || value.startsWith(`--${name}=`));
  if (index === -1) return undefined;
  const [head, inline] = process.argv[index].split("=");
  if (inline !== undefined) return inline;
  const next = process.argv[index + 1];
  return next !== undefined && !next.startsWith("--") ? next : true;
}

async function buildExport() {
  process.stdout.write("building the Next export (web/out)…\n");
  const child = spawn("npm", ["--prefix", "web", "run", "build"], { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
  const [code] = await once(child, "close");
  if (code !== 0) throw new Error(`web build failed with exit code ${code}`);
}

// What the page states about its own left pane: which build was captured, when, and with which browser, so a reader can
// never mistake the baseline for a stored screenshot of some older checkout. `--commit <sha>` overrides the checkout's
// HEAD for a CI run, whose HEAD is the pull request's merge ref rather than the commit a reviewer can look at.
function provenance(capturedAt) {
  const rev = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  const version = spawnSync(CHROMIUM, ["--version"], { encoding: "utf8" });
  const override = argument("commit");
  const commit = typeof override === "string" && override !== "" ? override : rev.status === 0 ? rev.stdout.trim() : "unknown";
  return {
    commit: commit === "unknown" ? commit : commit.slice(0, 12),
    capturedAt,
    browser: version.status === 0 ? version.stdout.trim().replace(/^Google Chrome for Testing /, "Chrome for Testing ") : CHROMIUM,
  };
}

// The stylesheet the export ships, so the captured markup is rendered by the same CSS the page used.
async function findStylesheet() {
  const chunks = join(exportDir, "_next", "static", "chunks");
  const names = (await readdir(chunks)).filter((name) => name.endsWith(".css"));
  if (names.length === 0) throw new Error("the export carries no stylesheet");
  return join(chunks, names[0]);
}

async function main() {
  if (!browserAvailable()) {
    throw new Error(`no headless browser: ${CHROMIUM} did not answer --version (set CHROMIUM_BIN)`);
  }
  if (!existsSync(join(exportDir, "index.html")) || argument("build")) await buildExport();

  const outArg = argument("out");
  const outDir = typeof outArg === "string" ? resolve(outArg) : await mkdtemp(join(tmpdir(), "chat-turn-stages-"));
  await mkdir(outDir, { recursive: true });

  const only = argument("only");
  const runNames = only ? String(only).split(",") : Object.keys(RUNS);
  for (const name of runNames) {
    if (!Object.hasOwn(RUNS, name)) throw new Error(`unknown run ${name}; known: ${Object.keys(RUNS).join(", ")}`);
  }

  const server = await startFixtureServer({ exportDir, run: runNames[0] });
  process.stdout.write(`fixture relay on ${server.origin} (browser: ${CHROMIUM})\n`);
  let result;
  try {
    result = await capture({
      origin: server.origin,
      page: server.page,
      outDir,
      runNames,
      onStage: (stage) =>
        process.stdout.write(
          `  ${stage.run}/${stage.id}: activity=${JSON.stringify(stage.observed.activityParagraphs)} ` +
            `cards=${stage.observed.toolCards}${stage.observed.toolStatuses.length ? ` [${stage.observed.toolStatuses.join(", ")}]` : ""}\n`
        ),
    });
  } finally {
    await server.close();
  }

  const stylesheet = await findStylesheet();
  const css = join(outDir, "app.css");
  await copyFile(stylesheet, css);
  const pages = await writeComparison({
    capture: result,
    outDir,
    cssFile: "app.css",
    runNames,
    provenance: provenance(result.capturedAt ?? new Date().toISOString()),
  });
  const frames = JSON.parse(await readFile(join(outDir, "frames.json"), "utf8"));
  const verification = await verifyComparison({ outDir, frames });

  const verified = verification.checks.map((entry) => `  ok  ${entry.name}${entry.detail ? ` (${entry.detail})` : ""}`).join("\n");
  await writeFile(join(outDir, "summary.txt"), `${pages.summary}\n\nverification (1280px and 390px, real browser):\n${verified}\n`);

  process.stdout.write(`\n${pages.summary}\n\nverification (1280px and 390px, real browser):\n${verified}\n\nartifacts: ${outDir}\n`);
  process.stdout.write(`comparison page: ${join(outDir, "compare.html")}\n`);
}

await main().catch((error) => {
  process.stderr.write(`\nchat-turn-stages: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});

