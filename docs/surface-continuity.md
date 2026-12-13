# Cross-surface conversational continuity

Manolo keeps conversational continuity across surfaces (`web`, `telegram`, `discord`, `whatsapp`) bounded, explicit,
and strictly isolated per principal.

> **Implementation status:** `linkIdentity`, `revokeIdentityLink`, `markDeleted`, `POST /v1/notify` `correlation` intake
> and the visible delivery reference currently ship as store and relay APIs (`src/surface-continuity.mjs`,
> `src/relay.mjs`). There is no `relay.json`/Helm config, CLI/UI/HTTP link-management surface, or worker-side notification
> emitter wired yet. WhatsApp is included in the `CONTINUITY_SURFACES` contract (`src/surface-continuity.mjs`) and
> verified via a contract fixture in [`test/surface-continuity.test.mjs`](../test/surface-continuity.test.mjs), and is
> **not** a shipped live relay transport adapter (`src/principal.mjs` and `src/relay.mjs` ship live Web, Telegram, and
> Discord surfaces).

## Explicit verified identity links

Cross-surface correlation is stored in the `identity_links` table (`src/surface-continuity.mjs`):

- `linkIdentity({ personId, agent, principal, surface, verifiedAt, verifiedBy })` explicitly binds a verified personal
  principal (such as browser owner `alice`, `telegram:1001`, `discord:2002`, or `whatsapp:3003`) to one `personId` on one
  `agent`. Every link and relink increments that row's `generation`, which is what makes a later authorization
  distinguishable from the one a pinned reference was resolved under.
- `revokeIdentityLink({ personId, agent, principal, revokedAt })` sets `revoked_at` and **immediately** invalidates
  cross-surface resolution, including for outbound notifications recorded before revocation.
- **No heuristic linking:** Manolo never infers ownership from matching bare IDs (for example `1001` vs
  `telegram:1001` or `alice` vs `discord:alice`), display names, shared rooms, or sharing an agent.
- **Principal isolation preserved:** Messaging turns always stay filed under `transportPrincipal(transport, userId)`
  (`src/principal.mjs`). The relay never swaps `owner` to the linked browser owner.

## Outbound correlation and reply-to precedence

When an agent sends a DM notification via `POST /v1/notify` with optional `correlation` metadata
(`{ ownerPrincipal, workKind, workId, conversationRef?, title, summary? }`):

1. The relay validates `correlation` against strict allowlists and rejects any room destination (`room === true`) carrying
   private work correlation.
2. When the transport adapter (`src/telegram.mjs` or `src/discord.mjs`) returns `{ messageId }`, the relay idempotently
   records `(surface, chat_id, message_id)` in `outbound_correlations` and stores `outbound_message_id` on the relay job.
3. On an inbound DM turn, `resolveContinuity(...)` resolves references in strict order:
   1. **Direct reply-to first (`replyToMessageId`):** Looks up `(surface, chatId, replyToMessageId)`. If the link is
      missing or revoked it returns `{ status: 'unavailable', reason: 'unlinked_or_revoked' }`; if deleted via
      `markDeleted({ workId })` it returns `{ status: 'unavailable', reason: 'deleted' }`; if `now > expires_at` it
      returns `{ status: 'unavailable', reason: 'expired' }`. Otherwise it resolves with `matchedBy: 'reply_to'`,
      which **always wins over recency**, even after intervening unrelated messages or relay restarts.
   2. **Bounded recent context (when `replyToMessageId` is absent):** Considers only DM entries (`audience = 'dm'`)
      for active linked principals within `MAX_CONTINUITY_RECENT_WINDOW_MS` (30 minutes), non-deleted and non-expired.
      - Exactly 1 distinct recent work reference on a follow-up message -> `{ status: 'resolved', matchedBy: 'recent' }`.
      - More than 1 distinct recent work reference -> `{ status: 'ambiguous', reason: 'multiple_recent_references', candidates }`,
        prompting clarification instead of guessing. The `candidates` are what the store considered, not what anyone is
        told: the banner sent to the agent names no candidate and no work id, so a replayed attempt cannot disclose
        private work the turn never resolved.
      - Zero valid recent references -> `{ status: 'none', reason: 'no_reference' }` (or `'expired'` if only expired
        entries exist).

## What the user sees

A resolved reference is not only a hidden prompt line. When a DM turn resolves, the relay pins the resolution on that
job (`telegram_jobs` / `discord_jobs`): `continuity_prompt` is the exact banner the worker was sent, and
`continuity_reference` is the immutable identity the delivery re-check is bound to - the recorded correlation row
(`surface`, `chat_id`, `message_id`), the principals, the person, and the generation of each identity link. The answer
delivered back to the same DM begins with one plain line:

```
Re: task task-web-1 "Fix billing webhook" (web; matched by your reply; context only, not approval)

<the agent's answer>
```

