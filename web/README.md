# Next workspace

The Manolo workspace uses **Next.js App Router and TypeScript** and ships as a **static export**. The production relay and the loopback source demo both serve it at `/`. Tabs are local React state; there is no Next.js production server or client router.

This package has its own pin file. The repository root's `package.json` and `package-lock.json` are untouched, and every
dependency here is pinned exactly in `web/package-lock.json` (Node 24, per `engines`).

## Build and check

Two builds come out of this directory. Without an environment variable it is the demo export the loopback relay serves:

```sh
npm --prefix web ci
NEXT_TELEMETRY_DISABLED=1 npm --prefix web run build   # writes web/out, served at / by the demo
npm --prefix web run check                              # eslint . && tsc --noEmit
```

Or from `web/`: `npm ci`, `npm run build`, `npm run check`.

The build is deterministic: `generateBuildId` is a constant, so two builds of the same source produce byte-identical
`out/` trees (verified by hashing both). `next build` fails on a type error; it is not configured to ignore one.

## Packaged build

`NEXT_WORKSPACE_REVISION` switches the export to the versioned format used by signed workspace artifacts. It must be the full commit SHA of the checkout being built:

```sh
NEXT_WORKSPACE_REVISION=$(git rev-parse HEAD) CI=1 NEXT_TELEMETRY_DISABLED=1 npm --prefix web run build
node tools/workspace-artifact.mjs build "$(git rev-parse HEAD)" --next web/out
```

What changes, and why:

- No `basePath`. The demo's build uses `/next-workspace/` only as its static asset namespace; the workspace page is at `/` in both builds.
- `assetPrefix` is `/workspace-next/<revision>`, so the asset URLs, including chunk references in the inline flight payload,
  carry the commit they were built from. `next build` emits those paths directly.
- The build ID is the revision, so a page reports the commit it came from instead of a constant both builds could share.

`scripts/check-static-export.mjs` reads the same variable and checks the matching contract: every local reference under
`/workspace-next/<revision>/`, no bare `/_next/` path, no `/next-workspace/` path anywhere in `index.html` (the inline
flight payload included), and no other revision. It also refuses inline CSS and remote assets in both modes, as before.
A packaged build is deterministic too: two builds of one revision produce byte-identical `out/` trees.

Two notes for anyone editing this package:

- Tailwind v4 discovers utility classes by scanning source files for candidate words, comments included. `app/globals.css`
  names the directories it scans (`app`, `components`, `features`, `lib`) and turns automatic detection off, because the default
 - every file under `web/` - let a sentence in `next.config.ts` or this README add a utility class to the exported CSS.
- The export also writes RSC payloads (`index.txt`, `__next._full.txt`) and a `404.html`. A signed artifact carries only
  `index.html` plus the typed `.js`/`.css` files under `_next/static/`, so a client-side navigation or a prefetch would
  request a `.txt` the artifact does not serve. Workspace tabs never use the client router. The relay still owns
  `/api/*`, `/logout`, `/desktop/` and the same-origin Markdown vendor script.

## Workspace parity

| Area | Next workspace |
| --- | --- |
| Shell | Sidebar tabs, signed-in account, sign-out, and the legacy Dark and Solarized theme preferences. |
| Chat | History and refresh, Ctrl/⌘+Enter, pasted images, live output and tool details, Markdown, model profile and usage, and durable Task notices that open their Task. Status checks read the original turn without submitting it again. |
| Conversations | Every retained conversation of the signed-in owner's agent: Telegram and Discord DMs, shared rooms it took part in, and peer notes with other agents - newest first, one read-only transcript per selection. No composer, no attachments. A Chat turn's related work session opens its transcript here too, but work sessions are never listed. |
| Tasks and Inbox | Active Tasks, a compact and searchable History, progress and cancellation, notes, questions and reports. Inbox items can open their Task. The rail carries running/paused and open question/report counts, and the Inbox is a queue beside a reading pane: one list of what is waiting, oldest first, the selected item read in full, and the rows already resolved collapsed below it. |
| Dashboard | Draft editing, explicit publish/restore confirmation, revision history, MCP configuration, and the paired-runtimes panel when the worker offers one. |
| Capabilities | Tool, model, Blueprint and skill inventory; Global context editing. |
| Browser | The same owner-scoped desktop when enabled for the agent. |

