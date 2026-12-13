# AGENTS.md

Manolo is a self-hosted agent workspace. A **relay** authenticates owners and routes web chat, Telegram and optional
Discord DMs; each personal agent runs in its own Pi Durable **worker**, which owns its conversations, Task ledger, Inbox
and workspace on its own volume. [README.md](README.md) is the overview, [docs/README.md](docs/README.md) is the one
documentation index, and [GLOSSARY.md](GLOSSARY.md) fixes the words: Task, Execution, Blueprint, Steer, Inbox item,
Board projection. Before changing how these compose, read the [primitives catalog](primitives/README.md).
For shared work, check the [migration gates](docs/board-migration.md) before moving authority.

## Verify with one command

`npm run check` is the contract: the documentation check, the whole test suite, the web workspace's lint and typecheck,
and the Next static export. `npm run check -- --list` prints the steps, `--only docs,tests` runs a subset, and `--strict`
turns a step skipped for a missing prerequisite into a failure - CI runs it that way. One failing step does not cancel
the rest, so a single run reports every failure it can reach.

A change is done when `npm run check` is clean on your commit. Verify each acceptance criterion by running the thing it
describes, and report the command and its result as evidence - not the tests you chose, and not that the code "should"
work.

The `pilots/board` slices are opt-in and never run by `npm run check`: install both trees, replace a symlinked
`pilots/board/node_modules` with a fresh `npm ci`, and run under `timeout -k 5s 60s` with output in a file, not a tail
pipe. A leaked listener once outlived its own passing checks.

## Invariants the checks cannot prove

The checks prove shape, not judgement. These hold by reasoning and review:

- **Shipped and proposed stay apart.** A claim is the running system only when the code exists and a test asserts it.
  Everything under "Design records and history" in the index is a decision record; the shipped parts are named there,
  and [Deferred](docs/tasks/README.md#deferred) is the list of what does not exist yet.
- **A lease is not evidence of death.** A recovering pod asks Pi about the exact submission the ledger recorded before it
  renews, restarts or settles anything.
- **Discussion is never approval.** Consent is an admitted decision with recorded evidence. A reply in a thread, an
  unblocked schema or a reassigned claim is not consent.
- **Shared visibility is not access.** A Board task, an Inbox link and an activity row never open another principal's
  private trace.
- **A Blueprint selects behaviour, not authority.** Instructions, tools, profile and workspace are pinned; merge, deploy
  and approval rights are not theirs to grant, and a label or a mention never grants execution.
- **A Steer redirects emphasis, order or extra checks.** Never tools, repository, Blueprint, model, budget or authority.
- **Cancellation stops progression.** It cannot undo an effect already committed outside Manolo.
- **A mirror is advisory.** The Board projection never authorises a scheduler step; the pod's own ledger is the authority.
- **A lost execution is not replaced.** An Inbox answer whose execution is gone fails the Task with its reason.
- **A review binds an exact commit and base.** A branch tip is not a review target.
- **No model turn exists to advance a known edge.** A deterministic transition is a dependency, an output binding or a
  condition, and it costs no inference.

## When touching X, read Y

| Touching | Read first |
| --- | --- |
| Task ledger, scheduler, recovery, cancellation | [Task orchestration](docs/tasks/README.md), then `src/task-store.mjs` and `src/task-loop.mjs` |
| Inbox items, Markdown bodies, diagrams, images | [Write an Inbox item](docs/tasks/tools.md#write-an-inbox-item) |
| Blueprints, model profiles, Task workspaces, handoff | [Blueprints](docs/tasks/blueprints.md), [GitHub policy](docs/tasks/github-policy.md) |
| Worker tools, MCP, Chromium, SSH targets | [Worker tools](docs/worker-tools.md) |
| Relay, worker, authentication, messaging routes | [Architecture](docs/architecture.md), [Messaging](docs/messaging.md); [relay split](docs/relay-split.md) is the design record |
| Web workspace, Tasks view, freshness stream | [Workspace](docs/workspace.md), [Freshness](docs/workspace-events.md) |
| Shipping a UI change, activating a signed build | [Workspace UI updates](docs/workspace-updates.md) |
| Changing worker code in place | [In-place worker updates](docs/worker-updates.md) |
| Chart, secrets, canary, pod troubleshooting | [Deployment](docs/deployment.md), `deploy/helm/manolo` |
| Local run, demo, browser tests | [Local development](docs/local-development.md) |
| Conversation context, eviction of old turns | [Conversation context cut](docs/conversation-context.md) |
| The instructions and skills the agent maintains | [Global context](docs/global-context.md) |
| The Board mirror | [Board projection](docs/board-projection.md) |

## Change checklist

1. Read the row above. Find the shipped claim you are about to change in [What ships](docs/tasks/README.md#what-ships).
2. Change the behaviour and the test that asserts it in the same commit. A test that only names the symbol is not
   evidence; the row links the test that reaches the implementation, and a shipped tool names its
   [behavior test](docs/tasks/tools.md#shipped-tool-coverage).
3. Update the page in the same commit. If the change is a decision that has not shipped, write it as a design record and
   say which parts did ship - a design note must never read as the running system.
4. Run `npm run check`. Fix every reported step; steps run independently, so one run shows all of them.
5. Commit with what changed and the evidence: the command, its result, and any criterion you could not verify here.

## Maintaining the index

[docs/README.md](docs/README.md) is the only index; keep it that way and do not start a second list in `README.md`, a
folder README or this file. Add a section entry when you add a page, and open the page you are editing to check its
neighbours still make sense.

- Every page under `docs/`, `primitives/` and `pilots/` must be reachable from the index, directly or through the guide that owns it -
  `docs/tasks/README.md` lists `docs/tasks/*.md`.
- Sections carry the status: "Use Manolo", "Deploy and configure" and "Develop and maintain" describe behaviour that
  ships; "Design records and history" never does.
- Root `README.md`, this file and `GLOSSARY.md` are linked from the index.
- This file is loaded on every turn and has a 1,200-word budget: push detail into the page that owns it, and keep each
  pointer one line.

`node scripts/check-docs.mjs` enforces all of it - reachability in both directions, link and heading targets, source line
anchors, the word budget, the shipped-table evidence and one named behavior test per shipped tool - and
`scripts/check-docs.mjs` is the authority on the rules when
this page and the checker disagree. The rules and their exclusions live in that file, not here.
