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
