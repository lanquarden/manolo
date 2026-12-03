// The prototype half of the comparison: what the same events would look like if the turn kept one stable activity
// region instead of a status sentence that mounts only while no tool call is on screen.
//
// It is fixture code and deliberately not a React component: the output is static markup (details/summary, no script),
// so the same frames can be pasted into an inert preview later. The one thing it does share with the product is the
// status vocabulary - `statusCue` and `roundCue` are imported from `web/lib/status.ts`, the module the Task rows and the
// real tool cards use, so a cue here cannot mean something different from a cue there. The marks are the same lucide
// icons `web/components/status-cue.tsx` renders (path data copied from lucide-react 1.85.0, the version `web/` pins).

import { roundCue, statusCue } from "../../web/lib/status.ts";

// ---------------------------------------------------------------------------------------------------------------------
// Marks: `web/components/status-cue.tsx` MARKS, as static SVG.
// ---------------------------------------------------------------------------------------------------------------------
const ICONS = {
  check: [["path", { d: "M20 6 9 17l-5-5" }]],
  x: [["path", { d: "M18 6 6 18" }], ["path", { d: "m6 6 12 12" }]],
  circle: [["circle", { cx: "12", cy: "12", r: "10" }]],
  dashed: [
    ["path", { d: "M10.1 2.182a10 10 0 0 1 3.8 0" }],
    ["path", { d: "M13.9 21.818a10 10 0 0 1-3.8 0" }],
    ["path", { d: "M17.609 3.721a10 10 0 0 1 2.69 2.7" }],
    ["path", { d: "M2.182 13.9a10 10 0 0 1 0-3.8" }],
    ["path", { d: "M20.279 17.609a10 10 0 0 1-2.7 2.69" }],
    ["path", { d: "M21.818 10.1a10 10 0 0 1 0 3.8" }],
    ["path", { d: "M3.721 6.391a10 10 0 0 1 2.7-2.69" }],
    ["path", { d: "M6.391 20.279a10 10 0 0 1-2.69-2.7" }],
  ],
  clock: [["circle", { cx: "12", cy: "12", r: "10" }], ["path", { d: "M12 6v6l4 2" }]],
  chevron: [["path", { d: "m9 18 6-6-6-6" }]],
};

const TONE_ICON = {
  success: ["check", "text-status-success"],
  failure: ["x", "text-status-failure"],
  cancelled: ["x", "text-muted-foreground"],
  running: ["circle", "text-status-running motion-safe:animate-pulse"],
  queued: ["dashed", "text-muted-foreground"],
  waiting: ["clock", "text-muted-foreground"],
  unknown: ["circle", "text-muted-foreground"],
};

const svg = (name, className) =>
  `<svg aria-hidden="true" class="${className}" fill="none" height="24" stroke="currentColor" stroke-linecap="round" ` +
  `stroke-linejoin="round" stroke-width="2" viewBox="0 0 24 24" width="24">` +
  ICONS[name]
    .map(([tag, attrs]) =>
      `<${tag} ${Object.entries(attrs).map(([key, value]) => `${key}="${value}"`).join(" ")} />`
    )
    .join("") +
  `</svg>`;

export function mark(tone, label) {
  const [icon, className] = TONE_ICON[tone] ?? TONE_ICON.unknown;
  return `<span aria-label="${escape(label)}" class="inline-flex shrink-0 items-center" data-status="${tone}" role="img">${svg(icon, `size-3.5 ${className}`)}</span>`;
}

const chevron = (group = "") =>
  `<span class="inline-flex shrink-0 text-muted-foreground ${group}">${svg("chevron", "size-3")}</span>`;

