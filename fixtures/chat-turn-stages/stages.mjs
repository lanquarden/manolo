// The one event script both sides of the comparison replay.
//
// Every frame here is the payload the relay's own projection would hand the browser for one poll of a pending turn
// (`relayLive` and the turn-reply route in `src/relay.mjs`): `{status, activity, live, text, tools}` with the fields the
// relay omits when they are empty. The Chat view is driven by these frames through its own POST + poll loop, and the
// prototype folds the same frames into its own view model, so a stage on the left and a stage on the right are the same
// event and not two stories about it.
//
// A run is:
//   history  - what `GET /api/turns` answers at load;
//   initial  - the state on screen right after load (captured once, before any interaction);
//   prepare  - "draft" types the prompt into the real composer before that capture;
//   frames   - one frame per interaction: the POST that submits a turn, then each poll / status check, in order.
//
// The content is synthetic: no live transcript, no third-party text, no images. Tool names, arguments and output use the
// vocabulary the worker really uses (`shell`, `read`, `write`) with neutral, made-up content.

export const PROMPT = "Summarise the build notes and save them as three bullets.";

const shellArgs = JSON.stringify({ command: "npm test -- --test-name-pattern=chat" });
const readArgs = JSON.stringify({ path: "docs/local-development.md" });
const writeArgs = JSON.stringify({ path: "notes/today.md" });

const SHELL_OUTPUT = [
  "> manolo@0.1.0 test",
  "> node --test",
  "",
  "# Subtest: chat history",
  "ok 1 - chat history",
].join("\n") + "\n";
const READ_OUTPUT = ["Line 1: # Local demo and tests", "Line 2: ", "Line 3: ## Run the offline demo"].join("\n") + "\n";
const WRITE_OUTPUT = "Wrote 3 lines to notes/today.md\n";
const THINKING = "The notes are in the working tree, so read the file first and then run the chat tests.";
const THINKING_AFTER_ROUND = "The tests passed and the notes are read. I can write the three bullets now.";
const STREAMED = "The chat suite passes - 2 tests, no failures. The local demo still needs mise install before it will start, and";
const FINAL_TEXT = [
  "The build notes in three bullets:",
  "",
  "- The chat suite is green (2 tests, no failures).",
  "- The offline demo needs mise install before its first run.",
  "- No model-provider or Telegram request is made offline.",
  "",
  "Saved to notes/today.md.",
].join("\n");

// A running tool's elapsed clock in the baseline counts from `startedAt`, so a frame that should read "2s" has to hand
// the page a real timestamp a couple of seconds old. `now` is the clock at the moment the frame is served.
const startedAgo = (now, ms) => Math.max(0, now() - ms);

const tool = (name, status, args, extra = {}) => ({ name, status, args, ...extra });

