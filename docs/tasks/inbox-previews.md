# Inbox mockup previews

**Status:** ships as an optional, expandable preview on a Task's Inbox report or question in the Next workspace
(`web/`). It is static text-and-layout data, never markup and never script. The merge of the change that introduced it
was held for an independent security review of this new active-content boundary; this page is the contract that review
should check against.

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
policy the ledger applies to every other owner-visible string.

The shape is deliberately closed: an unknown field — `html`, `style`, `href`, `src`, `sandbox`, anything — refuses the
preview instead of being ignored, so a later "just add a link" cannot arrive through a validator that only inspects what
it recognises.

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
  A stored row that no longer passes reads as "no preview" rather than as an error on every read.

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
| The block set, the caps and every refusal, including a payload over the byte budget | `test/inbox-preview.test.mjs` |
| The ledger stores a preview, projects only its reference, and scopes the payload read by owner, Task and item | `test/inbox-preview.test.mjs` |
| A park without a preview, an invalid preview, and an older ledger's item all behave exactly as before | `test/inbox-preview.test.mjs` |
| A Task child parks with a preview, the owner answers, the same execution resumes, and the replay reads the recorded answer | `test/inbox-preview.test.mjs` |
| The whole path through a real worker and a real relay: card reference, payload read, another owner's 404, respond, resume, preview still readable | `test/task-blueprint-flow.test.mjs` |
| The rendered page: nothing read until opened, Enter/Space on the disclosure, arrow keys between frames, inert DOM (no element or attribute that loads, navigates, styles or runs), zero requests outside the origin, CSP intact, and the fallback for a failed read | `test/next-workspace.test.mjs` |
| The browser parser refuses what the pod refuses, and both sides agree on the caps | `web/features/inbox/preview-model.test.mjs`, `test/inbox-preview.test.mjs` |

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
