# Chat turn stages — before/after fixture

An offline, runnable review fixture for one question about the Chat screen: **where should a running turn's status live?**

The owner sees a normal-text status ("Running.") appear, vanish the moment a tool card shows up, and come back after the
tool finishes. This fixture captures that sequence from the real Chat code, replays the same events through a prototype
that keeps one stable activity region, and puts the two side by side with step-through controls.

Nothing here is production code. No renderer, route, component or style under `web/` is changed, nothing signs in, and
nothing is deployed: the fixture serves a local build of `web/out` behind a loopback relay and drives it in a headless
browser.

## Run it

From the repository root:

```sh
npm ci
npm --prefix web ci
node fixtures/chat-turn-stages/run.mjs
```

That builds `web/out` if it is missing (or pass `--build` to rebuild), starts a fixture relay on `127.0.0.1`, walks every
stage in Chromium, verifies the comparison page at 1280 px and 390 px, and prints the directory it wrote to. Open the
`compare.html` in that directory — for example:

```sh
node fixtures/chat-turn-stages/run.mjs --out /tmp/chat-turn-stages
xdg-open /tmp/chat-turn-stages/compare.html      # or just open the path it prints
```

Options:

| flag | meaning |
| --- | --- |
| `--out <dir>` | write the artifacts into `<dir>` (default: a fresh directory under the OS temp dir; the run never writes into the checkout) |
| `--only=<run>[,<run>]` | capture only the named runs — `success`, `failed`, `at-rest`, `skipped` |
| `--build` | rebuild `web/out` first |
| `--no-build` | never build; fail if `web/out` is missing |

A full run takes about 30 seconds plus the Next build (about 15 s). The browser binary is `CHROMIUM_BIN`, the same name
`mise.toml` sets for the test suite (`chrome-headless-shell`); without `mise`, point `CHROMIUM_BIN` at a
`chrome-headless-shell` binary. The script stops with a message if no browser answers.

The script prints a bounded summary — one line per captured stage and the verification checks — and leaves the detail in
the artifact directory. It is not part of `npm test` and adds no test to the gate.

## What the two panes are

**Left — baseline, captured.** The real page: the repository's own `web/out` export, unmodified, loaded in Chromium. A
loopback fixture relay answers `/api/session`, `/api/chat/settings`, `/api/tasks/events`, `GET/POST /api/turns` and
`GET /api/turns/:id` with the scripted frames in [`stages.mjs`](stages.mjs). The driver types the prompt into the real
composer and submits the real form; the screen's own POST + 800 ms poll loop then pulls one frame per stage. Every stage
is recorded only after the live DOM matches that frame's own expectation, and the capture asserts the order in which the
relay served the frames. The composer and model bar in the left pane are the real components' markup.

The fixture relay moves the script on only when the driver says so, so a fast poll cannot skip a stage; the page still
polls on its real 800 ms interval.

**Right — prototype, generated.** Static markup for the *same* event (`frames.json` carries the exact payload each side
consumed), built by [`prototype.mjs`](prototype.mjs) with the real composer and model bar copied from the capture. It is
inert: `<details>`/`<summary>`, no script, no React. The only shared product code is `statusCue`/`roundCue` from
[`web/lib/status.ts`](../../web/lib/status.ts) — the vocabulary Task rows and the real tool cards already use — and the
same lucide marks `web/components/status-cue.tsx` renders (path data copied from lucide-react 1.85.0, which `web/`
pins).

Both panes are styled by the export's own compiled stylesheet, so what differs on screen is the answer body, not the
chrome.

## What the real render path does

Traced from `main` (`ca0b3da`) and confirmed against the captured frames:

- **`web/features/chat/turn-view.tsx`, `TurnView` → `Answer`.** The status sentence is one paragraph:
  `{pending && !tools?.length ? <p>{activityLabel(turn.activity)}</p> : null}`, where `tools = pending ? turn.live?.tools : turn.tools`.
  The mount condition is *pending AND no tool in the current round*, so the sentence is absent exactly while a tool card
  is on screen and comes back the moment `live.tools` is empty again — which is what happens between rounds
  (`src/live-tool-activity.mjs` returns no `tools` while the next model turn runs). `Running.` can therefore flicker
  many times inside one turn.
- **The activity label is chrome, not assistant prose.** `activityLabel` (`web/features/chat/format.ts`) maps
  `queued → "Queued."`, `running → "Running."`, otherwise `"Reply pending."`; it says nothing the model wrote.
- **The prose is separate and unaffected.** Streamed text is `live.text` rendered in its own paragraph *after*
  `ToolActivity`; the settled answer is `turn.reply` through `MarkdownText`; the retry notice is its own paragraph
  (`Retrying the model request…`) from `live.retry`; `Thinking` is a `<details>` from `live.thinking`. None of those
  mount conditions depends on `live.tools`, so prose is never dropped — it is only pushed down by the status sentence
  reappearing above it.
