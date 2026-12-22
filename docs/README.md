# Manolo documentation

[Back to the project overview](../README.md) · [Agent guide](../AGENTS.md) · [Glossary](../GLOSSARY.md)

**This page is the index.** Every other documentation page is reachable from here, directly or through the guide that
owns it. Stock Infinitary is the primary deployment target. The legacy reference describes code and offline workflows
retained here, not the stock deployment. Design records and pilots are not deployment evidence.

`node scripts/check-docs.mjs` - part of `npm run check` - fails when a page here is missing, when a link or heading does
not resolve, when a documented page is reachable from nowhere, when a shipped row in
[What ships](tasks/README.md#what-ships) does not map to the test that asserts it, or when a shipped tool in the
[tool contract](tasks/tools.md#shipped-tool-coverage) does not name a behavior test that exists.

## Stock Infinitary

- [Kubernetes deployment and maintainer runbook](deployment.md) — pinned stock home, native devices, and cutover checks.
- [Architecture](architecture.md) — stock device and trust boundaries, followed by the legacy source map.

## Manolo on Roam candidate

- [Try it, results and decisions](roam-results.md) — runnable candidate, evidence, remaining gates and adoption recommendation.
- [Architecture](roam-architecture.md) — one personal home across family and engineering work, ownership and failure boundaries.
- [Implementation plan](roam-plan.md) — ordered experiments, acceptance criteria and adoption decision after the first offline pilot.

## Legacy Pi: use and offline development

- [Local demo and tests](local-development.md) — run the Pi stack offline with fixture workers.
- [Web workspace](workspace.md) — sign in, chat, follow tool output, and manage the dashboard.
- [Workspace freshness](workspace-events.md) — how Task, Inbox and counts updates reach a tab: one invalidation stream, and the bounded fallback when it is gone.
- [Tasks](tasks/README.md#use-tasks) — queue durable work and answer questions or review reports in the Inbox.
- [Work sessions](work-sessions.md) — delegate from chat and follow the child transcript.

## Legacy Pi: deployment and integrations reference

- [Archived Kubernetes chart](deployment.md#archived-pi-deployment-reference) — historical Pi canary and pod troubleshooting; source is preserved under `archive/pi`.
- [Legacy Infinitary text adapter](infinitary-worker.md) — optional relay text and Telegram DM experiment; not used by the stock deployment.
- [Messaging](messaging.md) — Telegram DMs, attachments, and rooms, plus Discord DMs.
- [Cross-surface continuity](surface-continuity.md) — verified identity links, reply-to correlation, strict principal isolation, and bounded recency across Web, Telegram, Discord, and WhatsApp (contract fixture).
- [Worker tools and integrations](worker-tools.md) — shell and file access, Chromium, MCP, and SSH workspace targets.
- [Board Task projection](board-projection.md) — mirror one owner's Task lifecycle to a self-hosted Board, off by default.
- [Global context](global-context.md) — manage an agent's `AGENTS.md` and skills.
- [Conversation context cut](conversation-context.md) — how a large-window Conversation evicts its oldest turns instead of summarising them.
- [Write an Inbox item](tasks/tools.md#write-an-inbox-item) — post a question or report with Markdown, diagrams, and images.
- [Task Blueprints and workspaces](tasks/blueprints.md) — pin instructions, tools, models, and repositories.
- [GitHub policy](tasks/github-policy.md) — allowed destinations and Task branch handoff.

## Legacy Pi: maintenance and internals

- [Primitives catalog](../primitives/README.md) — owners, entry points, recovery and tests. Proposed primitives are marked separately.
- [Workspace UI updates](workspace-updates.md) — review unsigned PR previews and local builds; signed activation procedures are historical.
- [In-place worker updates](worker-updates.md) — stage, activate, and roll back development worker code.
- [Prompt evidence](prompt-evidence.md) — what each model request was composed of, the budget it was prepared under, and whether it was refused, dispatched, or unmeasured.
- [Behavioral evaluation](behavioral-evaluation.md) — ask the model fresh routing, clarification and completion scenarios against the current host prompt, on demand, and compare the first move to a reviewed baseline.
- [Execution health](execution-health.md) — the read-only diagnostics: real retained Pi operations and outcomes become one repetition candidate per streak, and Pi's own measured durations become inference, tool and whole-turn timing with no lease clock.
- [Reflection dataset](tasks/reflection.md) — read a Task ledger read-only into per-Task aggregates, rollups and orchestration smells.
- [Declarative plans](plans.md) — pure plan validator, Board batch compiler, and deterministic outcome gates (#95), plus the isolated #97 5-implementation benchmark.
- [Tasks redesign: browser evidence](tasks-redesign/README.md) — synthetic screenshots of the shipped workspace, and the tests that assert the behaviour.

## Design records and history

Read these to understand why a decision was made. They are not the running system: where a page here and
[What ships](tasks/README.md#what-ships) disagree on the legacy implementation, the shipped table and the code win.
See [Deferred](tasks/README.md#deferred) for legacy proposals that were not implemented.

- [Board migration](board-migration.md) — current owners, proposed shared coordination, replacement tests and rollback gates.
- [Infinitary pilots](../pilots/infinitary/README.md) — #207 clean-start decision, stock Linux everyday-use evidence, and earlier runtime, routing and scheduling trials; no rollout.
- [Relay split: agent-owned state](relay-split.md) — decided direction, partly shipped: the Task ledger now lives in the pod (S2); the remainder of the relay-as-proxy and A2A design is still a proposal.
- [S2: the Task ledger moves into the pod](s2-task-ledger.md) — the design note that the shipped ledger implements: atomic boundaries, recovery order, and the test-migration rule.
- [S2a: test classification](s2-test-classification.md) — the inventory of 81 Task/Inbox cases taken before deletion, and where the estimate disagreed with the measurement.

## Pilots

- [Two private Roam homes, one shopping list](../pilots/roam/README.md) — #222 offline browser pilot, service failures and isolation limits; not a deployment.
- [Blueprint shadow evaluation](../pilots/shadow/README.md) — #105, offline scripted choices only; no routing consumer.
- [Device API](../pilots/DEVICE.md) and [paired Linux runtimes](../pilots/RUNTIME.md)
- [Telegram over XMPP](../pilots/slidge/TELEGRAM.md) and [Slidge-WhatsApp](../pilots/slidge/README.md)
- [Board pilot](../pilots/board/README.md) — read and coordination only on the pinned upstream Board.
- [Fork branch pilot](../pilots/fork/README.md) — #102 first, second, third and fourth acceptance on real Pi Durable forks: exact placed origin, concurrent branches, isolated cancellation, restart, idempotent publication, zero-inference routine gates, one durable scoped exception, a handoff receipt timed apart from branch work, reservation against the real #99 capacity policy, and the trace a branch publishes opened from the Conversation through the real transcript reader, with the refusals that keep it closed.
