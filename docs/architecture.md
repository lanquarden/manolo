# Architecture and source map

The **relay** authenticates owners, routes each transport to its configured
agent, serves the workspace shell, and keeps durable messaging queues. It signs
turn admission; workers get only the public verification keys. A worker also
checks its configured set of principals.

Each **worker** owns its Pi Durable conversations, web turn history, dashboard,
Task ledger, and workspace on its own volume. A restart on the same volume
reopens conversations and resumes unfinished runs. Worker submissions are
deduplicated by turn ID; interrupted side-effecting tools are not replayed.
See the [messaging guide](messaging.md) for outbound delivery limits.
An optional [private plan preview](plans.md#worker-preview-read-only) checks an admitted browser turn
against the worker's local grant and active catalog. The [owner API](plans.md#owner-api-for-private-offers)
uses that preview to sign `plan.offer` for storage on the same worker. The relay stores no proposal state.
A [Conversation proposal](plans.md#propose-from-a-conversation) instead uses the worker's own placed
input and ledger, with no HTTP save or model signing authority.
Neither saving nor reviewing an offer authorizes execution. Only an explicit owner decision on that
revision lets the relay sign `plan.file` or `plan.decline`. The worker rechecks the offer and records
the receipt in the same transaction as any local Tasks.

## Shared Board readers

The relay can read Board-native tasks for a signed-in browser owner without asking a worker.
This does not read the [activity mirror](board-projection.md), enable dispatch or grant another
owner's workspace access. Omit `sharedBoards` (the default) to disable it. Example entry for the
JSON file named by `MANOLO_RELAY_CONFIG`, assuming `grace` is already in `owners`:

```json
{
  "sharedBoards": {
    "team": {
      "url": "https://board.example/api/board",
      "channel": "private/plan",
      "blueprints": ["impl", "review"],
      "actors": { "pilot:user:ada+impl": "implementer" },
      "readers": {
        "grace": { "principal": "pilot:user:grace", "tokenEnv": "GRACE_BOARD_TOKEN" }
      }
    }
  }
}
```

Use a trusted canonical HTTPS base (no trailing slash; HTTP only on loopback IPs) and one exact
channel. Bind each person to their own Board identity. Use a distinct token per entry, 32–256
non-space printable ASCII characters, supplied only to the relay. Give the token only the intended
read access. Never reuse the mirror writer or a worker credential. The same principal at a Board
origin cannot serve two owners. Board names, channel segments, public Blueprint names and actor
aliases match `[a-z][a-z0-9_-]{0,62}`. Use empty arrays or maps to publish no names.
Remove the binding and restart the relay to remove discovery; revoke access on the Board itself.

`GET /api/session` advertises only the owner's configured aliases. For every
`GET /api/shared/:board/tasks` (optional exact `blueprint`, `state` and decimal `after`) or
`GET /api/shared/:board/tasks/:id`, [the reader](../src/board-reader.mjs) checks `/me` for the
exact person, matching actor, no profile and only the channel read grant. Both requests use
`x-board-can: <channel>=read`, no redirects, a combined 2.5 s deadline and at most 1 MiB per
decoded response. Board must enforce authorization on the resource too. The relay rechecks the
web session before returning a successful read.

[The projection](../src/shared-board.mjs) accepts only matching, undeleted task roots and constructs
closed cards for the [Shared view](workspace.md#inspect-shared-work). Completed results other than
`approved`, `changes_requested`, `passed` and `rejected` are suppressed. No upstream text, thread,
token or raw identity is forwarded. Denial (403), unavailable root (404) and upstream failure (503)
are not empty lists. The reader rejects mismatched filtered rows, including a lapsed claim
returned as `claimed` by a `ready` query. Use the unfiltered list to inspect stored state.
Only the number of dependencies and two reported hold kinds (`execution-hold` and
`awaiting-decision`) can appear, never the upstream IDs or reasons.

### Optional worker evidence

Only the [isolated pilot](../pilots/board/README.md#contributor-inspection) publishes signed results.
The relay has no write, signing or scheduling path. Without a trusted publisher, omit
`verification` from the Board entry. To understand the format, the following is the **shape**
inside the example `team` entry above, not usable keys:

```json
{
  "verification": {
    "instance": "<64 lowercase hex characters>",
    "publishers": [{
      "actor": "implementer",
      "agent": "ada",
      "publicKey": "<Ed25519 public JWK x>",
      "pins": [{ "blueprint": "impl", "profile": "standard", "model": "pilot-model" }]
    }]
  }
}
```

Generate a fresh 32-byte instance identifier per Board dataset; retain it across restarts and
replace it if IDs can be reused. Trust only a dedicated, independently authenticated worker public
key (canonical unpadded base64url), never an admission, UI signing or Board key. Map each assigned
actor alias once; only allow public names and exact Blueprint/profile/model combinations.
Removing the key or a combination and restarting removes verification on the next read, including
for old outcomes. It does not revoke the reader's underlying Board access.

[Verification](../src/board-outcome.mjs) binds the Board instance and alias, channel, root ID,
claim epoch, raw assignee and exact signed result. Only a completed root, no current claim,
and the matching configured publisher can yield `verified`. The two revisions are the worker's
[catalog and sealed snapshot](tasks/blueprints.md#pinning-and-revision), not the editable label.
The relay checks attribution and policy; it doesn't rerun the worker's checks. Missing, malformed,
off-policy or invalid proofs expose neither a signed result nor a fallback code. Legacy plain codes
remain separate reports. Neither kind of evidence admits work, proves consent or opens a trace.

## Inter-agent inbox

`send_inbox` delivers text along explicitly enabled directed edges in
`relayConfig.inbox`. The relay derives the sender from the worker credential.
The recipient's owner can read the note; receipt doesn't start a worker turn,
open tools, or send an automatic reply. The chart's sample edge is
`primary → canary`. This is separate from a [Task's Inbox item](tasks/README.md#use-tasks).

## Where to extend it

| Area | Source |
| --- | --- |
| Routing, durable delivery, reply correlation | [relay.mjs](../src/relay.mjs), [relay-store.mjs](../src/relay-store.mjs) |
| Telegram and Discord transport adapters | [telegram.mjs](../src/telegram.mjs), [discord.mjs](../src/discord.mjs) |
| Telegram attachments: file id, bounds, sniff, chunks, workspace write | [telegram-image.mjs](../src/telegram-image.mjs), [telegram-document.mjs](../src/telegram-document.mjs) |
| Durable conversations and dashboard revisions | [worker.mjs](../src/worker.mjs), [dashboard.mjs](../src/dashboard.mjs) |
| The Conversation context cut | [conversation-context.mjs](../src/conversation-context.mjs), [conversation-context-extension.mjs](../src/conversation-context-extension.mjs), [notes](conversation-context.md) |
| Prompt evidence: per-layer hashes of the composed request, linked to its generation and pinned model, each request's budget, plus each attempt's refusal or provider dispatch | [prompt-evidence.mjs](../src/prompt-evidence.mjs), [notes](prompt-evidence.md) |
| Prompt composition: the ordered instruction layers of a Conversation, a room and a Task child | [prompt-composition.mjs](../src/prompt-composition.mjs), [task-tools.mjs](../src/task-tools.mjs) |
| Prompt budget: the window, reserve, promised history, instructions, tools and trim target of each composition, reported offline | [prompt-budget.mjs](../src/prompt-budget.mjs), [check](../scripts/check-prompt-budget.mjs), [fixtures](../fixtures/prompt-budget/compositions.mjs) |
| Shared Chromium | [browser-proxy.mjs](../src/browser-proxy.mjs), [browser-tools.mjs](../src/browser-tools.mjs) |
| MCP file, registry, and OAuth | [mcp-config.mjs](../src/mcp-config.mjs), [mcp.mjs](../src/mcp.mjs), [mcp-oauth.mjs](../src/mcp-oauth.mjs) |
| pi-env workspace targets | [remote-env.mjs](../src/remote-env.mjs) |
| Task scheduler, ledger, and tools | [Task orchestration](tasks/README.md#what-ships) |

Transport adapters must preserve the authenticated sender, conversation ID,
and reply route. A bridge that collapses all senders into one account can't
support per-person routes. Telegram and Discord do not need a bridge.

## Design notes

These describe decisions, migrations, and deferred work, not configuration steps.

- [Relay and worker split](relay-split.md) — authority, state ownership, and rollout slices.
- [Task ledger migration](s2-task-ledger.md) and [test classification](s2-test-classification.md).
- [Task glossary](../GLOSSARY.md) and [checked lifecycle models](tasks/README.md#checked-models).