Chat and Conversations render Markdown with code at the surrounding text size. Mermaid diagrams use the relay’s local Pele
renderer and retain their fenced source as a fallback. A Chat turn still links the work sessions it delegated: the link
opens that transcript inside Conversations, where work sessions are shown but never listed. In Chat and a running Task’s
**Execution** section, the live tool row shows elapsed time and the last two available output lines. Expand it to see the
current tool round, then open a tool to inspect its retained details. Finished tool lists start collapsed, including in a
Task’s **Details** transcript, which also shows tool images and model usage.

A settled Chat turn shows its own input and output tokens on its status line, beside its call count and time: the worker
reads that aggregate from the turn’s ledger once, when the turn settles, and keeps the pair on the row, so a reload draws
the same totals from the history it already loads - no per-turn ledger request, and no disclosure to open. A turn whose
worker recorded no aggregate shows no count rather than a zero, and a reported zero keeps its digits.

Tasks History scans the way the tool list does: one line per Task — the status mark, the title, and the state word with the
Blueprint and the date it last changed — collapsed by default, with the ledger’s meta lines and a **View task** control
behind the row’s own `<details>` disclosure. `<summary>` is the disclosure’s control, so Enter and Space work because the
browser implements them. Opening a row reads nothing: a Task’s detailed transcript still loads only when **Details** is
clicked in its detail view. A narrow width keeps the status word and truncates the title rather than wrapping the row.

Task rows, live tool rounds and settled tool cards share one status mark (`components/status-cue.tsx`, mapped in
`lib/status.ts`): a green check for a recorded success, a red cross for a failure, a grey cross for a cancelled or skipped
tool, a pulsing orange hollow ring while something runs, and three distinct grey shapes for queued, waiting and unknown. A
missing or unrecognized status renders the unknown mark, never a success. Each mark carries its label as an image for
screen readers instead of leaving the state to colour alone, and the pulse lives inside `prefers-reduced-motion:
no-preference`, so a reader who asked for reduced motion keeps the ring and loses only the animation.

### Sidebar counts and the Inbox queue

The rail's Tasks tab shows how many Tasks are running and how many are paused, and the Inbox tab shows how many questions
and reports are open. Three rules shape that:

- **Aggregates, not pages.** The badges read one route, `GET /api/workspace/counts`, which the pod answers from its own
  ledger and question store (`src/task-store.mjs` `counts`/`openItemCounts`, `src/inbox-store.mjs` `openCount`). Both lists
  the workspace also renders are bounded, so a length of one of them would quietly present a page as a total.
- **Running and paused are disjoint.** `running` is actively running work; `paused` is a Task waiting for the owner plus a
  running Task the ledger recorded a block for. Queued and scheduled work is neither, and a blocked Task is not counted
  twice.
- **Unknown is not zero.** A relay without work sessions answers 404, an unreachable pod 503, and an answer that does not
  parse is dropped by `features/workspace/counts.ts`. In all three cases the rail draws no chip, keeps the counts it last
  read, and makes no claim. A real zero keeps its chip.

One reader in the shell serves every badge. The [worker-owned event stream](../docs/workspace-events.md) tells the
visible tab when to re-read counts; the tab uses bounded polling only when the stream is unavailable. Panels ask for a
read after a receipt rather than editing a number locally.

The Inbox is a **queue** and a **reading pane** (`features/inbox/reader.tsx`). The queue is one list - this owner's Chat
questions mixed with the questions and reports a Task opened - ordered oldest first, because waiting time is the reason to
act; the row's kind is a chip, and the rows already resolved (a Chat question the question store answered or declined) sit
in a group that starts collapsed:

- the oldest waiting row is what the queue selects on its own, and `aria-current` marks the selection;
- selecting a row reads exactly that item's body, and nothing else; selecting a row issues no list read at all;
- narrower than 48rem the Inbox is two screens of the same component: the full-width queue, and the reader with a leading
  **← Queue** that restores the queue's scroll position and the row's focus;
