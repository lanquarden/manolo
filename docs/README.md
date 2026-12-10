# Manolo documentation

[Back to the project overview](../README.md)

## Use Manolo

- [Local demo and tests](local-development.md) — run Manolo offline with fixture workers.
- [Web workspace](workspace.md) — sign in, chat, follow tool output, and manage the dashboard.
- [Workspace freshness](workspace-events.md) — how Task, Inbox and counts updates reach a tab: one invalidation stream, and the bounded fallback when it is gone.
- [Tasks](tasks/README.md#use-tasks) — queue durable work and answer questions or review reports in the Inbox.
- [Work sessions](work-sessions.md) — delegate from chat and follow the child transcript.

## Deploy and configure

- [Kubernetes deployment](deployment.md) — images, secrets, canary checks, and pod troubleshooting.
- [Messaging](messaging.md) — Telegram DMs, attachments, and rooms, plus Discord DMs.
- [Worker tools and integrations](worker-tools.md) — shell and file access, Chromium, MCP, and SSH workspace targets.
- [Board Task projection](board-projection.md) — mirror one owner's Task lifecycle to a self-hosted Board, off by default.
- [Global context](global-context.md) — manage an agent's `AGENTS.md` and skills.
- [Conversation context cut](conversation-context.md) — how a large-window Conversation evicts its oldest turns instead of summarising them.
- [Write an Inbox item](tasks/tools.md#write-an-inbox-item) — post a question or report with Markdown, diagrams, and images.
- [Task Blueprints and workspaces](tasks/blueprints.md) — pin instructions, tools, models, and repositories.
- [GitHub policy](tasks/github-policy.md) — allowed destinations and Task branch handoff.

## Develop and maintain

- [Workspace UI updates](workspace-updates.md) — preview a PR, activate a signed build, or promote it.
- [In-place worker updates](worker-updates.md) — stage, activate, and roll back development worker code.
- [Architecture](architecture.md) — component boundaries, source map, and design notes.
- [Reflection dataset](tasks/reflection.md) — read a Task ledger read-only into per-Task aggregates, rollups and orchestration smells.

## Pilots

- [Device API](../pilots/DEVICE.md) and [paired Linux runtimes](../pilots/RUNTIME.md)
- [Telegram over XMPP](../pilots/slidge/TELEGRAM.md) and [Slidge-WhatsApp](../pilots/slidge/README.md)