- **`web/components/tool-activity.tsx` owns a round, not the turn.** It renders the *current* round (`liveRound`) while
  pending and the settled transcript once done; a round that has finished is no longer projected, so the previous round's
  cards disappear from the transcript between rounds. That is the second half of the complaint: the cards vanish, and the
  generic sentence returns in their place.
- **`web/components/chat.tsx` composer chrome.** The composer's `role="status"` line says `Waiting for Manolo…` (set on
  submit), `A reply is pending. Use “Check status” before sending another message.` when a pending turn holds it shut, or
  `Ready.`. Observed in the capture: after a reload with a pending turn the line still says `Ready.` while Send stays
  disabled — a quiet history read keeps the sentence the session load wrote, so the composer line is not a reliable state
  cue either. The prototype leaves the composer alone; the fix it proposes is inside the answer.

## The prototype's design

One region, always in the same place, from the first pending frame to the terminal one:

- **A head that changes, an element that never unmounts.** `Queued` → `Thinking` → `Using tools` → `Tool round finished`
  → `Waiting for the model` → `Retrying the model request` → `Writing the answer` → `Done` / `Failed`. The cue is the
  workspace's shared mark and vocabulary, so `Queued`, `paused`, `Failed` and `Done` mean here what they mean on a Task
  row. There is no sentence that appears and disappears.
- **Finished rounds stay listed.** A round of calls is kept when the next round starts (`Round 1 · 2 calls · succeeded`),
  so the transcript never loses what it was showing; only the head moves on.
- **Expandable tool summaries with the known result stated.** Each call is a `<details>` whose summary row already says
  what is known — `Running · 4s`, `Succeeded · 5.2s`, `Failed · exit status 1`, `Skipped` — and whose body holds the
  arguments, output, diff and diagnostics. Cards are rendered closed so the static frame stays compact; one click opens
  them.
- **Prose in its own block below the region.** Streamed text and the settled reply live in a separate block; a status
  change never replaces or re-orders it.
- **Terminal and retry semantics.** A retry is a state of the same region (clock mark, `attempt 2`, the provider's own
  sentence) with the previous rounds still in place. `Done` and `Failed` are terminal heads of the same region, with the
  settled transcript kept underneath and the usage details still where they were.

## Stages

`success` (a turn that uses tools twice and finishes), `failed`, `at-rest` (pending turn reloaded, not polling) and
`skipped` (illustrative payload):

| # | run / stage | baseline shows | prototype shows |
| --- | --- | --- | --- |
| 1 | success / draft | composer holds the prompt, Send enabled | *(nothing — nothing has been sent)* |
| 2 | success / queued | `Queued.` sentence | `Queued` head |
| 3 | success / running-thinking | `Running.` + `Thinking` | `Thinking` head, `Thinking` disclosure inside the region |
| 4 | success / tool-running | one tool card, **no status sentence** | `Using tools · shell running`, round open |
| 5 | success / two-tools-running | two tool cards, **no status sentence** | `Using tools · shell running · +1 more` |
| 6 | success / tool-completed | two settled cards, **no status sentence** | `Tool round finished`, both results stated |
| 7 | success / between-rounds | `Running.` again, **the round is gone** | `Waiting for the model · round 1 finished`, round 1 kept |
| 8 | success / retry | `Running.` + `Retrying the model request…` | `Retrying the model request · attempt 2` + the provider's sentence |
| 9 | success / text-streaming | `Running.` above the streamed text | `Writing the answer · round 1 kept` above the same text |
| 10 | success / streaming-with-tool | tool card, prose below it, **no status sentence** | `Using tools` + prose still in its own block |
| 11 | success / done | settled transcript + reply + `Usage` | `Done · 3 tool calls · 5.3 s`, transcript, reply, `Usage` |
| 12 | failed / tool-error-live | failed card with diagnostics, **no status sentence** | `Tool round finished` head with the failure cue, failed row with `Failed · 3.0s · exit status 1` |
| 13 | failed / failed | `Turn failed.` + the relay's sentence | `Failed · after 1 tool call` + the same sentence as prose |
| 14 | at-rest / pending-at-rest | pending turn, `Check status` offered | same state, one region |
| 15 | at-rest / checked-done | settled by one read | terminal head, transcript kept |
| 16 | skipped / skipped-tool | settled round with a `skipped` call *(illustrative payload)* | same, with the `Skipped` cue |

The `skipped` status exists in the view's vocabulary (`web/lib/status.ts`) but not in any relay projection
(`TOOL_STATUS` is `ok`/`error`/`pending`, `LIVE_TOOL_STATUSES` has no `skipped`), so that frame is a captured render of a
payload today's relay cannot emit. It is labelled *illustrative payload* on the page, in `frames.json`, and in the
capture log.