- a draft is held by the panel, keyed by row, so a re-read keeps it; the draft of an answered row is retired with it;
- ordering uses the timestamp the pod records (a Chat question now projects `createdAt` too, `src/inbox-store.mjs`). A row
  from a pod that predates it sorts after the dated rows and shows no date at all - the panel never invents one.

A report's reading pane is the report itself (`features/review/ReviewSurface.tsx`, shared with the Task detail): a `+`
control per commentable block sits in a rail beside the inert body, positioned from the blocks' own rectangles and never
inside the rendered HTML. A comment covers the selected passage (or the whole block, or several sibling blocks of one list)
and is anchored to the block's place in the report's own block tree plus a hash of its text - never to a line on screen, so
wrapping, resizing and a phone viewport cannot move it. Comments are drafts: **Submit review** sends them as the one
`{ answer }` the item route already carries, as numbered `Notes on this report:` lines; an empty review is not sendable and
**Decline** is the only decline.

A Task item shows a short title. Opening it reads its plain-text or Markdown body from
`GET /api/agent-workspace/v2/inbox/{taskId}/body?item={itemId}`. The workspace renders Mermaid and draws each local image
snapshot from `…/assets/{assetId}?item={itemId}` onto a canvas. It never follows links or loads Task-supplied URLs.
Report drafts can include a general note and comments on passages, whole list items and whole pictures or diagrams. Inbox
and Task Detail share both the surface and the draft; **Submit review** returns one answer. See
[Write an Inbox item](../docs/tasks/tools.md#write-an-inbox-item).

## Sign-in expiry

Every panel's request goes through one transport, `lib/workspace-api.ts`, written for the deployment Manolo is usually
behind: `webProxyAuthHeader` with an authenticating gateway (the Helm value's own example is Envoy Gateway with Google
OIDC). When that gateway's session ends it answers an ordinary request with a redirect to the identity provider instead of
forwarding it, and for a `fetch` that is not a `401` — it is a response the client has to be able to read. The transport
sends `redirect: "manual"`, so the challenge arrives as the Fetch standard's opaque redirect: a `Response` with no status,
headers or URL. It is reported as an ended sign-in and never followed, read or replayed, which is what a `redirect:
"error"` request cannot do — it turns the same redirect into the `TypeError` a dead connection produces, and that is how
the workspace used to keep an authenticated-looking shell while every read and submit failed.

- **One transition per page.** The first challenge, or the relay's own `401`, latches the tab. From then on no request
  leaves the browser, so a poll cannot flood the gateway with challenges and a slower success cannot flip the shell back to
  “signed in” while everything else is dead. Loading the page again starts a new tab state.
- **The prompt belongs to the shell.** A bar over the workspace says the sign-in expired, the rail stops claiming “Signed in
  as”, and the composer's Send is disabled. Its one control reloads this page — the hard refresh that already worked, and
  the only entry that re-runs a gateway's own sign-in. Nothing in the client reads a destination out of a response.
- **One cause, one wording.** `401`/`403` stay the relay's own refusal, `503` stays an unreachable worker, and a `TypeError`
  or a timeout stays the request's own failure; only a challenge (or the relay's `401`) is an ended sign-in. `failureMessage`
  and `requestVerdict` in `lib/workspace-api.ts` are what every panel words its failure with.
- **Nothing is replayed.** A Chat submit interrupted by an expiry keeps its turn ID and the owner's text in the pending
  record, says so on the turn, and never sends again on its own: **Check status** reads that ID, and the reload that follows
  signing in puts the text back in the composer with “The last submission was not found in history. Review before retrying.”
  A `401` from the relay is different — the relay answered about that turn, so it does not exist and the text comes straight
  back.

`web/lib/workspace-api.test.mjs` covers this against a modelled gateway (`fixtures/workspace-gateway.mjs`); the relay's half
— `401` JSON and never a redirect on an API path — is asserted against the real relay in `test/next-workspace.test.mjs`.

## Content-Security-Policy

The relay sends `default-src 'none'; script-src 'self'; style-src 'self'; ...` for HTML. Next emits the Turbopack chunk
bootstrap and the RSC flight payload as inline `<script>` elements; the relay pins exactly those with `sha256` hashes in
`script-src` (see `src/relay-next-workspace.mjs`), so the export keeps Next's own output instead of rewriting it. This
package is responsible for the other two directives:

