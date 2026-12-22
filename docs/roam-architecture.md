# Manolo on Roam: one personal home, many kinds of work

**Proposed architecture · [#222](https://github.com/lanquarden/manolo/issues/222) · [Implementation plan](roam-plan.md) · [Implemented subset and decisions](roam-results.md)**

One person should be able to check off groceries, ask a private question, work interactively on a repository and leave
an implementation running overnight without changing assistants. **Keep the person and their work continuous. Change
the context, tools and execution environment to suit the job.** Both the workstation and phone control the same home.
Agents can also work on the workstation when selected. Closing it must not end work placed in the cluster.

[Stock Infinitary](deployment.md) remains the deployment target. The [first offline pilot](../pilots/roam/README.md)
proved two stock Roam servers using one shared list through an owner-only plugin. It did not prove production identity,
Kubernetes isolation, private memory, engineering continuity or cost savings. Everything below describes the design
we want to test, not a cutover or a list of shipped features.

## What the person sees

- **Home** shows decisions that need me, work in progress, and the apps I use. Open a card to answer the exact
  question, inspect evidence or return to the original session. A progress update is not a request for approval.
- **Chat** is the general entry point. The current audience and Project are visible. A new topic can start a focused
  session without making the person choose an agent. If two Projects plausibly fit an effectful request, ask which.
- **Projects** open the relevant sessions, work, files and defaults. An engineering Project opens Roam's Coding UI
  for terminals, diffs, review and steering. “Keep working” attaches a durable assignment to the current work;
  “Open session” returns to it. Do not fork a second implementation just to change views.
- **Household apps** are usable without chat. Buttons and agent tools invoke the same domain operations under their
  own authorization. A family member need never encounter a model picker or terminal.

One assistant does **not** mean one ever-growing transcript. A private engineering discussion, a private calendar
and a shared shopping list have different audiences. Cross-device continuity comes from stable links, selected
context and receipts, not from copying every conversation into every prompt.

## Topology and trust

```text
                  browser / phone                 later: verified messaging / voice
                         |                                         |
                         +------ authenticated personal route -----+
                                              |
               +------------------------------+------------------------------+
               |                                                             |
       Personal home A                                               Personal home B
       one pod + private PVC                                         one pod + private PVC
       private proxy -> stock Roam                                   same pattern
       Manolo app + server/worker plugins                            independent sign-ins
       private Projects, tasks, decisions                            and persistence
               |                                                             |
               +---------- scoped household operations and requests ----------+
                                              |
                              Household service + shared store

       Separately, each home may use only its own grants to reach:
       - Memini (personal recall)          - inference gateway (tiers, accounting)
       - Project execution environment    - narrow external integration adapters
```

**One independent stock installation per person.** Use a single writer per volume, separate identity, config, vault,
backups and route. The proxy inside the pod reaches Roam's [loopback listener](https://github.com/earendil-works/pi/blob/dadd95045c6902b9c05c4f19a0e35bd7c788c553/apps/roam/src/server.ts#L443).
Keep browser and WebSocket traffic private; authenticate the route and the Roam user. A URL or a supplied person ID
is not authentication. Deny direct home-to-home access. A channel adapter must map a verified sender and audience
before dispatch; a household room must never fall back to a member's private session.

**One home is a trust domain, not a sandbox for arbitrary code.** Roam session workers run the harness; a remote
machine runs commands. Those are different things. Server plugins are trusted. Pin the installed plugin set and
keep untrusted repo code, shells and project credentials out of the personal server. Explicitly restrict local
machine access and agent messaging; merely hiding the Coding UI is insufficient. Verify these restrictions against
[Roam machine permissions](https://github.com/earendil-works/pi/blob/v1.11.0/apps/roam/plugins/environments/README.md).
The pilot's owner login is not a template for giving every user administrative control. If a necessary restriction
cannot be enforced outside a prompt, withhold the capability.

**One household service, not a family super-agent.** A shared Roam installation would simplify collaboration but
put everyone under the same administrator. Independent homes cost more to operate and need explicit coordination.
Keep the first shared service narrow: membership, shared objects and addressed exchanges. Do not give it access to
private calendars, transcripts, memory keys or engineering workers. No common filesystem, general remote command
endpoint, always-running model supervisor or new message broker is required for the first implementation.

## Which record wins?

| Fact | Authority | What other components may keep |
| --- | --- | --- |
| Person, sign-ins, sessions, transcript, live turn | That person's stock Roam installation | Opaque local links and allowed summaries |
| Project revisions, task obligation, decision and effect receipts | Personal Manolo server plugin, durable storage on the home volume | Rebuildable Home, Tasks and Inbox views |
| Running submission and checkpoint | Roam/Durable for the exact session and run | Task records its binding; never infer completion from a stale lease |
| Repository files and command outcomes | Assigned execution environment; Git for commit and base | Evidence references, not authority to run again |
| Household membership, list items, requests and delivery receipts | Household service | Authorized snapshots or cursors; never a second writable master |
| Recalled context | Memini, within the caller's permitted scope | Selected context only; not task state, consent or current list contents |
| Allowed models, usage and spend reservations | Inference gateway or its enforcing adapter | Per-task and per-person cost views |
| Calendar booking, push or other external effect | The destination system | Local intent, idempotency key and reconciled result |

Prefer supported [Roam plugin APIs](https://github.com/earendil-works/pi/blob/v1.11.0/apps/roam/docs/plugins.md).
Use a web facet for views, a server facet for policy, storage and integrations, and a worker facet only for tools and
harness hooks. Do not write Roam's private tables. Legacy code is reference material, not another runtime.

## Ship plugins independently of the deployment

Keep the stock Roam image stable. Start with independently versioned **Home/Work** (Projects, tasks and decisions)
and **Household** (shared apps) plugins. Reuse stock Coding, SSH, Git and control plugins. Keep household state,
memory, inference and execution behind separate service contracts. A shopping UI fix should not roll every home,
upgrade Roam or restart the household service. Prefer compatible upstream or community plugins over local copies.

Manolo should check for updates, prepare a pinned release, test it on a disposable home and offer **Update** and
**Roll back** from either device. Separate proposing a change from activating trusted code. A narrow, operator-owned
updater accepts only an approved release for the named home; it cannot run arbitrary commands or add sources. Do not
give everyday agents Work on the home machine to use [Roam's control tools](https://github.com/earendil-works/pi/blob/v1.11.0/apps/roam/plugins/control/README.md).
The operator controls the trust policy and recovery path outside the plugin being changed.

Record the last good bundle, dependency hashes, compatible Roam/service versions and schema range. Prefer a live
apply when safe. Confirm the effective version on the server, workers and open pages before reporting success.
Defer updates incompatible with active runs. A failed build retaining old code is not rollback after a successful
but faulty migration. Treat base upgrades, policy changes and incompatible schema changes as planned deployments.

## Projects and execution

A [Project](../GLOSSARY.md#proposed-manolo-on-roam) groups continuing work. Link it to a Roam workspace by stable ID,
not its display name. Implementation and review are roles within it, not separate assistants or Projects.

| Kind | Continuity | Completion evidence |
| --- | --- | --- |
| Git-tracked, e.g. Memini | Repository, base and isolated worktree on the selected machine | Commit, comparison base, checks and review |
| Non-Git, e.g. a folder of household documents | Named storage root and relative path; no implicit `git init` | File versions or before/after hashes and validation results |

Project kind, storage and execution target are independent. If the PC and a Project pod need the same files, test
an explicitly scoped NFS export mounted at each end. Map the logical root to each machine's path. Start with one
writer, detect intervening changes and refuse stale overwrites. Never share Roam state, SQLite stores, credentials or
an active Git checkout this way. An absent mount must not turn into a new empty local Project.

| Record | Capture |
| --- | --- |
| Project revision | Purpose, instructions, allowed resource references, tool defaults, target policy, validation commands, tier defaults and limits |
| Admitted task | Owner, originating session, goal and completion checks, Project revision, resolved target, permitted tools, budget and cancellation state |
| Step attempt | Task and step IDs, exact submission, input artifacts, resolved model and reasoning settings if any, usage and outcome evidence |
| Decision | Eligible person, exact proposed effect and version, expiry, disposition and one durable receipt |

A Project replaces the need to select a legacy Blueprint; it does not rename old records or create credentials.
Resolve requested capabilities against actual grants at admission and again before use. Pin behavior for running work:
editing defaults affects new admissions only. Losing a grant blocks future use immediately. Steering can change emphasis
or add a check, never the repository, tool grant, model, budget or authority. A wider assignment requires new admission.

### From conversation to unattended work and back

1. A direct operation needs no task. A bounded question can stay in a session. Create a task when the user delegates
   a durable outcome, work must wait or continue unattended, or several steps need coordination.
2. Record the obligation and an idempotent start intent before dispatch. Bind the returned session, submission and
   workspace. For an already-running interactive session, bind that run rather than submitting the request again.
   If the supported API cannot identify the run, offer handoff at a verified checkpoint instead of guessing.
3. Advance known dependencies in code. For example: implement → run checks → independent review of **exact commit
   and base** → prepare draft. A failed check, missing evidence or negative review cannot release the next step.
   A changed commit or base invalidates review. The reviewer has a separate context and no write grant to the work.
4. A question parks the task. Revalidate the actor, offer, target, expiry and current grant when answered. Record the
   receipt and resume intent together. Replaying the same answer returns the receipt; a conflicting answer fails.
   Discussion, an agent verdict and a room vote never authorize an external effect.
5. After interruption, reconcile the recorded run and any outstanding effect before dispatching more work. Unknown
   means blocked for reconciliation; a confirmed lost execution ends with a reason, not a silent replacement. Cancel
   prevents new steps and requests stop of active work. Report effects that already happened.

Start with a pre-provisioned, unprivileged Linux execution pod for a person's Project, reached through Roam's
[SSH machine support](https://github.com/earendil-works/pi/blob/v1.11.0/apps/roam/plugins/ssh/README.md).
The home needs a scoped connection, not permission to create pods. Give the worker its own workspace, no personal
PVC or cluster administration identity, and only the repository access needed. A worktree separates changes, not
privileges. Keep merge, deploy and other privileged effects behind separately authorized adapters, out of the
interactive shell. A workstation is both a **controller** and an optional **execution target**. Pairing a browser
does not grant command access. Enroll the target separately with a restricted account, explicit Project grants
and a visible machine label. From mobile, the owner can inspect, steer and stop workstation work. If the PC goes
offline, reconcile the original run on reconnect; never silently rerun it in the cluster. Desktop GUI automation is
not implied by terminal and file access. A terminal surviving a browser disconnect is not proof of pod recovery.

## Household collaboration

**Shared object:** Alice adds milk. Her server authenticates to the household service; the service derives membership,
validates the operation and commits the change and receipt together. Bob sees the new version without any model call.
Use `(household, member, operation ID)` for deduplication and compare the normalized payload. Check current membership
before replay. Refuse changed reuse. Keep the pilot's snapshot read until measured contention justifies item versions
or invalidations. A change notification is a reason to read again, not a permission grant.

**Private contribution:** “Find a weekend we can all make.” The service records one expiring request with a recipient
set and revision. Each home pulls only its addressed requests, verifies eligibility and local disclosure policy and
returns permitted free/busy information or declines. The service needs no event titles. Intersect in code, expose only
the shortlist and discard individual responses after the agreed retention period. If someone is offline, show who is
pending; never interpret silence as availability. If membership changes, invalidate the old round before publishing.
A preference and an authorized booking are different records. Recheck availability before booking.

Use durable delivery with deduplication, not an assumption of exactly-once transport. Recheck membership on read,
delivery and commit. Revocation prevents new reads and actions; it cannot erase information already disclosed.
Where even availability must remain private from the coordinator, do not enable this workflow as designed.

## Memory and model tiers

Try a shared Memini deployment with a distinct non-admin key per personal home, a **non-empty** allowlist rooted at
that person, and home/default inside the same root. Use strict namespace inheritance and verify existing links and
bound home behavior: [upstream documents the exceptions](https://github.com/eleboucher/memini/blob/d2508aa0b06dd4b62f1f34c71218a4b2d1a7b5d0/docs/api-keys.md#what-a-restricted-key-can-still-read-outside-its-allowlist).
Use subnamespaces for Project relevance, not as a second person's privacy boundary. Start with explicit recall and
save; test capture, deletion and revocation before automatic ingestion. Do not send secrets, raw household requests
or private traces into a shared memory namespace. If the deployed version cannot enforce isolation, keep integration
off or test separate stores.

Use [Infinitary's four categories](https://github.com/infinitary-labs/infinitary-apps/blob/v0.8.21-alpha.247/docs/routing.md#L184-L187).
Direct operations such as toggling an item, running checks or advancing a known dependency bypass tier selection.

| Path | Example | Rule |
| --- | --- | --- |
| On demand | A person requests a premium model for a specific step | Explicit human request only; never automatic fallback |
| Hard | Difficult design or multi-system diagnosis | Within Project policy and budget |
| Normal | Interactive coding, investigation, routine implementation | Default for substantive work |
| Simple | Interpret a short request or extract dates | Smallest adequate context and bounded response |

Review is a role, not a tier. Resolve a tier to a versioned model policy and record the actual selection for each step.
Do not silently substitute on failure. Reserve spend before inference and account for the original conversation,
children, reviews, retries and compaction together. Count a provider request once. Unknown usage is unknown, not free.
If a hard cap cannot be enforced, do not offer capped unattended work. Compare **cost per accepted outcome** alongside
elapsed time and interventions, not just tokens per turn.
