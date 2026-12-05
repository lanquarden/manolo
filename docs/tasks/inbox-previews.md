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

A frame may also carry a **labelled before/after pair of screenshots** and a **Mermaid diagram**. Both are bounded and both
are drawn by the workspace itself: the pictures are scoped asset ids the owner's browser fetches one open stage at a time
from an owner-scoped route, and the diagram is source text rendered by the same sanitizer Chat already uses. The contract
still contains no HTML, no SVG and no URL a caller can choose, and the payload still never carries a picture.

The owner opens the preview, picks a stage, and reads it. Nothing in it can be pressed, followed, loaded or submitted:
there are no links, forms, inputs, embedded documents, SVG from the child, styles, scripts or URLs anywhere in the
contract. The only two things an opened preview may load are the pictures of the stage on screen — same origin, under the
workspace's existing `img-src 'self'` — and, on a stage that has one, the workspace's bundled Mermaid renderer.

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
        { "kind": "mermaid", "title": "Flow", "source": "flowchart LR\n  A[Open] --> B[Saved]" }
      ], "images": {
        "before": { "asset": "0123456789abcdef0123456789abcdef", "alt": "One invoice listed" },
        "after": { "asset": "fedcba9876543210fedcba9876543210", "label": "After the save", "alt": "Two invoices listed" }
      } }
    ]
  }
}
```

`images` is a **pair or nothing**: a before and an after of the same stage, each `{ asset, alt, label? }`. `asset` is an id
returned by the `preview_image` tool (below), never a path, a URL or bytes; `alt` is the text a reader who cannot see the
picture needs, and it is required. `label` defaults to "Before" and "After".

| Block | Fields | Drawn as |
| --- | --- | --- |
| `heading` | `text` | a section heading |
| `text` | `text` | a paragraph (newlines preserved) |
| `panel` | `title` (optional), `text` | a bordered card |
| `list` | `items` (1–6 strings) | a short bullet list |
| `button` | `label` | a control-*shaped* label — a `<span>`, not a button |
| `divider` | — | a horizontal rule |
| `mermaid` | `source` (≤1500 chars), `title` (optional) | a diagram drawn by the workspace's bounded Mermaid renderer, with its source kept as the text alternative |

A frame may also carry `images`: the labelled pair above. It is drawn above the frame's blocks, side by side when the column
is wide enough for two readable pictures and stacked when it is not.

Caps, enforced at admission and again on every read:

| Limit | Value |
| --- | --- |
| Frames (stages) per preview | 16 |
| Blocks per frame / per preview | 12 / 24 |
| Image pairs per preview / per frame | 32 references (16 pairs) / 1 pair |
| Preview title / caption | 120 / 500 characters |
| Frame label | 40 characters |
| Block heading or panel title | 120 characters |
| Block text | 400 characters |
| List item / list length | 200 characters / 6 entries |
| Mermaid source / diagrams per preview | 1500 characters / 2 |
| Image alt text / image label | 200 / 40 characters |
| One preview picture | 512 KiB, side ≤ 2400 px, ≤ 2.4M pixels, PNG or JPEG or WebP |
| One Task's stored pictures | 32 assets / 6 MiB |
| Stored and forwarded payload | 16 KiB (UTF-8) |

The wire budget grew from 12 KiB to 16 KiB with the pairs: their labels and alt texts are strings under the same caps, and
a sixteen-stage picture of screenshots has to fit. The frame count grew from 4 to 16 for the same reason. Both are checked
on the exact bytes that are stored, forwarded and parsed, and an older stored preview (four frames, no pairs) still passes.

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
  which lists every item) carry only a *reference*: `preview: { version, frames, images?, title? }`. The sidebar counts carry
  nothing at all.
- Opening a preview is its own read, under the **delegated prefix**: `GET /api/agent-workspace/v1/inbox/{taskId}/preview?item={itemId}`,
  which a relay forwards to the pod's `GET /v1/owner-workspace/inbox/{taskId}/preview?item={itemId}` without knowing the
  route. That is deliberate and is what lets a preview work on a relay deployed before this feature existed: the prefix is
  the one passthrough a relay forwards as a canonical suffix (at most four segments) plus a re-serialized query, and every
  route, field, cap and meaning under it belongs to the worker (`src/owner-workspace-contract.mjs`). The reference is the
  pair of ids the server sent — never a path, URL or filename the browser or the Task chose. The pair must belong to the
  owner's own scope and the same Task; every miss (another owner, another Task, a bare or invented id, an item that is not
  this Task's, a stored value that no longer passes the gate) is the same `404`, and the answer is `no-store`.
- The route answers the *item's* preview, open or answered, so a Task detail still shows the mockup the owner reviewed.
- Admission and read both call the same validator (`src/inbox-preview.mjs`); the workspace parses the answer again
  (`web/features/inbox/preview-model.ts`) before drawing it. A stored row that no longer passes reads as "no preview"
  rather than as an error on every read, and a stored value longer than the wire budget is refused **before `JSON.parse`**,
  so a corrupted or hand-edited row is never parsed.
- **Compatibility of the older routes.** The relay's own `GET /api/tasks/{taskId}/inbox/{itemId}/preview` and the worker's
  `/v1/tasks/{taskId}/inbox/{itemId}/preview` (and its `/{assetId}` picture read) still answer exactly as they did; they are
  what the workspace used before the delegated routes, and a browser bundle from that revision keeps working. Neither is
  used by the current bundle, and neither is a route a new deployment has to add.
- **The payload never reaches a tool projection either.** The preview is one argument of one tool call, and a tool call is
  shown in three routine places: the live tool activity of a running Task, a settled turn's tool list, and the Task's
  execution history. All three go through `toolTranscript` (`src/tool-transcript.mjs`), which replaces every
  payload-bearing argument (`preview`) with one fixed note *before* serialization — not emptied, not summarised, because a
  summary would still be text the child chose. The call stays visible with its own prompt; the picture lives only in the
  item, behind the preview route. A refusal or an error carries no part of the payload, and no key the child invented.

## Pictures: captured by the pod, named by the report

A mockup preview never carries image bytes or names a file. Its pictures come from the Task's own **trusted capture**;
the preview carries only a reference. For files the Task produces itself, use [Markdown body images](tools.md#write-an-inbox-item).

- **Capture.** `preview_image` takes a screenshot from the pod's browser sidecar, validates it, stores it beside the
  ledger and returns `{ asset, width, height }`. The tool result, the model's context, the transcript and every log carry
  the id and the dimensions and **no picture at all**: no image block, no base64, no data URL, no thumbnail.
- **Capture is fixture-only.** Two gates decide whether the tool exists, and both must hold: the worker has a browser
  sidecar (`MANOLO_BROWSER_CDP`), and the worker runs as a **fixture** pod (`MANOLO_MODE=fixture`). That is the only mode
  whose browser is a disposable process a test owns — the comparison fixture below is exactly such a pod — and it is why
  the capture path can still be proved end to end without touching anything real. A **live** pod offers no `preview_image`
  under any configuration, even with its sidecar up, because a live sidecar is the agent's own signed-in browser, shared
  with the desktop view, and a display-contract feature does not get to screenshot it. The gate is enforced in two places
  (`src/worker.mjs` decides what to inject, `src/task-tools.mjs` refuses to install the tool without it), and a Blueprint
  that lists the tool on a live pod fails closed at dispatch (`Selected tool preview_image is not installed on this
  worker`) instead of running without the picture it was asked for. What that leaves available today is spelled out under
  [What is available today](#what-is-available-today-and-what-is-not): on a deployed pod there is currently **no**
  supported way for a Task to put a real picture in a report, and closing that needs its own decision about which browser
  may be captured — not a relaxation of this one.
- **Validation, before expensive work** (`src/preview-image.mjs`). Length is checked first, the type is sniffed from the
  bytes (PNG, JPEG and WebP only — an SVG or an HTML document is refused by the sniff, whatever it is called), and the
  dimensions are parsed from the format's own header (PNG `IHDR`, a JPEG start-of-frame segment, a WebP bitstream header).
  One picture is at most 512 KiB, 2400 px on a side and 2.4 M pixels, so a 60-byte header claiming 30000×30000 is refused
  before anything decodes it. Nothing re-encodes or resizes: the bytes stored are the bytes validated.
- **Storage.** `task_preview_assets` holds the bytes in a `BLOB`, apart from `task_inbox_items.preview` (the JSON payload)
  and from every routine Inbox read. An asset belongs to exactly one Task; the item that names it must belong to that Task
  and to the same owner scope. The budget is finite: 32 assets and 6 MiB per Task, and a new capture makes room by dropping
  the oldest capture **nothing attached** — never an attached one.
- **Attach.** `post_inbox` refuses a payload that names a picture its own Task did not capture (`A preview image is not
  attached to this Task`), and the ledger checks it again at its own write, so the binding does not depend on the tool
  remembering. A refused call opens no item. On the park the referenced assets are marked attached to the item.
- **Read.** `GET /api/agent-workspace/v1/inbox/{taskId}/preview/{assetId}?item={itemId}` (relay) →
  `GET /v1/owner-workspace/inbox/{taskId}/preview/{assetId}?item={itemId}` (pod). All four must name the same thing: the
  owner's scope, the Task, the item, and an id **this item's own payload names**. Another owner, another Task, another item,
  an id that exists elsewhere in the ledger, an id that was never attached, an id that is not an id and a picture past its
  retention are all the same `404`.
- **One picture is one bounded JSON envelope, because the passthrough carries JSON and nothing else.** The answer is
  `{ asset: { mime, width, height, bytes, data } }`: the type the ledger read from the bytes, the dimensions it parsed, the
  byte count, and the bytes as base64. The envelope is bounded *before* it is built — one picture is at most 512 KiB, which
  encodes to 699 052 characters, and the contract declares exactly that plus room for the four fields — so a single picture
  is a document well inside the relay's generic 1 MiB answer cap. Kept deliberately narrow: the payload and one picture per
  read are the only two routes that carry anything picture-shaped, routine JSON carries a reference, and there is no new
  binary route anywhere (a binary route would be a relay route table change, which is exactly what this design avoids).
- **The browser draws it on a canvas, not as an image URL.** The workspace's CSP is `default-src 'none'; img-src 'self'`,
  which refuses a `blob:` or `data:` image, and the relay that sets that header is not part of a UI update. So the
  workspace decodes the envelope itself (`web/features/inbox/preview-image.ts`: base64 length against the exact expansion of
  the byte cap, the declared byte count against that length, the dimensions against the same side and pixel caps the pod
  applies, then the type sniffed from the bytes again), and draws the pixels with `createImageBitmap` on a `<canvas>` that
  carries the alt text as its accessible name. No URL, no credential, no remote fetch and no CSP relaxation: the same bytes
  this origin already served as JSON become pixels this origin already trusts.
- **The older picture route keeps its own validation.** `GET /api/tasks/{taskId}/inbox/{itemId}/preview/{assetId}` still
  serves validated raster bytes with `cache-control: no-store`, `x-content-type-options: nosniff` and
  `cross-origin-resource-policy: same-origin`, and the relay still re-reads the body with the cap applied rather than after
  it. That route is unchanged compatibility, not the path the current workspace uses.
- **Retention and cleanup, as logical deletion before physical erasure.** A capture nothing attached within a day is
  dropped; an attached one is kept for 30 days, the review window; a Task row that is gone takes its pictures with it. The
  two halves are deliberately separate, because they answer different questions:
  - *Serving* is decided by the read itself. The picture read only resolves a row that is still inside its window, so an
    expired capture is not served even if nothing has swept it — a pod that has been idle for a month cannot answer a
    picture its documented lifetime has ended, and the browser gets the same `404` it gets for a foreign id (the stage's
    text stays; the picture is worded as unavailable).
  - *Erasure* is a bounded sweep of the rows themselves: it runs on every capture, once at pod start, and at most once an
    hour from a picture read. There is no timer of its own and no per-request cost, and an idle pod still shrinks the first
    time someone looks at a picture. A crash between a capture and a sweep cannot leave the volume growing.

  Dropping a picture never touches the item: its payload still reads, and the browser words the missing picture and keeps
  the stage's text.
- **What an owner's routine reads carry.** The Inbox list and a Task detail carry the summary `{ version, frames, images?,
  title? }` — counts, never an asset id, an alt text or a byte. The payload keeps the ids and is read only through the
  preview payload read; the pictures are read only through the picture read. A relay deployed before the pair count existed
  projects the same summary without `images` — an additive field it does not know is dropped, never refused, so a card on
  such a relay reads "1 frame" and the opened preview still draws its pair.

### Delivering a preview to a deployment

The read path does not need a relay release: both reads are forwarded by the `/api/agent-workspace/v1/…` prefix any relay
of the last two generations already has, and the worker owns everything under it. The **schema** is a different matter —
`task_inbox_items.preview` and `task_preview_assets` live in `src/task-store.mjs` — so the pod that captures and stores a
preview must be a worker with this code. That is a one-time worker update, not a preview feature's per-change cost:
- a worker whose backend fingerprint matches a signed workspace artifact can take the UI as a hot activation
  ([workspace UI updates](../workspace-updates.md)); the bundled UI of an image needs no activation at all;
- an **in-place** worker update (`manolo-update stage/activate`) is not available for this change: staging refuses a
  revision that changes `src/-store.mjs` or `src/relay*.mjs` relative to the running image's build commit, and the preview
  schema and the older relay routes do. That is a normal worker rollout, and it is the only infrastructure step a
  deployment of this feature needs;
- once the worker has run it, later changes to the delegated routes' *shapes* are a worker restart plus a signed UI, and a
  relay release is needed only if a future read needs a different method, a wider path grammar or a non-JSON body — none of
  which this feature does.

### Why not an upload, a file path or an arbitrary file route

Every one of those would turn "show me a screenshot" into a way to make the owner's browser fetch something the Task chose:
a path that leaves the workspace, a URL that leaves the origin, a file that is not a picture, a body with no cap. The
capture is the narrow alternative that already exists in this pod — it produces bytes from a browser the pod already
holds, it is bounded by the same three caps for every Task, and it needs no new credential or writable surface. A Task
that has no such capture available asks the owner for a picture, and does not widen this contract — least of all by
capturing a browser the owner is signed in to.

## What is available today (and what is not)

Stated plainly, because the boundary is narrow on purpose and a Task author needs to know where it ends:

- **Available now, on any pod:** the whole display contract. A preview with text blocks, Mermaid and a labelled
  before/after pair renders in the Inbox; the payload is validated, stored, scoped and read exactly as described above;
  pictures are served, validated and expired per the rules above. A **fixture** pod (`MANOLO_MODE=fixture`) with a
  disposable browser can capture pictures with `preview_image`, which is how `test/inbox-comparison.test.mjs` proves the
  capture path end to end, and it is the only source of a picture a report can name.
- **Not available: a live pod cannot capture.** A deployed worker does not install `preview_image`, so a Task there has no
  way to produce a picture, and a Blueprint that lists the tool is refused at dispatch. The alternative — screenshotting
  the agent's own shared, signed-in browser from any default-tools Task — is exactly what this version deliberately does
  not do.
- **What that means in practice.** A live Task can post a report with text and diagrams today. It cannot post a real
  screenshot, and the honest answer for it is to ask the owner for the picture (or to say in the report what it could not
  show). Making real pictures possible from a live pod is **separate work** that needs its own decision: which browser may
  be captured, whether it must be a throwaway profile rather than the owner's, what the owner is told before a capture, and
  how that boundary is enforced. None of that is decided here, and nothing in this build widens it by accident.
- **Nothing else about displaying pictures changes when that is decided.** The stored-asset, scoping, retention and
  rendering halves are already complete and tested; only the one gate that decides whether a capture tool exists would
  move.

## Mermaid: bounded source, drawn by the workspace

A `mermaid` block is **source text**, not SVG and not HTML. The workspace renders it with the renderer Chat already ships
(`web/features/chat/mermaid.ts`), unchanged: Mermaid's own output is treated as untrusted markup and rebuilt node by node
against an allowlist with **links and images disabled**, only local paint references, no HTML elements, no animation and no
arbitrary CSS; the output is `script-src 'self'`-compatible and loads nothing. The source is capped at 1500 characters, at
most two diagrams fit one preview, and the fence's source text stays on screen (in the renderer's own "Mermaid source"
disclosure) as the text alternative. If the renderer is unavailable, refuses the source or fails, the fence simply stays as
its source text: a diagram that cannot be drawn is a paragraph the reader can still read, never a blank space.

No CSP change is involved. The page keeps its existing directives (`default-src 'none'`, `script-src 'self'` plus hashes,
`img-src 'self'`); the pictures use the `img-src 'self'` the workspace already had, and the diagram is DOM, not a document.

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

## One stage at a time: what belongs to the stage is redrawn with it

A preview's stages are drawn in one place in the page, so two things that outlive a stage had to be made to belong to it.
Both were found by looking at the built Inbox, and `test/next-workspace.test.mjs` now drives the real stage control to
prove them:

- **A failed picture is not a fact about a position in the tree.** `StageImage` records *which asset id* failed, and the
  component is keyed by the stage and that id. A stage whose picture the pod refused (another owner's id, an item that is
  gone, a capture retention dropped) words it; the next stage draws its own pair, and so does the same stage when it comes
  back. A late failure cannot hide a picture either: the handler names the asset it happened for, so an error that lands
  after the reader has moved on leaves the picture now on screen alone.
- **A diagram is drawn in a subtree React does not reconcile.** `enhanceMermaid` *replaces* the source fence with a
  sanitized SVG and a source disclosure, so a fence React also owned would be a tree React's record no longer matched: the
  next stage would keep the previous drawing, and removing the old subtree would mean removing a node that is no longer
  there. `Mermaid` therefore renders an **empty** host element and owns only that element; the fence, the drawing and the
  disclosure are the renderer's. The component is keyed by the stage and the source, its cleanup aborts an upgrade whose
  stage has gone and clears what the renderer inserted, and the renderer itself checks the abort before touching a fence.
  Two adjacent stages with different diagrams therefore show one drawing each — never the first stage's SVG under the
  second stage's label.
- **The source stays the text alternative in every case.** If the renderer is missing, refuses the source or fails, the
  fence in the host is left exactly as the component built it, so the reader still has the whole diagram as text; the same
  is true for a picture that could not be loaded, whose stage text is untouched.

## When the preview's work ends: a closed stage, a closed card, a refused payload

Three lifecycle races, all found by reading the built Inbox rather than the source, and each one pinned by a test that
holds the decode or the payload and then closes what the answer belonged to. They are races, so the regressions drive the
real built export in a browser with a stated gate:

- **A decode outlives its abort, so the bitmap it produces has to be closed by the answer, not by the teardown.** An
  aborted fetch does not cancel a `createImageBitmap` already running. `StageImage` closes its bitmap through one
  `release()` that drops it as it closes it: the teardown closes what exists, the decoded-late path closes what the
  teardown could not see, and each bitmap is closed exactly once. A decode that arrives after its stage has gone is closed
  and nothing else: it is not drawn, and it never becomes state on a stage that is unmounted.
- **A card keeps its children in the document, so closing it has to stop the preview inside it.** An Inbox card is a
  `<details>`, and a closed one keeps an open preview drawn and fetching. The card hands its own `expanded` state to
  `MockupPreview` as `active`: the stage, its pictures and its diagram are mounted only while the disclosure is open
  *inside an open card*, and only an open card starts or retries a payload read. Everything the close should not cost is
  kept — the payload, the stage the reader chose, the preview's own open state and the owner's response draft — so
  reopening the card reveals the same preview again (its pair is read again, because a stage on screen reads its own
  pictures), at the same stage, with the draft where it was. The card close is not a re-read: the payload in hand is drawn
  again. A closed card makes no request at all — the test watches the browser's own request list, not the page's promise.
- **A payload the browser refuses is a failure, not a read that never ends.** The read used to clear its in-flight record
  *before* parsing, so a payload `parsePreview` refused threw past the guard that recognises the read it came from: no
  failure was recorded, the disclosure stayed on "Loading preview…" for ever, and reopening did not retry it because a
  loading preview is not one that is re-read. The record is now cleared only once the payload has parsed; a refusal is
  worded by the panel (`PREVIEW_UNREADABLE`) without echoing the payload or the parser's own message, the item's text and
  the response form stay, and reopening is the retry — a failed preview is read again.

## Interaction and fallback

- The preview is a native `<details>` inside the Inbox card (and inside the Task detail's **Inbox item** section), with a
  summary that says how many frames it holds and, when it has pictures, how many stages carry a before/after pair. Enter and Space open and close it because the browser implements them.
- The payload is read **once**, when it is opened, and not when the Inbox is listed. A failed read is worded as such, says
  the item's text above is the whole item, and is re-read on the next open — a preview read is replay-safe, so retrying it
  says nothing about a response the owner may already have given. A payload this build cannot parse is a failure of the
  same kind, worded in the panel's own bounded words rather than the parser's, and it is retried the same way.
- Stages are chosen by a trusted workspace control: a native radio group while its labels stay readable (up to six
  stages, arrow keys move between them), and a labelled native `<select>` beyond that, which is how the sixteen-stage
  design is reached. A preview cannot add, replace or drive one.
- Only the stage on screen is drawn, so only its pair of pictures is read. Closing the preview — or the card around it —
  reads nothing, draws nothing and imports nothing, and switching stages reads the new stage's pair and nothing else. A picture is read when its stage is drawn: the read answers
  `no-store`, so a stage the reader returns to is a stage drawn again and its pair is read again — the strip of bytes lives
  in that canvas, and nothing of it is reused for another stage or another item. A picture that *failed* is read again the
  same way, because a failure is the stage's own and not remembered for another.
- The pair is side by side when the column is wide enough for two readable pictures and stacked when it is not — the
  workspace's own responsive layout, decided by the viewport and by nothing in the payload.
- A picture that cannot be loaded (another owner's id, an item that is gone, a picture retention dropped) is worded in
  place, the stage's other side and text stay, and the browser does not retry it in a loop. A diagram the renderer refuses
  keeps its source text.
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
| The browser parser refuses what the pod refuses, including the 16 KiB UTF-8 budget, and both sides agree on the caps | `web/features/inbox/preview-model.test.mjs`, `test/inbox-preview.test.mjs` |
| The picture envelope: the type must be one the pod stores, the base64 length must be the exact expansion of the declared byte count, the dimensions must be inside the side and pixel caps, and the bytes are sniffed again before anything is decoded (a PNG announced as a JPEG, an SVG, an HTML document or a GIF is refused) | `web/features/inbox/preview-image.test.mjs` |
| The delegated preview reads through the **deployed** relay: the baseline tree extracted from its own commit (no picture route, an older preview contract), a real worker and real ledger, the payload and one picture per read as bounded JSON envelopes, every mismatch the same 404, a write refused with `allow: GET` | `test/inbox-preview-baseline-relay.test.mjs` |
| The built workspace drawing that preview through the deployed relay: the payload read, both pictures decoded and painted on canvases (the CSP `img-src 'self'` refuses a blob URL), aria-labels from the pair's alt text, the Mermaid diagram from the relay's pinned vendor script, no request outside the origin and no CSP violation | `test/inbox-preview-baseline-relay.test.mjs` |
| The delegated preview routes at the worker: owner scoping, the item binding, one picture per envelope, a picture that was swept, a picture this item never named, a browser-owner-only read and a GET-only route, with the older `/v1/tasks/…` routes still answering | `test/inbox-preview-delegated.test.mjs` |
| The workspace spells the same routes the contract declares, and the route pattern accepts only a canonical four-segment suffix | `test/inbox-preview-delegated.test.mjs`, `test/agent-workspace-worker.test.mjs` |
| Only inert raster formats are accepted; type and dimensions are read from the bytes; the byte, side and pixel caps are refused before any work; another Task's asset is refused at attach and opens no item; the asset read is scoped by owner, Task, item and the item's own payload; retention drops what nothing attached, what aged out and what belongs to a Task that is gone; a picture past its window is refused by the read itself (logical deletion) before the bounded sweep erases the row, and a read sweeps at most once an hour; the per-Task budget stays finite | `test/preview-image.test.mjs` |
| A real harness: `preview_image` hands the model an asset id and its dimensions and no image content anywhere in its context; a report with a pair parks, reads its pictures per scope, and resumes; a payload naming another Task's capture is refused and opens no item; a failed capture and a refused format store nothing | `test/inbox-preview-images.test.mjs` |
| The relay serves a preview picture only from the owner's own agent and only validated raster bytes, answers every mismatch as `404`, and turns a document, a huge header or an oversized body into a `503`; a body that never ends is cut off at the cap (the upstream stream is cancelled) instead of being buffered | `test/inbox-preview-relay.test.mjs` |
| The rendered picture: nothing fetched before the preview is opened; only the open stage's pair is requested; a labelled pair with alt text; side by side on a desktop viewport and stacked on a narrow one; a stage change fetches the next pair only; the Mermaid diagram draws with no link, image or embedded document and keeps its source; a refused picture and a refused source are worded; a legacy item has no preview control | `test/next-workspace.test.mjs` |
| One stage at a time: an unreadable picture is worded, the next stage's healthy pair is drawn, and the first stage's pair is drawn again on the way back; two adjacent stages with different diagrams each draw exactly one diagram, and the previous one is gone; each stage asks only for its own pair | `test/next-workspace.test.mjs` |
| A picture whose decode finishes after its stage closed is closed exactly once and drawn nowhere, and reopening draws the pair it fetches then (the decodes are gated by the test, so the late answer is the test's to place) | `test/next-workspace.test.mjs` |
| Closing the Inbox card stops an open preview inside it: no stage, no picture, no renderer and no request while the card is shut, the preview's open state, stage and payload kept, and reopening reveals the same preview again with the response draft intact | `test/next-workspace.test.mjs` |
| A preview payload this build refuses is a stated failure with bounded wording that echoes neither the payload nor the parser, leaves the item's text and the response form, and is drawn on the retry that reopening makes | `test/next-workspace.test.mjs` |
| The joint Chat-comparison example is admissible, is data only, shows a transition in both designs, and travels the ledger's park/read path | `test/inbox-preview-comparison.test.mjs` |
| The full sixteen-stage comparison end to end: a fresh fixture pod with the Blueprint's `preview_image` entitlement captures all thirty-two panes through the real worker, posts one report, and the relay serves its payload and every picture scoped by owner, Task and item; the thirty-two captures fit the byte, pixel and count budgets and all sixteen stages still resolve after attach; the built workspace draws the labelled shared selector with the pair side by side at desktop width and stacked at narrow width | `test/inbox-comparison.test.mjs` |
| The capture entitlement is two gates: a fixture pod with a sidecar offers `preview_image` on the Task worker extension, a fixture pod without one offers neither it nor the `browser_*` tools, and a **live** pod with the same sidecar offers its browser tools and no capture tool at all | `test/inbox-comparison.test.mjs` |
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
mise exec -- node --test test/preview-image.test.mjs test/inbox-preview-images.test.mjs
MANOLO_NEXT_WORKSPACE_DIR="$PWD/web/out" mise exec -- node --test \
  --test-name-pattern="joint Chat-comparison" test/next-workspace.test.mjs
MANOLO_NEXT_WORKSPACE_DIR="$PWD/web/out" mise exec -- node --test \
  --test-name-pattern="before/after pairs and its Mermaid" test/next-workspace.test.mjs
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
4. **For a screenshot, a fixture pod captures it first.** `preview_image` takes one picture of the pod's *fixture*
   browser and returns an asset id; it is the only way a picture gets into a report, and the result is a reference rather
   than the picture. Name it in the stage's `images` pair with alt text that says what a reader should see. A report whose
   stages need more pictures than one pair each belongs in several reports. **On a live pod the tool does not exist** — see
   [What is available today](#what-is-available-today-and-what-is-not) — so a live Task posts its frames as text and
   diagrams and says in the prompt what it could not show.
5. **Call `post_inbox` with `kind: "report"`** and the `preview` beside the prompt, then end the turn. The call parks the
   Task; the report is what lets the owner decide. Do not paste HTML or SVG: a preview is data, and a field that is not in
   the table above refuses the whole preview.
6. **Stay inside the caps.** Sixteen stages at most, twelve blocks a frame, one pair a stage, short strings, under 16 KiB. A refused
   preview names the rule it broke; fix it and post again — the failed call opened no item.
7. **Do not read the preview route yourself.** A Task child has no business fetching its own owner's item URL, and the
   route is owner-scoped: from inside a Task it would be a 404 or a permission error. The preview is written once, with
   the item.

A mockup Task that also wants review fixtures should generate them as files in its own workspace (a static HTML or image
pair the owner can open directly) and attach only a small `preview` to the report. That Task does not edit this surface,
and its fixtures are never served by the relay.

### The sixteen-stage Chat comparison, end to end

The first real use of the pair contract is the comparison asked for in #50: one report, the same synthetic Chat turn at
every one of #44's sixteen captured stages, with the current panel beside the proposed one-region design. It is a
fixture (`fixtures/inbox-comparison/`) plus a test (`test/inbox-comparison.test.mjs`), and it is the worked example for
any comparison Task:

1. **Capture and render the stages.** `node fixtures/chat-turn-stages/run.mjs --out /tmp/chat-turn-stages --no-build`
   drives the real built workspace in Chromium through #44's scripted turn; `node fixtures/inbox-comparison/render.mjs`
   writes one inert pane page per stage and side (Current = the captured real panel, Proposed = the same event in the
   one-region prototype) and `stages.json` naming the baseline revision it was captured against.
2. **Serve the panes to the pod's own browser.** `node fixtures/inbox-comparison/serve.mjs --dir …` binds loopback only.
   A Task cannot upload a picture, so this is how the pages it captures exist at all.
3. **Capture both sides with `preview_image`.** The Task opens each pane with `browser_open` and captures it, which is
   thirty-two captures for sixteen pairs. The Blueprint must list both tools and the pod must have its browser sidecar
   (`MANOLO_BROWSER_CDP`); because the capture tool exists **only on a fixture pod** (`MANOLO_MODE=fixture`), this step
   runs in the test and in a demo, never on a deployment — a live pod fails the Blueprint closed instead of capturing the
   agent's own browser.
4. **Post one report.** Sixteen frames, each with its own label, its note, and a `before`/`after` pair; the one stage no
   relay projection can emit is labelled `illustrative` in its frame label and in the prompt, and the prompt names the
   baseline revision the Current side was captured against.
5. **Expect it to fit.** Measured on this build: 32 captures of a 1280×900 pane as JPEG are about 880 KiB in total
   (limits: 512 KiB a picture, 6 MiB and 32 assets a Task), and the assembled sixteen-frame payload is about 10.7 KiB
   of its 16 KiB wire budget. All thirty-two ids stay readable after the item is attached; opening the preview reads
   only the stage on screen.

`node --test test/inbox-comparison.test.mjs` (with `MANOLO_NEXT_WORKSPACE_DIR` set to a built `web/out`) runs that
whole path once: the real worker, its Chromium sidecar, the Blueprint's tool entitlement, every capture, the relay's
owner-scoped preview and picture routes, and the built workspace drawing the card at desktop and narrow width. Set
`MANOLO_COMPARISON_SHOT=/tmp/comparison.png` to keep the two screenshots the test itself saw.

## Where this runs, and what a rollout would need

The read-through agent ownership is unchanged. A picture is captured, validated, stored and read **inside the pod that owns
the Task**: the asset lives in the pod's own ledger database, and both read routes (the payload and one picture) are the
pod's own owner routes, forwarded by the relay for the owner whose agent hosts the Task. The relay holds no picture, and no
new process, credential or writable surface is added. One owner's picture is never resolved through another owner's agent,
because the route names the owner and the agent the relay already established.

A deployment therefore needs nothing beyond the build that ships it. Two operator details are worth stating because a
comparison needs them:

- **The pod needs a disposable browser, and the fixture posture.** `preview_image` is offered only when the worker has a
  browser sidecar (`MANOLO_BROWSER_CDP`) **and** runs as a fixture pod (`MANOLO_MODE=fixture`). A live pod has the
  `browser_*` tools it always had and no capture tool: its sidecar is the agent's shared, signed-in browser, and a display
  feature does not screenshot it. A Blueprint that lists `preview_image` on a live pod fails closed at dispatch (`Selected
  tool preview_image is not installed on this worker`) instead of running without it.
- **The Blueprint has to list the tool.** A Task Blueprint names its exact tools; `browser_open` and `preview_image`
  belong in that list for a comparison Task, beside `report_progress`, `post_inbox` and `finish`. The worker's
  capability inventory (`GET /api/capabilities`) is the discovery surface: it lists `preview_image` (source
  `manolo-task-worker`) exactly when both gates hold, and lists neither it nor the `browser_*` tools when there is no
  browser, which is how an operator checks the entitlement before writing the Blueprint.
  `test/inbox-comparison.test.mjs` asserts all three cases against three real workers.

Nothing else changes: no new process, port, credential, volume or CSP directive. A picture is stored in the pod's own
ledger, capped and expired there (24 hours unattached, 30 days attached and never served past that window, and gone with
its Task), and the relay reads the body with its cap applied and re-validates every byte itself.

Two older-build caveats stand: a pod older than this build has no picture route, so a relay that forwards one gets its 404
and the workspace words the picture as unavailable; and a workspace build older than this one refuses a summary with more
than four frames, so it draws no preview rather than a partial one. Both are the ordinary failure of a mixed rollout, not a
new mode, and neither serves anything the newer build would not.

## Out of scope for this version

- Rich line-by-line review, grouped or batched questions, and any change to Chat feedback: no new response shape, no new
  response route, no change to `post_inbox`'s park/resume semantics.
- Any executable content: no script, no stylesheet, no animation, no interaction — the preview is a picture drawn with
  text, sanitized diagram output and bounded screenshots.
- Uploading, pasting or naming an image from a file, a URL or a tool argument. The only picture is a capture of the pod's
  own browser; SVG, GIF, HTML, remote URLs, raw filesystem paths and a general file-serving route stay out of the contract.
- Resizing, cropping, annotating or comparing pictures pixel by pixel, and any picture budget shared across Tasks.
- Revisiting the Chat turn design and pull request #44: the joint example below is still a sketch of its vocabulary, and
  nothing here changes Chat's own code.
- Rendering a child-supplied HTML file or a tool-supplied path: there is no file read, no URL fetch and no document in the
  contract, and there will not be one without a separate security review.
- The **respond** endpoint's own Task-ID binding (`POST /api/tasks/{taskId}/inbox/{itemId}/respond`, forwarded to the pod's
  route) is reviewed separately and is unchanged here: this change is about what a preview may disclose and which item a
  drawn payload belongs to. Noting it, not widening this surface.