## Stages that are not captured, and why

Listed in [`stages.mjs`](stages.mjs) (`UNAVAILABLE`) and on the comparison page:

- a **live** call whose status is `skipped` (not producible anywhere) or one that is `waiting`/`sleeping` (producible, but
  not exercised by this turn);
- **composer send after the 10-minute poll window expires** — waiting it out is not practical, so the same on-screen
  state (pending, not busy, `Check status` offered) is captured through the `at-rest` run instead of faked with a timer;
- `Running.` **together with** tool cards — not a stage: it cannot happen in the baseline, which is the defect;
- **retrying a settled turn** — the screen has no such action; `Check status` is a read, not a resubmit.

## What was actually run

The capture and verification in this review were run in this checkout on the pod's `chrome-headless-shell`
(158.0.8127.88) against a locally built `web/out`:

- 16 stage frames captured across the 4 runs, each recorded only after its expectation matched the live DOM, with the
  relay's served order asserted against the script;
- 32 app screenshots (every stage at 1280×900 and 390×844) written to `shots/`;
- the comparison page loaded at 1280×1000 and 390×844 with these checks passing (also in `verify.json` and the run's
  printed summary):
  - every stage visible on load without using the controls;
  - desktop layout two panes side by side, no horizontal page overflow;
  - every prototype stage has exactly one activity region and no bare `Queued.`/`Running.`/`Reply pending.` paragraph;
  - the captured baseline really does show the flickering sentence (five stages);
  - step-through shows one stage at a time and returns to all;
  - narrow layout stacks the panes, keeps every activity region, no horizontal overflow.

Not verified here: Firefox/Safari rendering, a phone-sized *touch* device, and anything about the as-yet-unbuilt Inbox
surface that will embed these frames.

Two honest details about the frames: elapsed times ("running · 8s" vs "Running · 8.4 s") come from the real
`startedAt` on each side and are read a second or two apart, so they can differ by that much; and the mockup renders prose
as pre-wrapped text, while the settled reply still goes through `MarkdownText` in production — the prototype moves where
the prose lives, not how it is rendered.

## Artifacts

Every run writes:

```
compare.html          the before/after page (open this)
compare-desktop.png   the page at 1280 px
compare-narrow.png    the page at 390 px
app.css               the export's compiled stylesheet, used by both panes
capture.json          every stage's observed DOM facts, event payload, markup, screenshots and expectations
frames.json           the frame index: one entry per stage, plus the unavailable list
frames/<run>--<id>.json  one file per stage: the event, the captured baseline markup, the prototype markup
shots/<run>-<id>-{desktop,narrow}.png   the real app's screen for that stage, at both widths
verify.json           the browser checks and their measured values
summary.txt           the printed summary
```

## One offline file a reviewer can download

A capture directory is not something a reviewer can open from a chat message, so the fixture packages it:

```sh
node fixtures/chat-turn-stages/package.mjs --from /tmp/chat-turn-stages --out /tmp/chat-turn-stages-review.zip
```

The ZIP holds one top-level `chat-turn-stages/` folder; unzipping it anywhere and opening `chat-turn-stages/compare.html`
is the whole procedure — no npm, no server, no network (the page links only `app.css` beside it and its one script is
inline). It also carries `OPEN-ME.txt` (what the two panes are, which commit the baseline was captured from, which stage
is illustrative), every stage screenshot, the frame JSON, and a `manifest.json` of sizes and SHA-256 hashes.

The command does not trust its own write: it reads the archive back with `zip.mjs`, compares every entry's bytes with
the file it came from, extracts the archive into a throwaway directory, and opens the extracted `compare.html` from
`file://` in Chromium. It fails unless all 16 stages are there, the export's stylesheet loaded from the folder itself,
the step controls work, the phone layout stacks, and the page made no network request.

CI publishes the same package for a pull request that carries this fixture: the `Chat turn-stage review artifact` job in
[`.github/workflows/ci.yaml`](../../.github/workflows/ci.yaml) runs the capture in the installed Chrome and uploads
`chat-turn-stages-review-<sha>` (the ZIP, its `.sha256`, and the run's `summary.txt` and `verify.json`). That is an
artifact of the pull request — not a deployment, a release, or a page on any origin.

### For a later inert Inbox preview

`frames/<run>--<id>.json` is the hand-off: `prototype.html` is a ready-to-embed fragment, `captured.baseline` holds the
real page's own markup for the same event, and `needs: ["app.css"]` is the whole dependency list. Nothing in a frame
loads script, an image, a font from elsewhere, or any live transcript — the prompt, tool arguments and output are
synthetic text written in this fixture.
