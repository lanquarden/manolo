# Manolo on Roam: trial results and decisions

**R2 decision: keep Infinitary deployed.** The stock Roam candidate works for the core synthetic journeys. It is worth trying, not ready to replace a personal home. The largest remaining gap is recovering an active assignment across a pod loss under the same enforced identity, machine and spending policy. There is also no like-for-like live cost comparison. No chats, credentials, schedules or routes were moved.

[Architecture](roam-architecture.md) · [Acceptance criteria](roam-plan.md) · [Issue #222](https://github.com/lanquarden/manolo/issues/222)

## Run it

Linux x86-64, unprivileged nested user namespaces, bubblewrap, a merged `/usr` layout like Arch's, Git, OpenSSH including `sshd`, and the repository's mise tools. The pinned [runtime](../roam/package.json) is stock `@earendil-works/pi-roam` 1.11.0, Node 26.15.1 and Playwright Core 1.57.0. It has a separate lockfile from the legacy Node 24 stack.

```sh
mise exec -- npm --prefix roam ci --ignore-scripts --no-audit --no-fund
mise exec -- npm --prefix roam run demo      # optional: Wayland + /usr/lib/chromium/chromium
mise exec -- npm run roam -- family engineering
mise exec -- npm run roam                   # all local scenarios, including the offline comparison
```

In the demo, open **Household** in both windows. Add Milk in one and check it in the other. Enter `2031-02-01, 2031-02-08, 2031-02-15` on the desktop, then share availability in each window. Only February 8 works. Choose it, then approve the **fake** booking separately. Closing the windows discards the homes. No real model, calendar or network service is connected. The engineering trial is scripted separately so its shell can run only against disposable data.

The [trial runner](../roam/trial.mjs) accepts one or more names below. It writes command outcomes, elapsed time and available synthetic usage to `.check/roam/latest.json`. A failed command fails the run; null usage means unmeasured, not free. The local browser proofs use synthetic owners and phone-sized Chromium contexts, not actual phones. Namespace-local root in bubblewrap is not the Kubernetes non-root proof.

## What ran and what it establishes

| Gate / command | Evidence | Limit |
| --- | --- | --- |
| Pilot 1 `pilot` | [Original two-home proof](../pilots/roam/README.md): independent sign-ins, catch-up, service restart, revoked queued edit. | Its list-only app remains a regression fixture. |
| H1 `family` | [Home → Household](../roam/family.mjs) on two installations. The desktop sees a phone check-off without reload. Home-local synthetic calendars yield one shared weekend. Losing the approval reply produces one effect and one reconciled receipt. Revocation clears the open screen. | The [coordinator](../roam/household/interface.md) sees bounded free dates temporarily. The completed round discards individual responses. No real calendar recheck or booking. |
| E1 `engineering` | [Stock Coding journey](../roam/engineering/proof.mjs): terminal witnesses a failing test on a separate SSH target. One initial input plus a steer. With Chromium closed, a second tool result fixes and commits the change. Fresh phone sign-in sees the same conversation and diff. Removing SSH refuses another terminal. | A scripted provider chooses tool calls. The target is local disposable Linux, not a live workstation or cluster agent. |
| E2 `engineering`, `controls` | [Home](../roam/home/interface.md) binds an idle, verified final answer. A waiting decision survives a server restart. Approval records a single checkpoint receipt. Process-exit controls exercise replay, cancellation and changed work. | One admitted task per fixture. No live adoption, independent dispatcher or automatic resume of unknown work. Use Coding to stop a running command. |
| E3 `engineering`, `review` | [Review](../roam/review/interface.md) validates an exact Git snapshot and runs independent read-only diff rules in another sandbox. Home displays checks, verdict, next action and local draft reference. Missing grants, failed checks, drift and cancellation block progress. Concurrent disposable Projects remain separate. | Mechanical review, not semantic model review. The trial driver is the trusted publisher. No GitHub writes by the candidate. |
| W1 `workstation` | [Non-Git Project](../roam/workstation/README.md): mobile edit, matching hashes, inspection in Files, Stop releases the remote process lock, offline error and reconnect. | The parallel liveness control uses stock This device in a disposable sandbox. It does not prove a separate cluster worker running while a real PC is off. |
| U1 `updates` | [Updater](../roam/updates/interface.md) validates a pinned shopping fixture, applies on one canary, checks open and fresh pages, rejects a bad build and changed artifact, and rolls back a runtime regression from mobile. | A compatible fixture using the pilot list contract. Not arbitrary plugin upgrades or data migrations. |
| I1 `identity` | [Non-owner](../roam/identity/interface.md) signs in by invitation, can change the granted list thing but cannot open private machines, files, sessions or plugin control. Removing the role cuts the live reference. | This is a separate stock role fixture. The two-home scheduling plugin is owner-only. Do not give a dependent household user owner privileges. |
| C1 `controls`, `question`, `engineering` | [Metering](../roam/cost/interface.md) reserves before dispatch. Synthetic concurrency, missing usage, interrupted calls and premium-selection checks. A Pi client answers `2+2` via Simple. The engineering adapter accounts for three scripted calls, none on the deterministic review path. | Not a production provider or an installation-wide cap. Other stock routes are not metered by this adapter. |
| R1 `baseline` | [Infinitary comparison](../roam/comparison/README.md) runs existing offline scheduling and provider scenarios and records unsupported paths. | The provider and mock relay checks are not equivalent app journeys. No cost-per-outcome or productivity claim. |

## Additional I1 evidence

- `bash roam/memory/run.sh` builds pinned Memini `d2508aa0b06dd4b62f1f34c71218a4b2d1a7b5d0` using network access or takes `MEMINI_BIN`. The [opt-in adapter](../roam/memory/README.md) passed enrollment, same-person cross-device reads, parent/link containment, briefing, cross-home refusal and key revocation against disposable local data. No automatic ingestion.
- `roam/node_modules/node-linux-x64/bin/node roam/ops/proof.mjs` ran two UID 10001 homes with a root-owned policy and private proxy, verified authenticated WebSockets and replaced one server without disturbing the other. See [reproduction](../roam/ops/interface.md).
- The [kind trial](../roam/cluster/evidence.md) used a disposable local Kubernetes cluster, not home-ops. It verified same-PVC replacement, separate cold copies of household and Alice to fresh storage, and reattachment of the original claim. An outstanding weekend request and the shared list survived. Loopback-only listeners refused peer connections; this is not network-policy enforcement. No live task was running during those cold restores. Administrators retain visibility.

## Choices to revisit

1. **Keep the candidate separate.** Put all new runtime work under `roam/`. Reuse the list protocol, sandbox and legacy gate semantics, not the Pi Durable 1.6.1 ledger, Board or relay. Keep a single Node 26 dependency tree for both the pilot and candidate.
2. **Use stock where it owns state.** Stock handles sign-in, SSH, chat, terminals, diffs and continued work. App links depend on installed plugins. Install Home in a directory called `manolo-home`, not `home`, which conflicts with stock discovery. No core patch or third-party server plugin was needed. The community worktree plugins would introduce a target dependency just to move between worktrees; this trial uses a fixed worktree instead.
3. **Handoff at a checkpoint.** The live task ID changes by step. The [browser fixture](../roam/engineering/interface.md) observes the matching step and transcript; the server's `SessionControl.answer` does not identify a stable run. Record an explicit verified checkpoint, never replay the prompt. Cancellation of that obligation is not permission to stop an unrelated run.
4. **Separate authority from visibility.** A Project file is operator input, not a grant. A decision binds the actor, offer, target and expiry. A schedule preference is not a booking; a checkpoint approval is not a merge. Updates use a separate updater and exact artifact approval. Keep the candidate's privileged operations local and synthetic.
5. **No production route yet.** Before opt-in, combine the role, locked plugin, memory and gateway boundaries in one deployment. Exercise a running assignment and a pending decision through replacement, reconcile revocations before restoring traffic, and agree on a real model ceiling and comparable workloads. Keep migration, rollback of live effects and retirement separate decisions.