// -----------------------------------------------------------------------------------------------------------------
// Run "success": one turn from submit to a finished answer, with the two tool rounds the owner described - a round of
// calls, the gap where the model works again, then a second round.
// -----------------------------------------------------------------------------------------------------------------
export function successRun({ now }) {
  return {
    id: "success",
    label: "A tool-using turn that finishes",
    prepare: "draft",
    action: "submit",
    history: [],
    initial: {
      id: "draft",
      label: "Prompt typed, not sent",
      note: "The composer holds the owner's text and Send is enabled: the last frame before a turn exists.",
      expect: { draft: PROMPT, send: "enabled", transcripts: 0 },
    },
    frames: [
      {
        id: "queued",
        label: "Sent: queued for the worker",
        note: "The POST that submits a turn is answered with the first pending frame - activity `queued`, no live output yet.",
        expect: { activity: ["Queued."], toolCards: 0, transcripts: 1, composerStatus: "Waiting for Manolo…" },
        reply: { status: "pending", activity: "queued" },
      },
      {
        id: "running-thinking",
        label: "Running before the first tool",
        note: "The worker is running and reasoning: activity `running`, `live.thinking` set, still no tool calls.",
        expect: { activity: ["Running."], toolCards: 0, contains: ["Thinking"] },
        reply: { status: "pending", activity: "running", live: { thinking: THINKING, turns: 0, attempt: 0 } },
      },
      {
        id: "tool-running",
        label: "One live tool call",
        note: "`live.tools` now holds one running call. From this frame on the relay projects no activity sentence at all.",
        expect: { activity: [], toolCards: 1, toolStatuses: ["running"], sourceContains: ["shell"] },
        reply: {
          status: "pending",
          activity: "running",
          live: {
            thinking: THINKING,
            turns: 0,
            attempt: 0,
            tools: [tool("shell", "running", shellArgs, { startedAt: startedAgo(now, 2_400), output: SHELL_OUTPUT })],
          },
        },
      },
      {
        id: "two-tools-running",
        label: "Two live tool calls",
        note: "A second call starts while the first is still running; the round summary counts both.",
        expect: { activity: [], toolCards: 2, toolStatuses: ["running", "running"], contains: ["+1 running"] },
        reply: {
          status: "pending",
          activity: "running",
          live: {
            turns: 0,
            attempt: 0,
            tools: [
              tool("shell", "running", shellArgs, { startedAt: startedAgo(now, 4_100), output: SHELL_OUTPUT }),
              tool("read", "running", readArgs, { startedAt: startedAgo(now, 700), output: READ_OUTPUT }),
            ],
          },
        },
      },
      {
        id: "tool-completed",
        label: "Tool calls completed",
        note: "The same round, settled: both calls carry `ok`, a duration and their output.",
        expect: { activity: [], toolCards: 2, toolStatuses: ["ok", "ok"], sourceContains: ["read", "shell"] },
        reply: {
          status: "pending",
          activity: "running",
          live: {
            turns: 0,
            attempt: 0,
            tools: [
              tool("shell", "ok", shellArgs, { durationMs: 5_200, output: SHELL_OUTPUT }),
              tool("read", "ok", readArgs, { durationMs: 90, output: READ_OUTPUT }),
            ],
          },
        },
      },
      {
        id: "between-rounds",
        label: "Back to the model between rounds",
        note: "A new model turn starts, so `live.tools` is gone again. This is the frame where the generic activity sentence returns in the baseline.",
        expect: { activity: ["Running."], toolCards: 0, absent: ["shell", "read"], contains: ["Thinking"] },
        reply: {
          status: "pending",
          activity: "running",
          live: { thinking: THINKING_AFTER_ROUND, turns: 1, attempt: 0 },
        },
      },
      {
        id: "retry",
        label: "Model request retried",
        note: "The provider rate-limited the model call: `live.retry` is set and the attempt counter moves.",
        expect: { activity: ["Running."], toolCards: 0, contains: ["Retrying the model request…"] },
        reply: {
          status: "pending",
          activity: "running",
          live: {
            thinking: THINKING_AFTER_ROUND,
            turns: 1,
            attempt: 1,
            retry: "429 Too Many Requests: retrying in 2s",
          },
        },
      },
      {
        id: "text-streaming",
        label: "Answer text streaming",
        note: "Streamed text arrives with no call in the current round: the baseline puts the activity sentence above the prose.",
        expect: { activity: ["Running."], toolCards: 0, contains: ["The chat suite passes"] },
        reply: {
          status: "pending",
          activity: "running",
          live: { turns: 1, attempt: 1, text: STREAMED },
        },
      },
      {
        id: "streaming-with-tool",
        label: "Streaming text, second tool round",
        note: "The saving call starts while the answer text is already streaming: prose and a tool card are on screen together.",
        expect: { activity: [], toolCards: 1, toolStatuses: ["running"], contains: ["The chat suite passes"], sourceContains: ["write"] },
        reply: {
          status: "pending",
          activity: "running",
          live: {
            turns: 1,
            attempt: 1,
            text: STREAMED,
            tools: [tool("write", "running", writeArgs, { startedAt: startedAgo(now, 600), output: "Writing 3 lines…\n" })],
          },
        },
      },
      {
        id: "done",
        label: "Turn done",
        note: "The settled answer: the reply text, the settled tool transcript and the turn's own usage details. Nothing is live any more.",
        expect: {
          activity: [],
          toolCards: 3,
          toolStatuses: ["ok", "ok", "ok"],
          contains: ["The build notes in three bullets", "Usage"],
          composerStatus: "Ready.",
        },
        reply: {
          status: "done",
          text: FINAL_TEXT,
          tools: [
            tool("shell", "ok", shellArgs, { durationMs: 5_200, output: SHELL_OUTPUT }),
            tool("read", "ok", readArgs, { durationMs: 90, output: READ_OUTPUT }),
            tool("write", "ok", writeArgs, { durationMs: 20, output: WRITE_OUTPUT }),
          ],
        },
      },
    ],
  };
}

// -----------------------------------------------------------------------------------------------------------------
// Run "failed": a tool call errors and the turn ends as a failed turn.
// -----------------------------------------------------------------------------------------------------------------
export function failedRun({ now }) {
  return {
    id: "failed",
    label: "A turn whose tool call fails",
    prepare: "draft",
    action: "submit",
    history: [],
    frames: [
      {
        id: "tool-error-live",
        label: "A live call reports an error",
        note: "The call is in the live round with its diagnostics attached; the baseline shows no activity sentence while tools are present.",
        expect: { activity: [], toolCards: 1, toolStatuses: ["error"], contains: ["failed"], sourceContains: ["exit status 1"] },
        reply: {
          status: "pending",
          activity: "running",
          live: {
            turns: 0,
            attempt: 0,
            tools: [
              tool("shell", "error", shellArgs, {
                durationMs: 3_000,
                output: "not ok 2 - chat turn stages\n  Error: fixture failure\n",
                diagnostics: [{ severity: "error", message: "exit status 1" }],
              }),
            ],
          },
        },
      },
      {
        id: "failed",
        label: "Turn failed",
        note: "The terminal failure: `status: failed` and the relay's own sentence. No tool transcript is projected for a failed turn.",
        expect: { activity: [], contains: ["Turn failed."], composerStatus: "Ready." },
        reply: { status: "failed", text: "This turn could not be completed." },
      },
    ],
  };
}