export function escape(text) {
  return String(text ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

// ---------------------------------------------------------------------------------------------------------------------
// Vocabulary: what one event says in this design.
// ---------------------------------------------------------------------------------------------------------------------
const SETTLED = new Set(["ok", "error", "done", "failed", "skipped", "aborted", "cancelled", "canceled"]);
const QUEUED = new Set(["pending", "queued", "scheduled"]);
const WAITING = new Set(["sleeping", "waiting"]);

const isLiveRound = (tools) => tools.some((tool) => !SETTLED.has(tool.status));

const seconds = (ms) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;

function toolCue(tool) {
  return statusCue(tool.status);
}

// The one line a settled card can state about its result without inventing anything: what the tool reported.
function knownResult(tool, now) {
  const cue = toolCue(tool);
  if (isLiveRound([tool])) {
    if (WAITING.has(tool.status)) return `${cue.label} · nothing to show yet`;
    if (QUEUED.has(tool.status)) return "Queued";
    const elapsed = Number.isFinite(tool.startedAt) ? seconds(Math.max(0, now - tool.startedAt)) : undefined;
    return elapsed ? `Running · ${elapsed}` : "Running";
  }
  const duration = Number.isFinite(tool.durationMs) ? ` · ${seconds(tool.durationMs)}` : "";
  const diagnostic = tool.diagnostics?.find((note) => note.severity === "error")?.message;
  const firstLine = (tool.output ?? "").replace(/[\r\n]+$/, "").split(/\r\n|\r|\n/).find((line) => line.trim());
  if (tool.status === "error" || tool.status === "failed") {
    return `Failed${duration}${diagnostic ? ` · ${diagnostic}` : ""}`;
  }
  if (tool.status === "skipped" || tool.status === "cancelled" || tool.status === "aborted") {
    return `${cue.label}${duration}`;
  }
  return `Succeeded${duration}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Fold: the same events the browser received, read into one view model per stage.
//
// The rule that matters is the owning-state one: a round of calls stays in the list when the next round starts, so the
// region never loses what it was showing. `live.tools` going away is a change of phase, not a reason to drop a card.
// ---------------------------------------------------------------------------------------------------------------------
export function foldStages(stages) {
  const rounds = [];
  let current;
  let prose = "";
  let proseKind = "none";
  const models = [];

  for (const stage of stages) {
    const event = stage.event;
    const now = stage.capturedAt ?? Date.now();
    let phase;
    let attempt;
    let turns;
    let retry = null;
    let terminal = null;
    let thinking;

    if (!event) {
      // The composer's draft before anything was sent: nothing has happened yet, so there is no activity region.
      models.push({ stage, phase: "idle", rounds: [], prose: "", proseKind: "none", terminal: null, thinking: undefined, now });
      continue;
    }

    if (event.status === "pending") {
      const tools = Array.isArray(event.live?.tools) ? event.live.tools : [];
      attempt = event.live?.attempt;
      turns = event.live?.turns;
      thinking = event.live?.thinking;
      retry = event.live?.retry ?? null;
      if (tools.length > 0) {
        // A new round starts when the calls are different objects than the current round's; the relay only ever
        // projects the current round, so a round that is no longer projected is one that has finished.
        current = { tools };
      } else if (current) {
        rounds.push(current);
        current = undefined;
      }
      if (typeof event.live?.text === "string" && event.live.text) {
        prose = event.live.text;
        proseKind = "streaming";
      }
      if (retry) phase = "retrying";
      else if (isLiveRound(tools) && tools.length > 0) phase = "tools";
      else if (tools.length > 0) phase = "tools-done";
      else if (proseKind === "streaming" && prose) phase = "writing";
      else if ((turns ?? 0) > 0) phase = "waiting-model";
      else if (thinking) phase = "thinking";
      else if (event.activity === "queued") phase = "queued";
      else phase = "thinking";
    } else if (event.status === "done") {
      // The settled transcript supersedes the live round: it is the same calls, filed by the relay.
      rounds.length = 0;
      current = undefined;
      if (Array.isArray(event.tools) && event.tools.length > 0) rounds.push({ tools: event.tools, settled: true });
      prose = event.text ?? "";
      proseKind = "final";
      phase = "done";
      terminal = "done";
    } else {
      prose = event.text ?? "";
      proseKind = "failed";
      phase = "failed";
      terminal = "failed";
      if (current) {
        rounds.push(current);
        current = undefined;
      }
    }

    models.push({
      stage,
      phase,
      terminal,
      rounds: rounds.map((round) => ({ ...round })),
      current: current ? { ...current } : undefined,
      prose,
      proseKind,
      thinking,
      retry,
      attempt,
      turns,
      now,
    });
  }
  return models;
}

// ---------------------------------------------------------------------------------------------------------------------
// Head: the stable status line. Every live phase has one, in the same element, with the same vocabulary.
// ---------------------------------------------------------------------------------------------------------------------
function head(model) {
  const { phase, rounds, current, attempt, retry, thinking } = model;
  const statuses = current?.tools.map((tool) => tool.status) ?? rounds.at(-1)?.tools.map((tool) => tool.status) ?? [];
  const cue = roundCue(statuses);
  const running = current?.tools.filter((tool) => !SETTLED.has(tool.status)) ?? [];
  const detail = [];

  if (phase === "queued") {
    detail.push("waiting for the worker");
  } else if (phase === "thinking") {
    detail.push("before the first tool call");
  } else if (phase === "tools") {
    detail.push(`${running[0]?.name ?? "tool"} running`);
    if (running.length > 1) detail.push(`+${running.length - 1} more`);
    if (rounds.length > 0) detail.push(`${rounds.length} round${rounds.length === 1 ? "" : "s"} before this`);
  } else if (phase === "tools-done") {
    // The round below already states how many calls and how they ended; the head only carries the phase.
  } else if (phase === "waiting-model") {
    detail.push(`round ${rounds.length} finished`);
  } else if (phase === "retrying") {
    detail.push(`attempt ${(attempt ?? 1) + 1}`);
  } else if (phase === "writing") {
    detail.push(rounds.length ? `round ${rounds.length} kept` : "text is arriving");
  } else if (phase === "done") {
    const calls = rounds.flatMap((round) => round.tools).length;
    const ms = rounds.flatMap((round) => round.tools).reduce((sum, tool) => sum + (tool.durationMs ?? 0), 0);
    detail.push(`${calls} tool call${calls === 1 ? "" : "s"}${ms ? ` · ${seconds(ms)}` : ""}`);
  } else if (phase === "failed") {
    const calls = rounds.flatMap((round) => round.tools).length;
    detail.push(calls ? `after ${calls} tool call${calls === 1 ? "" : "s"}` : "the model request did not finish");
  }

  const NAMES = {
    queued: "Queued",
    thinking: "Thinking",
    tools: "Using tools",
    "tools-done": "Tool round finished",
    "waiting-model": "Waiting for the model",
    retrying: "Retrying the model request",
    writing: "Writing the answer",
    done: "Done",
    failed: "Failed",
  };
  const tone = phase === "done" ? "success" : phase === "failed" ? "failure"
    : phase === "retrying" ? "waiting" : phase === "queued" ? "queued"
      : phase === "tools-done" ? cue.tone : "running";
  const label = NAMES[phase] ?? cue.label;

  const thinkingBlock = thinking
    ? `<details class="mt-1 text-xs"><summary class="cursor-pointer text-muted-foreground">Thinking</summary>` +
      `<p class="mt-1 text-muted-foreground whitespace-pre-wrap break-words">${escape(thinking)}</p></details>`
    : "";
  const retryBlock = retry
    ? `<p class="mt-1 flex items-start gap-1.5 text-xs text-muted-foreground">${mark("waiting", "Retry")}` +
      `<span class="min-w-0 break-words">${escape(retry)}</span></p>`
    : "";

  return (
    `<div class="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 px-2 py-1.5">${chevron("group-open/activity:rotate-90")}` +
    `${mark(tone, `Turn activity: ${label}`)}<span class="font-medium">${label}</span>` +
    (detail.filter(Boolean).length > 0
      ? `<span class="min-w-0 truncate text-muted-foreground">· ${escape(detail.filter(Boolean).join(" · "))}</span>`
      : "") +
    `</div>${retryBlock}${thinkingBlock}`
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Tool rows and rounds: expandable, and their result stated in the summary line until opened.
// ---------------------------------------------------------------------------------------------------------------------
function toolCard(tool, { open, now }) {
  const cue = toolCue(tool);
  const live = isLiveRound([tool]);
  const preview = (tool.args ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  const output = tool.output?.replace(/[\r\n]+$/, "") ?? "";
  const lines = output ? output.split(/\r\n|\r|\n/).length : 0;
  const result = knownResult(tool, now);
  return (
    `<details class="group/tool min-w-0 rounded border text-xs" data-status="${escape(tool.status)}"${open ? " open" : ""}>` +
    `<summary class="flex min-w-0 cursor-pointer list-none items-center gap-1.5 rounded px-2 py-1 focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">` +
    `<span class="text-muted-foreground transition-transform group-open/tool:rotate-90">${svg("chevron", "size-3")}</span>` +
    `${mark(cue.tone, `Tool: ${cue.label}`)}<span class="truncate font-mono font-medium">${escape(tool.name)}</span>` +
    `<span class="shrink-0 ${live ? "text-muted-foreground" : cue.tone === "failure" ? "text-destructive" : "text-muted-foreground"}">${escape(result)}</span>` +
    (preview ? `<span class="min-w-0 flex-1 truncate text-muted-foreground">${escape(preview)}</span>` : "") +
    `</summary>` +
    `<div class="flex min-w-0 flex-col gap-1.5 px-2 pb-2">` +
    `<p class="text-muted-foreground">Known result: ${escape(result)}${lines ? ` · ${lines} line${lines === 1 ? "" : "s"} of output` : ""}</p>` +
    (tool.args ? `<pre aria-label="Tool arguments" class="max-h-24 overflow-auto rounded bg-muted p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">${escape(tool.args)}</pre>` : "") +
    (tool.diff ? `<pre aria-label="Tool diff" class="max-h-24 overflow-auto rounded bg-muted p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">${escape(tool.diff)}</pre>` : "") +
    (tool.output ? `<pre aria-label="Tool output" class="max-h-24 overflow-auto rounded bg-muted p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">${escape(output)}</pre>` : "") +
    (tool.diagnostics?.length
      ? `<ul class="flex flex-col gap-0.5">${tool.diagnostics
          .map((note) => `<li class="${note.severity === "error" ? "text-destructive" : "text-muted-foreground"}">${escape(note.message)}</li>`)
          .join("")}</ul>`
      : "") +
    `</div></details>`
  );
}

function roundBlock(round, position, { open, now, expandFirst }) {
  const statuses = round.tools.map((tool) => tool.status);
  const cue = roundCue(statuses);
  const calls = `${round.tools.length} call${round.tools.length === 1 ? "" : "s"}`;
  return (
    `<details class="group/round min-w-0 rounded border" data-round="${position + 1}" data-cue="${cue.tone}"${open ? " open" : ""}>` +
    `<summary class="flex min-w-0 cursor-pointer list-none items-center gap-1.5 rounded px-2 py-1 focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">` +
    `<span class="text-muted-foreground transition-transform group-open/round:rotate-90">${svg("chevron", "size-3")}</span>` +
    `${mark(cue.tone, `Tool round ${position + 1}: ${cue.label}`)}` +
    `<span class="font-medium">Round ${position + 1}</span>` +
    `<span class="text-muted-foreground">${calls} · ${escape(cue.label.toLowerCase())}</span>` +
    `</summary>` +
    `<div class="flex min-w-0 flex-col gap-1.5 px-2 pb-2">` +
    round.tools.map((tool, index) => toolCard(tool, { open: open && expandFirst === true && index === 0, now })).join("") +
    `</div></details>`
  );
}

// The activity region: present in every live phase, and in the same place when the turn ends.
export function activityRegion(model) {
  if (model.phase === "idle") return "";
  const { rounds, current } = model;
  const blocks = rounds
    .map((round, index) =>
      roundBlock(round, index, {
        // The last finished round stays open under a live head, because it is the context for what is running now.
        open: index === rounds.length - 1 && !current,
        // Tool cards stay collapsed: the row itself states the known result, and the frame stays short enough to show the
        // prose underneath. The body is one click away in the mockup, as it is in the real card.
        expandFirst: false,
        now: model.now,
      })
    )
    .join("");
  const currentBlock = current
    ? roundBlock(current, rounds.length, { open: true, now: model.now })
    : "";
  const body = blocks + currentBlock;
  return (
    `<section aria-label="Turn activity" class="proto-activity min-w-0 rounded-lg border bg-card/40 text-xs" data-activity data-phase="${model.phase}" data-terminal="${model.terminal ?? "none"}">` +
    // The region stays open while it has something to show: a finished round under a live head is the context for what is
    // happening now, and hiding it again is the disappearing-cards problem in another form.
    (body ? `<details class="group/activity" open>` +
      `<summary class="cursor-pointer list-none [&::-webkit-details-marker]:hidden">${head(model)}</summary>` +
      `<div class="flex min-w-0 flex-col gap-1.5 border-t px-2 py-2">${body}</div></details>`
      : head(model)) +
    `</section>`
  );
}

export function proseRegion(model) {
  if (model.proseKind === "none" || !model.prose) return "";
  const tone = model.proseKind === "failed" ? "text-destructive" : "";
  return (
    `<div class="proto-prose min-w-0 text-sm ${tone}" data-prose="${model.proseKind}">` +
    `<p class="whitespace-pre-wrap break-words">${escape(model.prose)}</p></div>`
  );
}

// One prototype frame: the real prompt bubble (captured from the page) and the redesigned answer body.
export function renderFrame(model, { promptHtml }) {
  const usage = model.terminal === "done"
    ? `<details class="proto-usage text-xs"><summary class="ms-auto w-fit cursor-pointer text-[0.75rem] text-muted-foreground">Usage</summary>` +
      `<p class="mt-1 text-muted-foreground">Static mock: the real screen loads the turn's token ledger on open.</p></details>`
    : "";
  return (
    promptHtml +
    `<div class="group flex w-full max-w-[95%] flex-col gap-2 is-assistant">` +
    `<div class="is-user:dark flex w-full min-w-0 flex-col gap-2 overflow-hidden text-sm group-[.is-assistant]:text-foreground">` +
    `<p class="text-sm font-semibold">Manolo</p>` +
    activityRegion(model) +
    proseRegion(model) +
    usage +
    `</div></div>`
  );
}

export { isLiveRound, knownResult };