- **Bound to one row, not to an id.** `recheckReference(...)` reads that exact row by its `(surface, chat_id,
  message_id)` key and requires the same work kind and id, the same owner principal and the same inbound principal. A
  later notification that reuses the work id is a different row and **never** stands in for the pinned one, and deleting
  the original keeps the pin closed even if a replacement row for that id is live.
- **Bound to a link generation.** `identity_links.generation` increments on every link and relink. The pin records the
  generation of both the inbound and the owner link, so revoking a link, re-linking the same person and re-linking a
  different person all fail closed; a reference resolved without a cross-surface link is only ever shown to the same
  principal that owns the work.
- **Shown, then re-checked, and withheld when the context is gone.** The line is composed at delivery, not at submission,
  so it survives a relay restart and a queue retry: re-delivering the same answer renders the same single line. A
  revocation, relink, deletion or expiry between the question and the delivery does not merely drop the line - the whole
  answer was produced under context this principal may no longer be given, so it is withheld and one generic reply goes
  out instead (`CONTINUITY_CONTEXT_LOST_TEXT`), which names no work, no title and no reason. A turn that resolved nothing
  has no context to lose and is delivered as the agent wrote it. A `recent` line also stops being shown once the
  correlation leaves `MAX_CONTINUITY_RECENT_WINDOW_MS`, so a long-delayed delivery cannot revive context the store no
  longer treats as recent.
- **Plain, never someone else's markup.** The title comes from agent-supplied `correlation.title` and is reduced to plain
  text before it is shown: control characters, invisible joiners, URLs and every character that starts formatting, a
  mention or a link on Telegram, Discord or WhatsApp are removed. `formatContinuityReference(...)` is a pure function of
  the resolution, bounded by `MAX_CONTINUITY_REFERENCE_CHARS`.
- **The disclaimer wins the budget.** When the id and the title cannot fit beside the trailing
  `context only, not approval`, the line drops the title and then the id - shown whole or not at all, because a clipped
  id names different work - rather than clipping the sentence that says this is context and not approval.
- **Names the work, nothing else.** The line carries no summary, no transcript, no prompt banner and no approval. The
  internal `formatContinuityContext(...)` banner still goes to the agent only.
- **Only where the resolution applied.** Notifications never carry the line (they have no reference), rooms never receive
  it, and an ambiguous turn names nothing because it resolved nothing.

## A submit pins its resolution once

`store.claimContinuity(...)` pins the resolution **before the first admission**, in one conditional `UPDATE` that only
succeeds while the job is unpinned. The banner it sends and the identity it later shows therefore come from the same
claim, and a job that resolved nothing pins that absence explicitly (`{"status":"none"}`).

A submit retried after a lost acknowledgement - the worker admitted the turn but the relay never saw the answer -
reuses the pin verbatim instead of resolving again. It cannot switch to a correlation that arrived in between, and it
re-sends a byte-identical banner so the replay is the same turn the worker may already hold.

That replay is conditional on the pin still standing. The pin is re-checked with `recheckReference(...)` immediately
before **every** admission - after any attachment has been fetched, which is the one await between the claim and the
worker - and again before the answer is delivered. A turn that resolved nothing pins `{"status":"none"}` and is
admitted as written. A resolved pin that no longer re-checks is never resubmitted in an altered form: the turn is not
admitted, no answer derived from it is delivered, and the person receives `CONTINUITY_CONTEXT_LOST_TEXT` instead. Once
the turn is terminal the pin is cleared with the rest of the job.

## Retention and budget limits

All bounds are registered in [`scripts/limit-inventory.data.mjs`](../scripts/limit-inventory.data.mjs):

- `MAX_CONTINUITY_AGE_MS` (24 hours): default expiration window for outbound correlations.
- `MAX_CONTINUITY_RECENT_WINDOW_MS` (30 minutes): recency fallback window when reply-to metadata is absent.
- `MAX_CONTINUITY_RECORDS` (500): maximum retained `outbound_correlations` rows.
- `MAX_CONTINUITY_SUMMARY_CHARS` (240): redacted, bounded summary length per correlation row.
- `MAX_CONTINUITY_CONTEXT_CHARS` (600): maximum length of the `formatContinuityContext(resolution)` banner prepended
  before admission signing. Full transcripts are never mirrored across surfaces.
- `MAX_CONTINUITY_REFERENCE_CHARS` (160): maximum length of the one `formatContinuityReference(resolution)` line the user
  sees before the answer.

## Room boundary and context-is-not-consent

- **Hard room boundary:** If `isRoom === true` (or `audience === 'room'`), `resolveContinuity(...)` always returns
  `{ status: 'none', reason: 'room_boundary', contextOnly: true, grantsConsent: false }`. Shared rooms never inherit
  private cross-surface context, and never receive the visible reference line.
- **Context is never consent:** Every continuity resolution carries `contextOnly: true` and `grantsConsent: false`, and
  the visible line says so. A correlated reply on Telegram, Discord, or WhatsApp provides reference context only and
  never grants approval for an Inbox decision or Task plan.
