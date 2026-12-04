# Inbox comparison — the Chat turn's 16 stages as one report

This directory turns the design-review capture of issue #44 (`fixtures/chat-turn-stages/`, pinned here at
`73c44fdca4b939928c62a8e6759bd04163b67401`) into the input a Task can post to the real Inbox: **one pane per
stage and side**, so a report carries a Current and a Proposed screenshot for every one of the sixteen captured
stages, and the Inbox draws each pair beside each other with a shared stage selector.

Nothing here is production code and nothing here is served by the relay or the worker. It is a fixture: it renders
the panes, serves them on loopback for the fixture browser of a Task pod, and writes the `post_inbox` call the Task
makes. The pictures reach the ledger the only way a picture can in this product — through `preview_image`, a capture of
a **disposable fixture** browser (`docs/tasks/inbox-previews.md`). That tool exists only on a fixture pod
(`MANOLO_MODE=fixture` with a sidecar): it is how this comparison is proved end to end, and it is deliberately not
available to a live deployment, whose sidecar is the agent's own signed-in browser.

## Why panes and not a ZIP

The Inbox preview contract deliberately has no upload, no file path and no URL a Task can choose. A Task cannot hand
bytes to an Inbox item; it can only *capture its own browser* and name the resulting asset ids in a report. So the
comparison is built the other way round:

1. the fixture renders the sixteen stages of both designs as inert HTML panes (`render.mjs`);
2. a loopback server serves those panes to the pod's own browser (`serve.mjs`);
3. the Task opens each pane with `browser_open` and captures it with `preview_image`, once per side (`script.mjs`);
   — in a fixture pod, which is the only posture where the capture tool exists;
4. the Task posts one report whose sixteen frames each carry the labelled pair (`before` = Current, `after` = Proposed).

The owner then sees the comparison inside the Inbox card, one stage at a time, with the pair side by side at desktop
width and stacked at narrow width. No download, no external viewer, no raw HTML.

## Where the two sides come from

- **Current** is the repository's own built `web/out`, driven in a real browser by the #44 fixture: the prompt typed
  into the real composer, the real form submitted, the page's own poll pulling one scripted frame per stage, and a
  stage recorded only once the live DOM matches that frame's expectation. What is rendered here is the captured markup
  of the real Chat panel for that stage.
- **Proposed** is #44's prototype for the *same* frame: one stable activity region, the finished rounds kept, prose in
  its own block. It is inert markup (no script), built by `fixtures/chat-turn-stages/prototype.mjs`.

Both panes are styled by the export's own compiled stylesheet and wrapped in the same chat shell, so what differs on
screen is the answer body under review, not the chrome.

One stage (`skipped`, in the `skipped` run) is an **illustrative payload**: the view's vocabulary knows a settled
`skipped` call but no relay projection emits one. It is labelled as illustrative in the report's frame label, and the
report says so in its prompt.

## Run it

From the repository root, with `web/out` built (`npm --prefix web ci && npm --prefix web run build`) and a browser
named by `CHROMIUM_BIN`:

```sh
# 1. Capture the 16 stages with the #44 fixture (the real Chat code and the prototype in a real browser).
node fixtures/chat-turn-stages/run.mjs --out /tmp/chat-turn-stages --no-build

# 2. Render one pane page per stage and side, plus stages.json.
node fixtures/inbox-comparison/render.mjs --frames /tmp/chat-turn-stages --out /tmp/inbox-comparison

# 3. Serve the panes on loopback for a Task pod's browser.
node fixtures/inbox-comparison/serve.mjs --dir /tmp/inbox-comparison
# prints: inbox comparison panes on http://127.0.0.1:<port>
```

`render.mjs` records the revision the panes were captured from (`git rev-parse HEAD`) and the pinned #44 commit in
`stages.json`, so a report can say which baseline it shows.

The Task side is one scripted call per pane: `browser_open` the pane URL, then `preview_image`, for both sides of every
stage, then one `post_inbox` naming the thirty-two asset ids. `script.mjs` writes exactly that script from
`stages.json`:

```sh
node fixtures/inbox-comparison/script.mjs --dir /tmp/inbox-comparison --base http://127.0.0.1:<port> \
  --out /tmp/inbox-comparison/tool-script.json
```

The fixture model the tests drive reads that file with a `fixture-tool-script:` directive, which is fixture-only
plumbing (`src/worker-runtime.mjs`, `MANOLO_MODE=fixture`): the script is a JSON list of real tool calls, and
`$<call>.<field>` in an argument is a field of an earlier call's result. It chooses the next call and nothing else -
every tool still does its own work. A real Task makes the same calls itself, which is what `docs/tasks/inbox-previews.md`
describes for the owner's own comparison Task.

## What the test proves

`test/inbox-comparison.test.mjs` (opt-in: `MANOLO_NEXT_WORKSPACE_DIR` plus a browser) runs the whole path once:

- a **fresh, browser-equipped Task configuration** — a worker with a real Chromium sidecar, a Blueprint that lists
  `preview_image`, and the fixture model — captures all thirty-two panes through the normal `browser_open` /
  `preview_image` tools;
- the report parks on a real ledger, and its card, payload and every picture are then read **through the real relay's
  owner-scoped routes**, not from a seeded database or a mocked image endpoint;
- the thirty-two assets fit the byte, pixel and count budgets, and every one of the sixteen stages still resolves
  after the item is attached;
- the real built workspace draws the card: a labelled shared stage selector, Current and Proposed side by side at
  desktop width and stacked at narrow width, with every picture decoded from the bytes the pod stored.

Measured on this build (one run of the test, 1280×900 sidecar): thirty-two JPEG captures, 878–896 KiB in total,
1280×900 each — well inside the per-picture 512 KiB, 2400 px and 2.4 M pixel caps and the Task's 32-asset / 6 MiB
budget — and the assembled sixteen-frame payload is 10.7 KiB of its 16 KiB wire budget. The whole test takes about
twenty-five seconds with the stage panes already rendered, about thirty-five when it renders them itself.

Set `MANOLO_COMPARISON_SHOT=/tmp/comparison.png` to have the test keep the two screenshots it saw
(`comparison-desktop.png`, `comparison-narrow.png`): the same card, the same pair, at both widths.

The fixture asserts nothing about #44's own visual claims — those are #44's. It proves that the same events can be
reviewed as a genuine comparison inside the Inbox.

## Files

| File | What it is |
| --- | --- |
| `render.mjs` | Builds the per-stage, per-side pane pages and `stages.json` from a #44 capture directory. |
| `serve.mjs` | A loopback server for those panes; only the files it rendered, only on `127.0.0.1`. |
| `script.mjs` | The tool script (open + capture per pane, then one `post_inbox`) a Task executes. |
| `README.md` | This page. |

`fixtures/chat-turn-stages/` is #44's fixture, copied unchanged at its reviewed commit so this branch can run
standalone. When #44 lands, the two copies are identical and this directory keeps working.