1. **No inline CSS.** The export uses Tailwind classes only. `scripts/check-static-export.mjs` runs after `next build` and
   fails it if any exported HTML file carries a `style` attribute or a `<style>` element, so `style-src 'self'` keeps
   holding as components change. AI Elements' `Conversation` is trimmed (below) specifically because its upstream scroll
   primitive renders inline `height`/`width`/`scrollbar-gutter`. The App Router does insert one runtime node,
   `<next-route-announcer style="position: absolute">`; React applies that through the CSSOM, which `style-src 'self'`
   permits (verified: no `securitypolicyviolation` on the page, and the relay's browser test sees no security entry), and
   `app/globals.css` repeats the rule so the element stays out of flow if a browser drops the attribute.
2. **No remote assets.** The check also fails on any `http(s)` `src`/`href`. For the two tags that load something the
   relay has to serve (`<script src>` and every `<link href>`), it fails on any local reference outside the build's asset
   namespace (`/next-workspace` for the demo or `/workspace-next/<revision>/` for a packaged build), and on a `_next/static`
   reference the export does not contain. `index.html` must load at least one `_next/static/*.js` script in that namespace:
   counting prefixed references alone would pass a build whose scripts were all removed. The only requests a load makes are same-origin: the exported JS/CSS and `/api/session` (verified over the
   Chrome DevTools Protocol). Production chunks contain no `eval(` or `new Function(`.

`app/not-found.tsx` exists because Next's built-in 404 template is inline-styled; the custom page uses the same Tailwind
tokens, so `out/404.html` also passes the demo CSP check. The check covers all demo HTML and the packaged `index.html`.

## Vendored components

- `components/ui/button.tsx`, `components/ui/textarea.tsx` — the shadcn/ui registry sources (`new-york-v4` style) for
  `ui/button` and `ui/textarea`. Unchanged apart from the CLI's standard rewrite of the registry's placeholder `cn` import
  to `@/lib/utils`.
- `components/ai-elements/conversation.tsx` — [AI Elements `conversation`](https://registry.ai-sdk.dev/conversation.json)
  (Apache-2.0, Copyright Vercel, Inc.). **Trimmed:** upstream `use-stick-to-bottom` renders inline styles the CSP refuses.
  A CSS scroller starts at the latest end while preserving chronological DOM order.
- `components/ai-elements/message.tsx` — [AI Elements `message`](https://registry.ai-sdk.dev/message.json) (Apache-2.0,
  Copyright Vercel, Inc.). `Message`, `MessageContent` and `MessageResponse` keep the upstream markup and classes.
  **Trimmed:** the AI SDK types and `Streamdown` markdown renderer are removed (Streamdown pulls client-side rendering
  assets the relay does not serve); `MessageResponse` renders the turn's text verbatim with whitespace preserved. Branch,
  action, attachment and tooltip parts are omitted because this screen does not use them.

Each vendored file carries this attribution in a header comment, and the licence texts are in this directory:

- `LICENSE-AI-ELEMENTS` — the full Apache License 2.0 text that §4(a) requires, covering
  `components/ai-elements/conversation.tsx` and `components/ai-elements/message.tsx` (Copyright 2023 Vercel, Inc.).
  `vercel/ai-elements` ships no `NOTICE` file at its root or in `packages/`, so §4(d) has no upstream attribution to
  reproduce; the copyright line is kept in each file header.
- `LICENSE-SHADCN-UI` — the MIT licence of `shadcn-ui/ui` (Copyright (c) 2023 shadcn), checked separately because the
  shadcn registry is MIT and AI Elements is Apache-2.0. It covers `components/ui/button.tsx` and
  `components/ui/textarea.tsx`; the MIT notice is reproduced in full because the MIT terms require it alongside the
  copies of those components.

## Serving and updates

This package produces `out/`. The relay owns the page routes, MIME types, CSP, and `/workspace-next/<revision>/` routes for packaged assets. See [workspace UI updates](../docs/workspace-updates.md) for the production image baseline, signed hot previews, rollback, and release promotion.
