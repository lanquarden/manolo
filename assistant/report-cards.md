# Today report cards

## What changed

**Before**, a report on a synthetic train comparison showed literal asterisks; even after opening *Read report* the evidence was a block of text. The original task session was a separate destination. **Now** the same card shows the outcome, two timings, a weekday caveat, `times.csv` and the next step. *Full session response* reads the rest without leaving Today. *Open in Coding* still opens the task's own workspace, not the coordinator or a message permalink.

| Before · 390 px | After · 390 px |
| --- | --- |
| ![Original expanded train report](examples/report-before.png) | ![Updated card with final answer expanded](examples/report-390.png) |

[Desktop card at 1280 px](examples/report-1280.png). These are cropped Playwright screenshots from a disposable Roam server, with the same scripted report on `b118fcf` and this change. The synthetic final answer deliberately contains an unsafe link, an image and a 7,200-character code line. The image is not fetched, the unsafe label stays text and the code scrolls inside the card.

## Self-contained results · assistant 0.15.1

The [report writing guidance](reports.md) asks for the conclusion, the deciding facts and any important limits **before** the owner expands the session. This updated scripted example shows how much time the direct train saves, not just which train to take. The browser test checks the card independently of the final answer and then replaces it with a blocker. It tests the presentation of supplied text, not live model compliance.

![Today comparison before opening the session response](examples/report-overview.png)

## Comparison and sources

Read the public source archive of `infinitary-labs/infinitary-apps` at the [research pin](../docs/research/sources-2026-12-24.md), not the older fork cited in some guides. No app login, running Infinitary client, private cards, user study or assessment of its current release.

- [Cards and decisions](https://github.com/infinitary-labs/infinitary-apps/blob/6fdfc1cc6c8cdb2b5a0f36083b5189f0283cc499/docs-site/src/content/docs/cards-and-decisions.md): one answer, finding or decision with evidence. Stack navigation preserves the card being read; the list gives an overview. Task keys open the task. Today is an attention list with inline report reading, not a second stack.
- [ResponseCard.tsx](https://github.com/infinitary-labs/infinitary-apps/blob/6fdfc1cc6c8cdb2b5a0f36083b5189f0283cc499/src/renderer/src/design/cards/ResponseCard.tsx) separates scrollable content from app-owned action and footer slots. [cardBodyMarkup.ts](https://github.com/infinitary-labs/infinitary-apps/blob/6fdfc1cc6c8cdb2b5a0f36083b5189f0283cc499/src/shared/cardBodyMarkup.ts) distinguishes authored documents from legacy escaped paragraphs with linked URLs and supports revision marks. That helper alone does not establish sandbox security. Manolo uses only inert Markdown with host-owned controls, not authored HTML or a frame.
- Integrated with the [follow-up work](https://github.com/lanquarden/manolo/pull/248) and [Today lifecycle changes](https://github.com/lanquarden/manolo/pull/249). The existing supervisor still owns posture and outstanding blockers. This adds no card queue, feedback or approval path. The report browser fixture runs separately from the handoff journey.

## Where information goes

1. `orchestration-server.ts` instructs the agent; `reports-worker.ts` exposes a declaration, **not an automatic summary of the final message**. Usually the agent writes that message after reporting. The one-line summary (2,000 characters) and detail (4,000) are selected by the agent. `reports-server.ts` checks and trims them; oversize submissions are rejected, not silently clipped. Outcome and optional evidence, caveats, artifacts and next action are authoring guidance, not inferred fields. Missing facts cannot be recovered from prose that was never provided.
2. `ledger.ts` appends events; the first receipt wins for each owner/run/report ID. Only `lastReport` is projected on a task; older reports are in the timeline. `supervision.ts` and `ledger.supervisor` select attention by host facts and declarations, not prose. Today shows at most four; waiting feedback has its own surface. Recent reports sorts the latest report within the newest 50 task records, **not** the latest 50 reports. Coordinator status receives summaries for up to 20 priority records, not details or expanded answers.
3. `tracking.tsx` already received both text fields. Its former paragraphs preserved whitespace but hid details behind a disclosure and did not interpret Markdown. `report-view.tsx` shares the new renderer with task details and timeline. It maps Roam's Elanor parse tree to React elements; no HTML injection, images, forms or interactive checkboxes. Only HTTP(S) links without credentials open, with no opener or referrer. Addresses are not endorsements. Simple emphasis pairs left literal by the pinned lexer are handled in text nodes only; complex nesting and escaped delimiters may not round-trip. No attachment bytes or file access.
4. New reports may store two numeric entry IDs from the worker's root conversation: the preceding input and the reporting assistant tool step. They are not model arguments. Replay never moves an existing binding. `Supervision.response` accepts a run ID, report ID and task revision, never an arbitrary session. The signed-in owner lookup is checked before and after the asynchronous read. `response.ts` checks the private session and original parent, and uses the caller's `AgentConversation` read grant for `ROOT_MAIN`. It returns only final assistant text after the pinned step of the owner's input; it never falls forward across another input, error, reset or compaction. System entries and tool results are skipped; thinking, intermediate commentary and tool calls are never projected. No transcript is stored in the ledger. An agent could still quote sensitive information in its own user-facing prose.
5. Expansion can bring the session worker online but sends no prompt. It rechecks about every five seconds while visible; revocation is not instantaneous. Closing or changing revision discards the expansion. Legacy or unreported turns, ambiguous boundaries, missing access, a still-running turn, windows over 100 entries or answers over 100,000 UTF-16 units can leave no linked response. Use Coding rather than guessing by timestamp. Existing owner-authored records and submitted report text remain ledger data independent of transcript access. Version 3 report and supervision RPCs require matching facets; no migration of old report events or live reload was tested.

## Reproduce offline

Run `mise exec -- node --test assistant/{dispatch,reports,response}.spec.mjs` and `mise exec -- node assistant/reports.browser.mjs` with a private writable `TMPDIR` and Chromium available. Set `MANOLO_REPORT_SHOT` to a path prefix for the collapsed overview and two expanded card images. The fixture uses a real session and scripted model, not an external provider. Screens are Chromium viewport sizes, not physical devices or other browsers.