// -----------------------------------------------------------------------------------------------------------------
// Run "at-rest": a pending turn read from history after a reload. Nothing polls, so the screen is not busy and the
// owner's own control ("Check status") is on screen - the one live state a submit-driven capture cannot reach.
// -----------------------------------------------------------------------------------------------------------------
export function pendingAtRestRun({ now }) {
  const pendingRow = {
    id: "fixture-turn-at-rest",
    text: PROMPT,
    createdAt: new Date(now()).toISOString(),
    status: "pending",
    activity: "running",
    live: {
      turns: 0,
      attempt: 0,
      tools: [tool("shell", "running", shellArgs, { startedAt: startedAgo(now, 8_000), output: SHELL_OUTPUT })],
    },
  };
  return {
    id: "at-rest",
    label: "Pending turn read from history (not polling)",
    action: "check",
    history: [pendingRow],
    initial: {
      id: "pending-at-rest",
      event: pendingRow,
      label: "Pending, reloaded, not busy",
      note: "History returns the pending row with its live round. The page is not polling, so it is not busy and offers the read-only status check. The composer says “Ready.” while Send stays disabled: the quiet history read keeps whatever the session load wrote, so the status line is not a state cue either.",
      expect: { activity: [], toolCards: 1, contains: ["Check status"], composerStatus: "Ready." },
    },
    frames: [
      {
        id: "checked-done",
        label: "Status check answered: done",
        note: "One read of the turn answers with the settled turn; the transcript replaces the live round with the settled one.",
        expect: { activity: [], toolCards: 1, toolStatuses: ["ok"], contains: ["Fixture answer"], composerStatus: "Ready." },
        reply: {
          status: "done",
          text: "Fixture answer: the chat suite is green.",
          tools: [tool("shell", "ok", shellArgs, { durationMs: 5_200, output: "ok 2 - chat turn stages\n" })],
        },
      },
    ],
  };
}

// -----------------------------------------------------------------------------------------------------------------
// Run "skipped": a settled tool whose status is `skipped`. The view's status vocabulary knows it (`lib/status.ts`), but
// the relay's projections never produce it: `TOOL_STATUS` is `ok`/`error`/`pending` and `LIVE_TOOL_STATUSES` has no
// `skipped` either. The frame is therefore illustrative - a captured render of a payload today's relay cannot emit.
// -----------------------------------------------------------------------------------------------------------------
export function skippedToolRun() {
  const row = {
    id: "fixture-turn-skipped",
    text: PROMPT,
    createdAt: "2026-01-01T00:00:00.000Z",
    status: "done",
    reply: "I skipped the test run because a suite was already running.",
    tools: [
      tool("read", "ok", readArgs, { durationMs: 90, output: READ_OUTPUT }),
      tool("shell", "skipped", shellArgs, { output: "Skipped: a suite is already running.\n" }),
    ],
  };
  return {
    id: "skipped",
    label: "Illustrative: a settled round with a skipped call",
    action: "none",
    illustrative: true,
    history: [row],
    initial: {
      id: "skipped-tool",
      event: row,
      label: "Settled round with a skipped call",
      note: "Illustrative payload: captured from the real tool card, but `skipped` is not a status the relay projects today, so no real turn can reach this frame.",
      expect: { activity: [], toolCards: 2, toolStatuses: ["ok", "skipped"], contains: ["skipped"] },
    },
    frames: [],
  };
}

export const RUNS = { success: successRun, failed: failedRun, "at-rest": pendingAtRestRun, skipped: skippedToolRun };

// Stages the current UI cannot show at all, stated rather than faked. The assignment asks for each of these by name.
export const UNAVAILABLE = [
  {
    stage: "A live call whose status is `skipped`",
    why: "`LIVE_TOOL_STATUSES` is pending/running/sleeping/waiting/done/ok/error. A live call can wait or sleep, but `skipped` appears nowhere in the relay's projections; only the settled card for a `skipped` status is rendered, from an illustrative payload.",
  },
  {
    stage: "A live call whose status is `waiting` or `sleeping`",
    why: "Both are real live statuses and both render (`paused` / `waiting`), but neither occurs in this script's turn, so neither is captured. Not exercised rather than unavailable.",
  },
  {
    stage: "Composer send after the 10-minute poll window expires",
    why: "The submit loop polls for ten minutes before it stops being busy; waiting that out is not practical in a capture. The same on-screen state - pending, not busy, `Check status` offered - is captured through the at-rest run instead of faked with a timer.",
  },
  {
    stage: "A generic `Running.` sentence together with tool cards on screen",
    why: "Not a stage. The baseline mounts the sentence only while `pending` and `live.tools` is empty, which is the defect this prototype addresses; it is captured as the pair running-before-tools / back-to-the-model-between-rounds.",
  },
  {
    stage: "Retrying a settled turn",
    why: "The screen has no retry of a finished turn: `Check status` is a read, not a resubmit. The retry captured here is the model-request retry inside one live turn (`live.retry`).",
  },
];
