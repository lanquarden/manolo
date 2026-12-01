# Next workspace (spike)

A one-screen chat workspace rendered by **Next.js 16.4.6 App Router + TypeScript** and shipped as a **static export**.
The relay serves the demo export at `/next-workspace/`; there is no Next.js production server, no Node process for this page
and no client-side routing.

This package has its own pin file. The repository root's `package.json` and `package-lock.json` are untouched, and every
dependency here is pinned exactly in `web/package-lock.json` (Node 24, per `engines`).

## Build and check

Two builds come out of this directory. Without an environment variable it is the demo export the loopback relay serves:

```sh
npm --prefix web ci
NEXT_TELEMETRY_DISABLED=1 npm --prefix web run build   # writes web/out, served at /next-workspace/
npm --prefix web run check                              # eslint . && tsc --noEmit
```

Or from `web/`: `npm ci`, `npm run build`, `npm run check`.

The build is deterministic: `generateBuildId` is a constant, so two builds of the same source produce byte-identical
`out/` trees (verified by hashing both). `next build` fails on a type error; it is not configured to ignore one.

## Packaged build (signed artifacts)

`NEXT_WORKSPACE_REVISION` switches the export to the one a signed workspace artifact carries. It must be the full commit
SHA of the checkout being built:

```sh
NEXT_WORKSPACE_REVISION=$(git rev-parse HEAD) CI=1 NEXT_TELEMETRY_DISABLED=1 npm --prefix web run build
node tools/workspace-artifact.mjs build "$(git rev-parse HEAD)" --next web/out
```

What changes, and why:

- No `basePath`. A packaged page is not a route on this origin, so a `/next-workspace/` path on it would resolve against
  whichever UI happens to be deployed. The not-found screen therefore links relatively, not to a literal path.
- `assetPrefix` is `/workspace-next/<revision>`, so every chunk, stylesheet and flight-payload URL carries the commit it
  was built from. Nothing is rewritten after the build; `next build` emits those paths itself.
- The build ID is the revision, so a page reports the commit it came from instead of a constant both builds could share.

`scripts/check-static-export.mjs` reads the same variable and checks the matching contract: every local reference under
`/workspace-next/<revision>/`, no bare `/_next/` path, no `/next-workspace/` path anywhere in `index.html` (the inline
flight payload included), and no other revision. It also refuses inline CSS and remote assets in both modes, as before.
A packaged build is deterministic too: two builds of one revision produce byte-identical `out/` trees.

Two notes for anyone editing this package:

- Tailwind v4 discovers utility classes by scanning source files for candidate words, comments included. `app/globals.css`
  names the three directories it scans (`app`, `components`, `lib`) and turns automatic detection off, because the default
 - every file under `web/` - let a sentence in `next.config.ts` or this README add a utility class to the exported CSS.
- The export also writes RSC payloads (`index.txt`, `__next._full.txt`) and a `404.html`. A signed artifact carries only
  `index.html` plus the typed `.js`/`.css` files under `_next/static/`, so a client-side navigation or a prefetch would
  request a `.txt` the artifact does not serve. This screen has one page and no client router, and the packaged page was
  loaded in Chromium with no request outside `/workspace-next/<revision>/` - but adding the client router, a link, or
  `router.refresh()` means packaging those payloads first.

## What the screen does

- `GET /api/session` (same-origin, credentials included) on mount. Until it succeeds the screen shows a loading line;
  the `data-testid="next-workspace-ready"` marker is rendered **only after** the response parses, together with the
  signed-in user and agent names.
- One composer. Submitting `POST /api/turns` with `{ id, text }` and the relay's `X-Manolo-Request: 1` header, then
  polling `GET /api/turns/{id}` until `status` is no longer `pending`, renders `text` (or the worker's failure line).
- The submit has two outcomes, and the screen does not blur them. If the `POST` itself throws (transport error, timeout,
  non-2xx), the turn is **submission-uncertain**: the bubble says Manolo did not confirm the message and that it may or
  may not have been received, and the page does not resend it. If the `POST` answered, the turn is **acknowledged**: a
  later failed or slow status read leaves the bubble saying the message was accepted and only its reply is missing.
  Either way the generated turn ID is kept, and once the screen is not already reading that turn a `Check status`
  button re-reads `GET /api/turns/{id}` once per press; no path re-`POST`s a turn. This spike has no history view and
  restores nothing on reload, so the screen never claims a reload will recover a reply.
- The textarea grows with its content only up to a composer-specific `max-h-40`, then scrolls internally
  (`overflow-y-auto`), so a long message cannot push `Send` off a phone-sized screen. The cap lives in the composer's own
  classes, not in the vendored `ui/textarea`, which keeps the registry's `field-sizing-content` unchanged.
- Enter sends and Shift+Enter inserts a newline. Enter during an IME composition is left to the IME (the handler checks
  `isComposing`, and `keyCode === 229` for Safari's composition-ending keydown), so a half-typed candidate is never
  submitted.
- No history, sessions, tasks, MCP, dashboard or update UI. No AI SDK transport: the two routes are called with `fetch`,
  exactly as the existing workspace calls them.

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
   relay has to serve (`<script src>` and every `<link href>`), it fails on any local reference that is not under
   `/next-workspace`, and on a `_next/static` reference the export does not contain, so a missing `basePath` or a dropped
   chunk fails the build rather than rendering a blank page. `index.html` must additionally load at least one
   `/next-workspace/_next/static/*.js` script: counting prefixed references alone would pass a build whose scripts were
   all removed. The only requests a load makes are same-origin: the exported JS/CSS and `/api/session` (verified over the
   Chrome DevTools Protocol). Production chunks contain no `eval(` or `new Function(`.

`app/not-found.tsx` exists because Next's built-in 404 template is inline-styled; the custom page uses the same Tailwind
tokens, so `out/404.html` also passes the CSP check. The relay only serves `index.html`, but the check covers every HTML
file the build writes.

## Vendored components

- `components/ui/button.tsx`, `components/ui/textarea.tsx` — the shadcn/ui registry sources (`new-york-v4` style) for
  `ui/button` and `ui/textarea`. Unchanged apart from the CLI's standard rewrite of the registry's placeholder `cn` import
  to `@/lib/utils`.
- `components/ai-elements/conversation.tsx` — [AI Elements `conversation`](https://registry.ai-sdk.dev/conversation.json)
  (Apache-2.0, Copyright Vercel, Inc.). The exported names, props, `role="log"` and Tailwind classes are kept. **Trimmed:**
  the upstream `use-stick-to-bottom` dependency is replaced by a local `scrollTop` + `ResizeObserver` hook, because
  `StickToBottom.Content` renders inline layout styles that the CSP refuses.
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

## Not in scope

- Serving: the relay owns the `/next-workspace/` page route, its MIME types and its CSP, and it owns the
  `/workspace-next/<revision>/` asset route for a signed bundle. This package only produces `out/`.
- Promoting: this package does not replace `/` and is not enabled by default. A packaged build reaches Pepijn only as the
  `workspace-next-<sha>` artifact, through `tools/preview-ui --next`; see
  [workspace UI updates](../docs/workspace-updates.md).
