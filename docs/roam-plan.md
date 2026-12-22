# Manolo on Roam: implementation plan

**Proposed · [Architecture](roam-architecture.md) · [Feasibility issue #222](https://github.com/lanquarden/manolo/issues/222)**

The first release candidate must do two things well: finish real engineering work without a workstation, and let
another person use household apps without learning how to operate agents. Neither a nice dashboard nor a passing
shopping-list demo is sufficient. Keep [Infinitary](deployment.md) available while deciding.

## Starting point

| Evidence | What it settles | What it leaves open |
| --- | --- | --- |
| [Roam Pilot 1](../pilots/roam/README.md), commit `ddc0559` | Two real local homes, one shared list, independent sign-ins, catch-up, conflicts, revocation and no inference | Real identities, memory, pod replacement, hostile workloads, phone usability |
| [Infinitary scheduling pilot](../pilots/infinitary/scheduling.md) | Synthetic private contributions and an owner-bound preference can be tested | Production scheduling, consent to book, cost of real inference |
| [Legacy plan tests](../test/plan-runtime.test.mjs) | Known dependencies and review gates can advance without supervisory turns | Whether we can bind those guarantees to supported Roam APIs |

**Next work: E1, not a platform rewrite.** The engineering track addresses the biggest unproven requirement.
The household track can proceed independently using synthetic homes. This reorders the remaining experiments from
#222; it does not skip scheduling. IDs below are work packages, not existing GitHub issues.

| Work | Prerequisite | What it unlocks |
| --- | --- | --- |
| E1 continuous engineering → E2 durable decisions | Pilot 1 | E3 review and C1 cost controls, independently |
| H1 scheduling | Pilot 1 | A household workflow beyond shared lists |
| I1 isolation and memory | Start locally after Pilot 1; complete recovery checks with E2 and H1 | An approved, isolated cluster trial with actual state to recover |
| R1 integrated trial → R2 adoption decision | E3, H1, I1 and C1 pass | Evidence for or against migration |

Each package should land as an independently reviewable change with a runnable failure case, a positive control,
version pins and a short result. Use synthetic data, loopback and disposable repositories by default. Cluster access,
real inference spend, connecting accounts, sending messages, pushing work and deploying require separate approval.

## E1 · Prove one continuous engineering session

**Question:** Can a person start in Manolo, work interactively, close the browser and return to the same work from a
second device without another agent or a second submission?

1. Reuse the [bubblewrap runner](../pilots/roam/run.sh) and [browser proof](../pilots/roam/proof.mjs) patterns in a
   separate engineering scenario. Pin stock Roam and keep the household proof unchanged as a regression test.
   Create a disposable Git repository with one failing behavior test, a fixed base and a local-only remote.
2. Give the home one **Project** backed by a Roam workspace and a separate, restricted execution target. Try a
   disposable local Linux SSH target first; do not use a real workstation or Kubernetes credentials. Use a
   scripted local provider to drive actual tool calls, not a script that edits the file in place of the agent.
   Prove where commands ran using a target-only witness. No access to the personal volume or household credentials.
3. From the browser, open a terminal, inspect the failing test and start a change. Steer it to add a second check.
   Pause the fixture after an observable tool result, close the browser, then release it. Require a second result
   while no browser is open. Rejoin the same home in a fresh phone-sized context and inspect the diff and transcript.
4. Capture Project revision, session/run identifiers available through public APIs, base, resulting commit, test
   output and submission count. Confirm no duplicate change, no workstation dependency and no artificial supervisor
   calls. Run a control with the target unavailable; work must not fall back to the home shell.

**Exit:** a repeatable command and evidence that the interactive → unattended → interactive journey works. Record
which pieces stock Roam already supplied. If live adoption of a run is impossible, test an explicit checkpoint
handoff and surface that UX trade-off. Stop if both require private table writes, core patches or unsafe local execution.
Do not build the task scheduler around an assumed API.

## E2 · Attach durable work and decisions

Build the narrowest personal plugin that can adopt E1's work. Its first screen needs only **Working**, **Needs you**,
**Finished** and links back to the session. Persist the task binding, immutable Project revision, decision and effect
receipts. Keep the transcript in Roam. Reuse the [upstream approval example](https://github.com/earendil-works/pi/tree/v1.11.0/apps/roam/docs/recipes/rc-approvals)
as a reference for parking a call, not as the policy itself.

**Exit:** interrupt before and after submission, while waiting for an answer, and after a synthetic effect commits
but before its acknowledgement. On restart identify the same run or block visibly. A valid answer resumes once;
wrong actor, expired offer, changed arguments and conflicting replay do not. Cancel during a wait and during work;
no later step starts. Edit Project defaults mid-run and verify the admitted behavior does not change.

## E3 · Complete engineering work with evidence

Add deterministic steps for implementation, validation, independent review and a **local** PR draft. Provide a worktree
and a separate review context, not a second user-facing assistant. Bind the reviewer to exact commit and comparison
base. Show the verdict, failing checks and next allowed action in the same Inbox as E2.

**Exit:** a successful review produces a draft and evidence. A negative or missing verdict, drift in either commit,
failed validation, revoked access, lost execution or cancellation prevents progression. Count zero model calls on
known transitions. Demonstrate two independent Projects running concurrently without mixing files, prompts or answers.
Merge and deploy stay human actions. Do not revive the legacy relay or Board to pass this gate.

## H1 · Schedule privately across homes

Extend the pilot's small household service with one typed request: find common weekends. Keep the shared list as a
direct operation. Use synthetic calendars, local disclosure settings, bounded responses and an expiring decision.
Include a decline, an offline participant and a membership change. Separate selecting a date from approving an effect.

**Exit:** both homes see the same shortlist and only it is published. Assert private event markers never appear in
shared storage, messages, logs or the other person's view. Expired contributions, a removed member's queued answer
and a replayed preference cannot book. A separately authorized fake booking with a lost reply yields one effect and
one reconciled receipt. Document what the coordinator could see and when it was deleted.

## I1 · Prove the privacy and operations boundary

Start locally; request an isolated cluster trial only once the local gates pass.

- **Identity:** separate route, sign-in, workload identity, writable home, integration grants and Project target per
  person. Exercise a non-owner family user as well as an owner. Check actual chat, file, tool, terminal, plugin and
  session permissions, not just missing UI controls or fixture mounts. Remove a member during an open session.
- **Memory:** pin a Memini version with namespace allowlists. Provision non-admin keys with disjoint non-empty roots,
  strict inheritance and contained home/default. Reject unsafe config at enrollment. With synthetic markers, verify
  direct get/list/search, recall, briefing, parent/link inheritance, personal writes and revoked-key behavior. Include
  a positive same-person cross-device read. Block rollout if a private marker crosses homes.
- **Operations:** prove non-root boot with immutable plugin policy, private proxy and WebSockets, no shared mounts,
  denied peer traffic, replacement on the same PVC, restoration to fresh storage and a rehearsed rollback. Test a
  running task and a pending decision, not just an idle UI. Restore the household store separately; reconcile stale
  cursors and revocations before accepting traffic. A backup must not resurrect old grants or repeat external actions.

**Exit:** record the exact tested artifacts, effective permissions, denied and allowed operations, recovery outcomes
and any residual administrator visibility. A local pass alone does not close the cluster gate.

## C1 · Make cost attributable and bounded

Map Fast, Standard and Deep to operator-configured models and reasoning settings. Keep tools and permissions independent
of tier. Use a fake metered provider first. Persist routing reasons, request IDs, cache usage, unpriced calls and spend
by person, Project and task including child work. Keep content out of the cost report.

**Exit:** two simultaneous starts cannot reserve the same remaining budget. Test exhausted budget, an unavailable
model, missing usage and an interrupted response. Block further paid work when the ceiling cannot be guaranteed;
never silently upgrade. Known transitions and direct UI actions make no inference requests. Before a live trial,
agree on the per-run ceiling, allowed providers and comparison criteria.

## R1 · Try the integrated product

Put the proven pieces behind one Home with audience, active Project, chat, decisions, background work and app links.
Preserve the stock Coding view rather than rebuilding the terminal. Do not require a separate dashboard for each role.
Use the same inputs and outcome checks on Infinitary and the candidate where supported. Record unsupported flows as
such, not as zero-cost successes.

| Scenario | Accepted outcome |
| --- | --- |
| Simple question and shopping | Correct answer; another person updates the list without operator help or model calls for clicks |
| Family scheduling | Correct shortlist with no private detail disclosed; no effect without the right approval |
| Small fix | Targeted change, passing checks, no unnecessary planning or review fan-out |
| Longer engineering assignment | Work continues unattended; exact review, evidence, local draft and phone intervention all work |
| Recovery | Home restart and lost acknowledgement cause neither a duplicate effect nor a lost pending decision |

For each run record completed outcome, failures, retries, human interventions, elapsed time, total requests, tokens
by category, known cost and missing coverage. Include failed attempts in total spend. Compare total spend divided by
accepted outcomes only when coverage is comparable; zero completions is a failed scenario. Track integration and
maintenance effort separately. Do not call synthetic success a productivity gain.

## R2 · Decide, then migrate only by consent

Prefer Roam only if both family and engineering journeys pass, isolation and recovery hold, the measured value justifies
maintenance, and no permanent core fork is required. Otherwise retain Infinitary and report the smallest blocker.
No automatic import of chats, credentials, decisions, pending work or schedules.

If approved, start with one opt-in home. Move each route and schedule separately with a single active writer, a
recorded rollback point and a tested way back. On rollback stop new dispatch, reconcile pending effects and recheck
revocations before restoring the old route. Retirement, retention and deletion are separate decisions.

**Later, not prerequisites:** messaging and voice adapters, real calendar writes, recurring automations, richer
household apps, offline write queues and event-driven sync. Add each only when a specific use case warrants it.
