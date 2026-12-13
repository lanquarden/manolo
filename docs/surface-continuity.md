# Cross-surface conversational continuity

Manolo keeps conversational continuity across surfaces (`web`, `telegram`, `discord`, `whatsapp`) bounded, explicit,
and strictly isolated per principal.

> **Implementation status:** `linkIdentity`, `revokeIdentityLink`, `markDeleted`, and `POST /v1/notify`
> `correlation` intake currently ship as store and relay intake APIs (`src/surface-continuity.mjs`, `src/relay.mjs`).
> There is no `relay.json`/Helm config, CLI/UI/HTTP link-management surface, or worker-side notification emitter wired
> yet. WhatsApp is included in the `CONTINUITY_SURFACES` contract (`src/surface-continuity.mjs`) and verified via a
> contract fixture in [`test/surface-continuity.test.mjs`](../test/surface-continuity.test.mjs), and is **not** a
> shipped live relay transport adapter (`src/principal.mjs` and `src/relay.mjs` ship live Web, Telegram, and Discord
> surfaces).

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

## Retention and budget limits

All bounds are registered in [`scripts/limit-inventory.data.mjs`](../scripts/limit-inventory.data.mjs):

- `MAX_CONTINUITY_AGE_MS` (24 hours): default expiration window for outbound correlations.
- `MAX_CONTINUITY_RECENT_WINDOW_MS` (30 minutes): recency fallback window when reply-to metadata is absent.
- `MAX_CONTINUITY_RECORDS` (500): maximum retained `outbound_correlations` rows.
- `MAX_CONTINUITY_SUMMARY_CHARS` (240): redacted, bounded summary length per correlation row.
- `MAX_CONTINUITY_CONTEXT_CHARS` (600): maximum length of the `formatContinuityContext(resolution)` banner prepended
  before admission signing. Full transcripts are never mirrored across surfaces.

## Room boundary and context-is-not-consent

- **Hard room boundary:** If `isRoom === true` (or `audience === 'room'`), `resolveContinuity(...)` always returns
  `{ status: 'none', reason: 'room_boundary', contextOnly: true, grantsConsent: false }`. Shared rooms never inherit
  private cross-surface context.
- **Context is never consent:** Every continuity resolution carries `contextOnly: true` and `grantsConsent: false`. A
  correlated reply on Telegram, Discord, or WhatsApp provides reference context only and never grants approval for an
  Inbox decision or Task plan.
