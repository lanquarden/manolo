# Inbox mockup previews

**Status:** ships as an optional, expandable preview on a Task's Inbox report or question in the Next workspace
(`web/`). It is static text-and-layout data, never markup and never script. The merge of the change that introduced it
was held for an independent security review of this new active-content boundary and for the owner's joint test with the
Chat comparison ([below](#joint-test-with-the-chat-comparison-pr-44)); this page is the contract that review should
check against. That review's second round found one remaining disclosure — a rejected `post_inbox` call quoting its own
arguments in the tool result the harness records — and [a refused call](#a-refused-call-and-why-trimming-the-argument-is-not-enough)
is the fix and the reasoning; the stale-item isolation it had already passed is unchanged.

## What it is

A Task child can attach a small **mockup** to the report or question it posts: a labelled set of static frames — before
and after, or the stages of a turn — drawn beside the item's prompt. The prompt stays the item; the preview is context
for reading it. The owner answers or reviews exactly as before, and the Task resumes exactly as before.

The owner opens the preview, picks a frame, and reads it. Nothing in it can be pressed, followed, loaded or submitted:
there are no links, images, forms, inputs, embedded documents, SVG, styles, scripts or URLs anywhere in the contract.

## Why data and not HTML

Model output is untrusted. Rendering an HTML string safely needs a sanitizer, an allowlist enforced *after* parsing, and
a policy that survives every browser quirk — and a mistake in any of those is script execution on the owner's origin.

So a preview is not HTML at all. The Task sends a closed set of *blocks*; the workspace draws them with its own
components (`web/features/inbox/mockup-preview.tsx`), and every string becomes a text node. There is no
`dangerouslySetInnerHTML`, no `innerHTML`, no `srcdoc` and no iframe: the renderer has no HTML sink to abuse, so a string
that looks like `<img src=x onerror=…>` is drawn as those characters. `test/inbox-preview.test.mjs` fails if the renderer
ever grows such a sink, and `test/next-workspace.test.mjs` checks the rendered DOM in a real browser.

Why no sandboxed frame: the workspace is served with `default-src 'none'`, so a `srcdoc` frame would inherit a policy that
refuses the inline styling a drawn layout needs, and a second origin would add a URL and a credential surface for no
security gain. The properties a frame would have bought — no script, no navigation, no forms, no remote loads — are
properties of the renderer instead, and they are tested rather than asserted.

## The contract

`post_inbox` takes one optional `preview` field:

```json
{
  "kind": "report",
  "prompt": "Compare these two frames before I continue.",
  "preview": {
    "title": "Billing panel",
    "caption": "One invoice listed, then two.",
    "frames": [
      { "label": "Before", "blocks": [
        { "kind": "heading", "text": "Billing" },
        { "kind": "text", "text": "One invoice is listed." },
        { "kind": "button", "label": "Save" }
      ] },
      { "label": "After", "blocks": [
        { "kind": "panel", "title": "Saved", "text": "Two invoices are listed." },
        { "kind": "list", "items": ["March", "April"] },
        { "kind": "divider" }
      ] }
    ]
  }
}
```

| Block | Fields | Drawn as |
| --- | --- | --- |
| `heading` | `text` | a section heading |
| `text` | `text` | a paragraph (newlines preserved) |
| `panel` | `title` (optional), `text` | a bordered card |
| `list` | `items` (1–6 strings) | a short bullet list |
| `button` | `label` | a control-*shaped* label — a `<span>`, not a button |
| `divider` | — | a horizontal rule |

Caps, enforced at admission and again on every read:

| Limit | Value |
| --- | --- |
| Frames per preview | 4 |
| Blocks per frame / per preview | 12 / 24 |
| Preview title / caption | 120 / 500 characters |
| Frame label | 40 characters |
| Block heading or panel title | 120 characters |
| Block text | 400 characters |
| List item / list length | 200 characters / 6 entries |
| Stored and forwarded payload | 12 KiB (UTF-8) |

A preview that breaks a rule is **refused, never trimmed**: `post_inbox` returns a tool error naming the rule and opens no
Inbox item, so the Task can post a smaller one. Silently dropping a block or clipping a string would let a child believe
it had shown the owner something it had not. Control characters and Bidi overrides are removed from every string, the same
policy the ledger applies to every other owner-visible string. The refusal names the *allowlist* and never the offending
key: a key is text the child chose, and this message travels back through the tool result into the transcript an owner
reads. The refusal is decided by the tool *before* the harness validates the call and quotes it, so the message above is
the whole of what is recorded — see [a refused call](#a-refused-call-and-why-trimming-the-argument-is-not-enough).

The shape is deliberately closed: an unknown field — `html`, `style`, `href`, `src`, `sandbox`, anything — refuses the
preview instead of being ignored, so a later "just add a link" cannot arrive through a validator that only inspects what
it recognises.

Secret redaction applies to a preview before it is stored, exactly as it does to a prompt: every string is passed through
the worker's own redaction, and the **redacted value is put through the same gate again**, so the block set, the string
caps and the 12 KiB UTF-8 budget are checked on what is actually written. A preview that only fits before redaction is
refused by its rule rather than stored half-checked, and the title a routine read carries as metadata is the redacted one.

## Storage, projection and the read route

- `task_inbox_items.preview` holds the normalised JSON of an item that has one, and is `NULL` for every item that does
  not. The column is additive: an existing ledger gains it on the next start and its items keep reading as plain items.
- **Routine reads never carry the payload.** `GET /api/inbox` (the Inbox cards) and `GET /api/tasks/{id}` (a Task detail,
  which lists every item) carry only a *reference*: `preview: { version, frames, title? }`. The sidebar counts carry
  nothing at all.
- Opening a preview is its own read: `GET /api/tasks/{taskId}/inbox/{itemId}/preview`, which the relay forwards to the
  pod's `GET /v1/tasks/{taskId}/inbox/{itemId}/preview`. The reference is the pair of ids the server sent — never a path,
  URL or filename the browser or the Task chose. The pair must belong to the owner's own scope and the same Task; every
  miss (another owner, another Task, a bare or invented id, an item without a preview, a stored value that no longer
  passes the gate) is the same `404`.
- The route answers the *item's* preview, open or answered, so a Task detail still shows the mockup the owner reviewed.
- Admission, read and forwarding all call the same validator (`src/inbox-preview.mjs`); the relay re-validates the pod's
  answer before forwarding it, and the browser parses it again (`web/features/inbox/preview-model.ts`) before drawing it.
  A stored row that no longer passes reads as "no preview" rather than as an error on every read, and a stored value longer
  than the 12 KiB wire budget is refused **before `JSON.parse`**, so a corrupted or hand-edited row is never parsed.
- **The payload never reaches a tool projection either.** The preview is one argument of one tool call, and a tool call is
  shown in three routine places: the live tool activity of a running Task, a settled turn's tool list, and the Task's
  execution history. All three go through `toolTranscript` (`src/tool-transcript.mjs`), which replaces every
  payload-bearing argument (`preview`) with one fixed note *before* serialization — not emptied, not summarised, because a
  summary would still be text the child chose. The call stays visible with its own prompt; the picture lives only in the
  item, behind the preview route. A refusal or an error carries no part of the payload, and no key the child invented.

### A refused call, and why trimming the argument is not enough

A rejection is the other half of that promise, and it is where the payload used to escape. `post_inbox`'s preview is
validated by the tool (`normaliseInboxPreview`), whose refusals name the rule and never the value — but that gate runs
inside `execute()`, and the harness validates a call's arguments against the tool's schema *before* `execute()` runs. Its
`invalid_arguments` failure is not a one-line refusal: it quotes the call — `Validation failed for tool "post_inbox": …`
followed by `Received arguments:` and the whole argument object, preview included — and the harness persists that text as
the tool result's content **and** as its structured `diagnostics`. Both are projected, so a rejected call could carry its
payload into the settled transcript and into the live tool row of the Task detail, in a routine read the owner did not ask
the preview for. A call the provider could not parse is in the same place: its `argumentsError` text is quoted the same
way.

So the fix has three parts, and the third is the one that holds when the first two are bypassed:

1. **The tool refuses the call before the harness quotes it.** `post_inbox` declares `prepareArguments` — the harness's
   supported pre-validation hook, which runs before the schema check and whose throw is recorded as `invalid_arguments`
   with only the thrown message. It repeats the same checks the schema declares (an object, only the three known
   arguments, a known `kind`, a text `prompt` inside its cap, and the preview's own gate) and refuses with one fixed
   sentence that names the rule. Nothing of the call is recorded, sent to the model, or projected. The schema is
   unchanged, so the model still reads the shape, and `execute()` keeps its own gate.
2. **An owner-facing projection fails closed for a payload call that failed.** In both `toolTranscript` and the live
   `toolActivity`, a failed call whose arguments carry `preview` — and, because a call the provider could not parse has no
   arguments to inspect, a failed call of a payload tool whose arguments are unreadable — projects its row and its error
   state, and replaces the result text and diagnostics with one fixed note. The live row has no readable arguments at all
   while the call runs, so it fails closed for the payload tool by name. A payload tool that failed without a payload
   ("this Task already has an open Inbox item") keeps its own message, and so does every other tool: the rule removes the
   payload's path, not the useful diagnostic. A rule's text is still in the Task's own tool result, where the model reads
   it and can correct the call; it is not repeated in a routine read.
3. **It is decided on every read, not only where the error is produced,** so a tool result recorded before this was closed
   — a stored row that already holds the quoted arguments — is projected the same generic row. The row is stored history;
   the projection is what an owner's view is built from.

That last point is the distinction worth stating plainly: **the call's raw arguments are Pi's own durable record.** The
assistant entry holds the tool call exactly as the model made it, and the provider is handed it again on context. Nothing
here rewrites, truncates or redacts that record — it is the model's context and the audit of what was asked, and a
projection that rewrote it would be lying about both. What this change guarantees is narrower and is all it claims: no
routine owner-facing view, error or live row carries the payload or a rejection that quotes it. The payload itself is read
only through the owner-scoped, item-scoped preview route.

The relay's own copy of the tool projection (`src/relay.mjs` `relayTools`/`relayLive`) only bounds what the pod already
sent, so it needs no rule of its own: it can narrow a payload, never reintroduce one.

## One item at a time: the preview belongs to the pair it was read for

A Task opens a **new** Inbox item when the owner answers the previous one, in the same place in the Task detail, so the
same component position can see item A and then item B. A preview payload belongs to the pair `(taskId, itemId)` and to
nothing else:

- `MockupPreview` records the identity its state belongs to and shows nothing (`idle`) the moment that identity differs, so a
  switch never flashes the previous picture and never presents it as the new item's;
- a read for an item that is no longer shown is **aborted** and its answer dropped even if it arrives, so a delayed reply
  cannot land under the item that replaced it;
- every call site (`web/features/tasks/task-detail.tsx`, `web/features/inbox/inbox-panel.tsx`) also keys the component by the
  same pair, so the ordinary path mounts a fresh, closed disclosure with no state to inherit.
- Opening a disclosure that is already open when the identity changes is still the owner asking for *this* item's preview;
  nothing is read while it is closed, and a failed read is only retried by opening it again.

## Interaction and fallback

- The preview is a native `<details>` inside the Inbox card (and inside the Task detail's **Inbox item** section), with a
  summary that says how many frames it holds. Enter and Space open and close it because the browser implements them.
- The payload is read **once**, when it is opened, and not when the Inbox is listed. A failed read is worded as such, says
  the item's text above is the whole item, and is re-read on the next open — a preview read is replay-safe, so retrying it
  says nothing about a response the owner may already have given.
- Frames are chosen by a native radio group (arrow keys move between them). Those are trusted workspace controls; a
  preview cannot add one.
- The text alternative is the caption plus the blocks' own text: `figcaption` names the preview, says it is a static
  text-only layout with nothing interactive, and repeats the child's own `caption` when it sent one. A reader who never
  opens the picture still has the whole item, because the prompt is unchanged.
- Older items, items from a pod without this feature, and the legacy workspace at `/` are unaffected: the legacy Inbox
  projects its own fields (`src/web/app.js` `inboxTaskItem`) and ignores the extra one, and an item without a preview
  simply has no preview control.

## What the tests prove

| Claim | Test |
| --- | --- |
| The block set, the caps and every refusal, including a payload over the byte budget, and that a refusal does not echo the child's own key | `test/inbox-preview.test.mjs` |
| The ledger stores a preview, projects only its reference, and scopes the payload read by owner, Task and item | `test/inbox-preview.test.mjs` |
| Preview text is redacted before storage and the redacted value is validated again (including a caption that only fits before redaction) | `test/inbox-preview.test.mjs` |
| Unique benign frame/caption markers never occur in a routine projection — tool result, Task detail, Inbox list, events, live stream, execution history — and are returned only by the scoped read | `test/inbox-preview.test.mjs` |
| The transcript and live-tool projections replace the payload argument with one note, and leave every other argument untouched | `test/inbox-preview.test.mjs` |
| A refused payload call projects its row and its error state with one fixed note, in the settled transcript and in the live row, and a stored record that still holds the harness's quoted arguments is projected the same way — while another tool's error keeps its output and diagnostics | `test/inbox-preview.test.mjs` |
| A real Pi harness rejects a `post_inbox` call whose preview breaks the contract **before `execute()`**, records only the fixed rule sentence (nothing of the arguments in the tool result, its diagnostics or any later request), opens no item, and finishes the Task | `test/inbox-preview-rejection.test.mjs` |
| Through that same real harness, a valid preview still parks, opens exactly one item, is projected as a reference, and the owner's answer wakes the same submission | `test/inbox-preview-rejection.test.mjs` |
| A stored value over the wire budget is refused before `JSON.parse` | `test/inbox-preview.test.mjs` |
| Two owners on two agents through a synthetic pod: the pair is resolved through the requesting owner's agent, every mismatch is the same 404, and an invalid pod answer is a 503 | `test/inbox-preview-relay.test.mjs` |
| A park without a preview, an invalid preview, and an older ledger's item all behave exactly as before | `test/inbox-preview.test.mjs` |
| A Task child parks with a preview, the owner answers, the same execution resumes, and the replay reads the recorded answer | `test/inbox-preview.test.mjs` |
| The whole path through a real worker and a real relay: card reference, payload read, another owner's 404, respond, resume, preview still readable | `test/task-blueprint-flow.test.mjs` |
| The rendered page: nothing read until opened, Enter/Space on the disclosure, arrow keys between frames, inert DOM (no element or attribute that loads, navigates, styles or runs), zero requests outside the origin, CSP intact, and the fallback for a failed read | `test/next-workspace.test.mjs` |
| Three consecutive items in one Task's detail: the answered item's payload is never reused (cached), and a read held open across the switch is dropped when it lands late (delayed) | `test/next-workspace.test.mjs` |
| The browser parser refuses what the pod refuses, including the 12 KiB UTF-8 budget, and both sides agree on the caps | `web/features/inbox/preview-model.test.mjs`, `test/inbox-preview.test.mjs` |
| The joint Chat-comparison example is admissible, is data only, shows a transition in both designs, and travels the ledger's park/read path | `test/inbox-preview-comparison.test.mjs` |
| That same example, drawn in the real Inbox UI: the status region and the answer text are separate elements in every frame, the status changes in place while the text stays, and nothing loads, navigates or leaves the origin | `test/next-workspace.test.mjs` |

## Joint test with the Chat comparison (PR #44)

[Pull request #44](https://github.com/lanquarden/manolo/pull/44) is a standalone design-review fixture for the Chat turn's
activity/status region (`fixtures/chat-turn-stages/`, head `73c44fd`). The two surfaces answer the same question — how a
status sentence and a tool card share a screen — so one small example shows both: a four-frame preview, written from that
fixture's stage facts, that renders in the Inbox preview exactly as any other report's mockup does.

`fixtures/inbox-preview/chat-turn-comparison.json` holds it. The file is **data**: a `preview` in the contract above, and
a `stageSource` note naming the pull request, the head commit and the stage ids it is a sketch of, so a reviewer can
check the translation. Nothing under `fixtures/chat-turn-stages/` is imported, served or embedded by this branch.

### Frames

| Frame | Design | What it shows |
| --- | --- | --- |
| `Chat today · no tool yet` | as it is | the status region reads `Running.`, the answer text is its own block |
| `Chat today · one tool running` | as it is | a tool call is on screen and the status sentence is gone; the answer text is identical to the frame before |
| `Proposed · one tool running` | #44's proposal | one status region reads `Using tools · 1 running`, with the same answer text beside it |
| `Proposed · the round finished` | #44's proposal | the same region reads `Tool round finished · waiting for the model`, with the round's results as a list |

That is the transition in both designs, with the tool status and the ordinary text in separate blocks of every frame —
which is the one thing the preview must be able to say and the reason the example exists.

### The boundary between the prototype and the preview

- #44's `compare.html` is its own interactive review page and is **not** loaded into this preview. It could not be: a
  preview has no document, script, stylesheet, image, form or URL in it, and there is no file or URL read anywhere on
  the path. Only the stage *facts* were written down by hand as blocks.
- The prose in the frames is the Chat fixture's own synthetic text, not a transcript, and no user data is in it.
- The renderer reads neither fixture directory. What a Task sends is bounded data by the contract, and what the browser
  draws comes from the owner-scoped preview route, never from a path or URL in the frame.
- Nothing on this path checks #44's visual claims; those are its own. This example sketches its vocabulary, it is not a
  pixel copy, and it changes no Chat code.

### Translating another stage (if one is added)

Read the stage's `note` and `expect` in `fixtures/chat-turn-stages/stages.mjs`, then write blocks: a `panel` titled
`Status` for the activity/phase sentence, `text` for ordinary answer prose, a `panel` titled `<tool> · <state>` for a call,
and a `list` for a settled round's results. Keep the answer text in its own block in both designs or the comparison stops
proving anything, and stay inside the caps. Do not paste `prototype.html` into a preview — it is markup, and a preview
that carries a field the contract does not define is refused whole.

### Reproduce it

From a checkout with dependencies installed (see [workspace updates](../workspace-updates.md)):

```sh
NEXT_TELEMETRY_DISABLED=1 mise exec -- npm --prefix web run check
NEXT_TELEMETRY_DISABLED=1 mise exec -- npm --prefix web run build
mise exec -- node --test test/inbox-preview-comparison.test.mjs
MANOLO_NEXT_WORKSPACE_DIR="$PWD/web/out" mise exec -- node --test \
  --test-name-pattern="joint Chat-comparison" test/next-workspace.test.mjs
```

The last command starts the real relay with a fixture worker, serves the real built export, and drives Chromium: it
opens the Inbox card, opens the preview, chooses all four frames through the radio group, and asserts the DOM and the
browser's own request log. Add `MANOLO_PREVIEW_SHOT=/tmp/joint.png` to also write `/tmp/joint-today.png` and
`/tmp/joint-proposed.png`, one screenshot per design, from the same run.

After this ships, the same example can be reviewed in the real Inbox: post it as a report (the file's `preview` value is
the `preview` argument to `post_inbox`) and open it on the deployment. The JSON file itself is never served by the relay.

## Posting a real comparison as a report (for a later Task)

The surface is the `post_inbox` tool the Task child already has; nothing needs to change outside a Task's instructions.
After this ships, a comparison Task posts its result as a real report like this:

1. **Build each side of the comparison as a frame.** Before/after is two frames, a pipeline is one frame per stage, and a
   single screen is one frame. Keep a frame to what a person can read at a glance: a heading, a short paragraph, one or
   two panels or lists, and control-shaped labels where a screen has buttons.
2. **Say what it is in the prompt.** The prompt is the item, and it is what the owner answers. The preview illustrates it
   and never replaces it: name the decision, and say what differs between the frames.
3. **Use `title` and `caption`.** The title names the screen or flow; the caption is the sentence a reader needs if they
   only read the words (`"One invoice listed, then two; the save control is unchanged."`).
4. **Call `post_inbox` with `kind: "report"`** and the `preview` beside the prompt, then end the turn. The call parks the
   Task; the report is what lets the owner decide. Do not paste HTML: a preview is data, and a field that is not in the
   table above refuses the whole preview.
5. **Stay inside the caps.** Under four frames, under twelve blocks a frame, short strings, under 12 KiB. A refused
   preview names the rule it broke; fix it and post again — the failed call opened no item.
6. **Do not read the preview route yourself.** A Task child has no business fetching its own owner's item URL, and the
   route is owner-scoped: from inside a Task it would be a 404 or a permission error. The preview is written once, with
   the item.

A mockup Task that also wants review fixtures should generate them as files in its own workspace (a static HTML or image
pair the owner can open directly) and attach only a small `preview` to the report. That Task does not edit this surface,
and its fixtures are never served by the relay.

## Out of scope for this version

- Rich line-by-line review, grouped or batched questions, and any change to Chat feedback: no new response shape, no new
  response route, no change to `post_inbox`'s park/resume semantics.
- Any executable content: no script, no stylesheet, no animation, no interaction — the preview is a picture drawn with
  text.
- Rendering a child-supplied HTML file or a tool-supplied path: there is no file read, no URL fetch and no document in the
  contract, and there will not be one without a separate security review.
- The **respond** endpoint's own Task-ID binding (`POST /api/tasks/{taskId}/inbox/{itemId}/respond`, forwarded to the pod's
  route) is reviewed separately and is unchanged here: this change is about what a preview may disclose and which item a
  drawn payload belongs to. Noting it, not widening this surface.
