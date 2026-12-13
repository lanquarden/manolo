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
  `agent`.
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
        prompting clarification instead of guessing.
      - Zero valid recent references -> `{ status: 'none', reason: 'no_reference' }` (or `'expired'` if only expired
        entries exist).

## What the user sees

A resolved reference is not only a hidden prompt line. When a DM turn resolves, the relay records the reference's
identity - work kind, work id, and whether it matched `reply_to` or `recent` - on that job
(`telegram_jobs.continuity_reference` / `discord_jobs.continuity_reference`), and the answer delivered back to the same
DM begins with one plain line:

```
Re: task task-web-1 "Fix billing webhook" (web; matched by your reply; context only, not approval)

<the agent's answer>
```

- **Shown, then re-checked.** The line is composed at delivery, not at submission, so it survives a relay restart and a
  queue retry: re-delivering the same answer renders the same single line. Before the line is written, the relay calls
  `recheckReference(...)`, which re-reads the link, the correlation row, its deletion mark and its expiry. A link revoked
  between the question and the delivery yields **no** line; the answer is still delivered exactly as the agent wrote it.
- **Plain, never someone else's markup.** The title comes from agent-supplied `correlation.title` and is reduced to plain
  text before it is shown: control characters, invisible joiners, URLs and every character that starts formatting, a
  mention or a link on Telegram, Discord or WhatsApp are removed. `formatContinuityReference(...)` is a pure function of
  the resolution, bounded by `MAX_CONTINUITY_REFERENCE_CHARS`.
- **Names the work, nothing else.** The line carries no summary, no transcript, no prompt banner and no approval. The
  internal `formatContinuityContext(...)` banner still goes to the agent only.
- **Only where the resolution applied.** Notifications never carry the line (they have no reference), rooms never receive
  it, and an ambiguous turn names nothing because it resolved nothing.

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
