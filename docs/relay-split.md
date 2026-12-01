# Agent-owned state: the relay becomes a proxy

**Status:** decided design, revised against the merged `origin/main` baseline (PR #6 shipped a durable Task orchestrator **on the relay**). Nothing here is implemented.

**What this revision changed, and why.** The previous draft assumed tasks did not exist yet. They do: `src/task-store.mjs` (844 lines, five tables), `src/task-tools.mjs` (1363), `src/task-git.mjs` (638), ~4,400 lines of tests, and — decisively — a **two-way HTTP protocol** between relay and worker. That changes the task slice from a relocation into a deletion, and it removed a mechanism this draft previously introduced (see §1, "what is not needed").

## 1. Decision

1. **All agent state lives in the agent's own pod.** Turns, tool images, live snapshots, conversations, sessions, Inbox questions, dashboard drafts **and** published revisions, the whole task ledger, runtime pairing, device grants, work sessions, MCP config, blueprints, checkpoints. One volume, one writer.
2. **The relay holds no agent state.** It keeps identity, the static web shell, the durable messaging transport queues, a stateless pass-through proxy, and the admission signing key. Its only runtime records are transport queues.
3. **Agents own their own coordination.** Each agent claims, parks and settles its own tasks in its own transaction. There is no global scheduler and no global ledger.
4. **Agents talk over A2A 1.0.** `SendMessage` starts or continues a dialogue; the receiver answers with a `Message` or with a `Task` it now owns.
5. **A question blocked on a person is addressed to a conversation, not a human.** Any participant may resolve it, including the orchestrating agent after collecting an answer over a transport.
6. **Config stays in the relay; state does not.** Peer edges, device policy, owner→agent routing and credentials are Helm/`relay.json` values. They are not state, and putting them in the pod would make the policy self-certifying.

The trust boundary that keeps an agent's coordination state out of its `bash` reach is **deliberately dropped**, including its task ledger and Inbox. Self-evolution is a goal.

### Owner authority, and what is *not* needed

Owner authority does not require relay-side state. The relay is the only component that knows *who* is asking, so it mints a **stateless admission token** at every admission point: a detached signature over `(turn, owner, agent, input-digest, exp)` with a relay-held **private** key, never stored. **The signature must be asymmetric** (Ed25519 or ES256). An HMAC would force the shared secret into every pod that verifies a token, which would let a worker mint admission for any owner — the exact hole this design exists to close. Workers hold only the public key; what makes the relay the exclusive minter is custody of the private half.

**Pod-local liveness is not independent authorization.** The pod asks its **turn service** - the component that owns the submission, in-process - whether a turn is still live, which prevents a *stale* command; it does not prevent a pod that rewrites its own store from authorising one. That is inherent in §1.1 and is restated in §13 rather than papered over: the only independent control over device execution is the relay-signed pairing approval, and the relay is also the authority for whether a pairing *succeeded* (§4 "Approval"), which a pod can ignore only once paired.

**The token's contract, in full.** Signing only proves *who admitted which input*; it does not prove a particular command or target was approved, and it is not a session. So: canonical encoding (a defined field order, no JSON whitespace ambiguity); a stated purpose field; a key id, so the relay can publish overlapping keys and the worker can pin them through deployment config; bounded clock skew; a maximum lifetime; and an explicit answer for a turn that outlives its token — the turn continues, but a *new* privileged operation needs a new token, obtained at admission time rather than mid-turn. Identical admissions need durable dedupe, and runtime dispatch needs a **per-invocation receipt**: without one, replay inside the token's lifetime can repeat a command on a household machine.

**No authority leases.** An earlier revision added a relay-side lease table so the relay could answer "is this turn still running?" before running a command on a paired device. That question only needs answering because the relay mediated devices. With device execution moving into the pod (§5, S1), the pod's own turn service answers it in-process, and that answer - not a projection of it - is what an execution is checked against (§1, §4 "Runtime execution"). Building a relay lease would have been a bridge to a destination we are deleting, so it is out of the design entirely.

**What the relay still verifies directly**, because it is the only place that can: sign-in and session identity; owner→agent routing; and that a publish, pairing or grant request arrived from the owner's own session with an approval bound to the exact action.

**Device authority crosses as an assertion, not as the device's credential.** A device presents its JWT to the relay origin and the relay verifies it against configured issuer keys and grants — the ceiling stays where the agent cannot rewrite it. What then crosses to the pod is a relay-signed assertion of *what was admitted*: this subject, this agent, this operation and this turn, `(owner, agent, action, turnId)`. The device's bearer never crosses, because forwarding it would let a compromised pod replay one device token against any other agent where the same subject holds a grant. A submission also carries the turn's admission token, so a privileged operation — `runtime_exec` above all — still has the token it requires inside a device turn, and the same assertion grammar is what a worker checks before it files the row under `device:<subject>`.

## 2. Data ownership map

| State | Today | After | Slice |
| --- | --- | --- | --- |
| `telegram_state`, `telegram_jobs`, `discord_jobs` | relay SQLite | **relay** — transport only | — |
| `web_turns`, `web_tool_images` | relay SQLite | **worker** | S1 |
| Live turn snapshots | relay memory | **worker** memory | S1 |
| `relay_inbox_questions` | relay SQLite | **worker** — `src/inbox-store.mjs`, with the continuation drainer in `src/inbox-drain.mjs` | S1 |
| `runtime_devices`, device JWKS/grants, Device API | relay | **worker** | S1 |
| `tasks`, `task_inbox_items`, `task_progress`, `task_events` | relay SQLite | **worker** | S2 |
| `task_operations` | relay SQLite | **worker**, narrowed — see §6 | S2 |
| Dashboard drafts | relay SQLite | **worker** | S3 |
| Published dashboard revisions | relay SQLite | **worker** | S5 |
| `relay_inbox` (agent→agent) | relay SQLite | **A2A**, no store | S4 |
| Admission tokens | — | **relay**, stateless | S1 |
| Authority leases | — | **not built** (§1) | — |
| Owners, routes, rooms, peer edges, device policy, login/session | relay config | **relay**, unchanged | — |
| Work sessions, MCP config, blueprints, checkpoints | already worker | unchanged | — |

After S4 the relay's durable state is exactly three transport tables. Everything else is config or a signature.

## 3. Relay after the split

- **Identity and routing config** — `src/relay-config.mjs` stays. `:66` already permits *zero* owners (it forbids two per agent), and the runtime agent gate at `src/relay.mjs:62-65` requires a browser owner; the work-session gate at `src/relay.mjs:37-59` does the same for its own agents. Both relax in their own slice, since those agents become ordinary once their state moves.
- **Messaging transports** — `pollTelegram`, `drain`, `runDiscord`, queues, route re-validation, typing, voice, image attachments, rooms. Unchanged except the middle: it submits a turn to the worker under a namespaced principal (`telegram:<id>`, `discord:<id>`) and reports the reply.
- **Admission tokens** — minted at the proxy, the messaging loop and the Device API; verified by the worker. Rotation is a relay secret rotation, fail-closed. The device ingress mints two, never one: the assertion of what it admitted, and the admission for the turn that submission opens.
- **Stateless proxy** — owner mapped to their own agent, paths forwarded, no queue and no row. **A different path is not a different origin**: allowlisted routes/methods/content types, `X-Content-Type-Options: nosniff`, never worker content as `text/html`, inbound identity headers stripped and re-injected.
- **Notification intake** — `POST /v1/notify`, worker-authenticated, idempotent by key, destination validated against routes, enqueued durably. This is the only path by which an agent reaches a transport.
- **Static shell, sign-in/session, `/healthz` (reporting a protocol version), `/desktop/`, `/mcp/oauth/callback`** — unchanged.
- **Not here any more**: turn rows, tool images, live snapshots, Inbox questions, dashboard drafts or publications, task ledger, task scheduler loop, device grants, runtime registry, Device API, `/v1/runtime/execute`.

## 4. Worker API

Existing: `PUT|GET /v1/turns/:id`, `GET /v1/work-sessions/:scope[/:id]`, `GET|PUT|POST /v1/mcp*`, `GET /v1/capabilities`, `POST /v1/tasks/:id/{executions,executions/v2,resume,cancel}`, `GET /v1/tasks/:id/transcript`, `GET /healthz`.

Added or moved in:

```
GET    /v1/session                     identity, owners, capabilities
GET    /v1/conversations               owner-scoped list
GET    /v1/conversations/:id/turns     history
PUT    /v1/turns/:id                   records the row; requires owner + admission headers
GET    /v1/turns/:id/scope             owner + client-visible ID a relay-scoped turn key belongs to
GET    /v1/turns/:id/live              moved from relay memory
GET    /v1/turns/:id/images/:index     moved from relay store
GET    /v1/sessions                    Sessions projection
GET    /v1/sessions/:id                one Sessions entry, with its transcript
GET    /v1/inbox                       Inbox questions, owner-scoped
POST   /v1/inbox/:id/respond           answer or decline; idempotent receipt
GET    /v1/tasks                       ledger list, view and history
POST   /v1/tasks                       create
POST   /v1/tasks/:id/{cancel,run-now}  cancel fences late work; run-now is eligibility
GET    /v1/tasks/events                notices for the next turn
POST   /v1/dashboard/draft             draft write
GET    /v1/dashboard                   draft + published state
POST   /v1/dashboard/{publish,rollback} owner-approval bound
POST   /v1/device/turns                principal device:<subject>, scoped
GET    /v1/device/turns/:id            scoped
POST   /v1/runtime/execute             moved from relay; verified locally
POST   /v1/runtime/{enrol,revoke}      owner-approval bound
```

### Contracts

**Turn admission.** `PUT /v1/turns/:id` carries `x-manolo-owner` (asserted by the proxy, never client-supplied) and `x-manolo-admission`. The owner is a *principal*, not a free-form name: a browser owner is a bare name and may not contain `:` at all, while a messaging or device turn is filed under `telegram:<id>`, `discord:<id>` or `device:<subject>`. The namespacing is load-bearing — before it, a messaging turn's owner was the bare transport user id, which was also a legal browser owner name, so a Telegram user's history was readable by an unrelated browser owner configured on the same agent. `:id` is the client-generated, relay-scoped id; a retry with identical text is idempotent, different text is `409 turn_exists`. Verification order in the worker: signature → payload matches request, agent and input digest → admit. No lease step exists.

**Two turn ids, on purpose.** `:id` is the relay-scoped key: it is what the admission token binds, what Pi admits the turn under, and what keeps two owners' identical client IDs apart in one worker's turn table. The body's `clientId` is the turn the owner was shown, and it is what the worker's row records as `client_id` - so every read addressed by the browser, and every history entry, names the ID the browser generated. A read (`GET /v1/turns/:id`, `/live`, `/images/:index`) is addressed by that client-visible ID. `GET /v1/turns/:id/scope` is the one lookup by the scoped key, and it exists because the relay keeps Task and Inbox-question rows scoped to a turn whose state now lives here; the relay still applies its own owner→agent config to the answer, so the worker cannot attribute work to an owner the relay does not address.

**Device assertion.** `POST /v1/device/turns` and `GET /v1/device/turns/:id` carry `x-manolo-device`: a relay-signed claim of `(owner, agent, action, turnId)`, where `action` is `device.submit` or `device.get`, so an assertion to submit can never be spent on a read. The worker verifies it with public keys it cannot mint with, checks the turn is `device:<subject>`'s own, and answers with the Device API's unchanged wire. A submission also carries `x-manolo-admission`, bound to the same relay-scoped turn key; that is the token `runtime_exec` presents inside a device turn.

**Runtime execution.** `POST /v1/runtime/execute` carries the admission token plus a target. The worker verifies the token, checks liveness against the **turn service's authoritative submission state** for that turn - the same answer `GET /v1/turns/:id` gives, never this worker's projection row - checks the pairing record, then dispatches. A completed turn is refused because the service says its submission is over, not because a relay lease said so, and a lookup that fails refuses too.

**Execution authority is the admission's, not any valid token.** The token that may authorise an execution is only the one **stored at admission**, bound to that submission: a token minted later for the same turn - which a relay that re-mints on a replayed `PUT` can produce at any time while the turn is pending - is refused for execution, and a stored token's absence refuses as well. So the authority spent is always the one the admission carried, and the per-invocation receipt only has to outlive that single token: `RECEIPT_TTL_MS = MAX_TTL_MS + 2 * MAX_SKEW_MS`, which covers a worker clock behind the relay's at both ends of the window. The in-pod `runtime_exec` tool presents the stored token, so it works identically; the token is never a turn field, never logged and never returned. **This dispatch is gated off by default** (`MANOLO_RUNTIME_EXEC=off`, §13.16): the wire, the checks and the token are all unchanged and only the dispatch is refused, so S1b can turn it back on without touching the contract.

**Inbox response.** `POST /v1/inbox/:id/respond` body `{answer}` or `{decline:true}`; one transaction commits `{question, answer, judgedBy, continuationId, resume{taskId, executionId, runnable}}`. The paused attempt is fenced at pause. `409 question_closed` on expired/cancelled/conflicting.

**Notification.** `POST /v1/notify` `{key, transport, target, text}`; `key` is the idempotency scope; `202` means durably enqueued and anything else is retried by the worker's outbox.

**Approval.** Publish, pairing and grants carry a relay-issued approval bound to the action digest, so the worker can prove the owner sanctioned *this* content or *this* device, not merely that an owner was signed in. A pairing approval is minted only over a claim the owner was shown: the device's name and the fingerprint of its key, recorded by the worker when the companion presented the code (`GET /api/runtimes/pending`, `POST /api/runtimes/pending/:pairingId/{approve,deny}`). The relay never signs pairing fields an owner has not seen, and the device key never leaves the relay and the pod.

**The relay is the authority for a pairing, and for the claim id.** Two things follow, and both are the relay's because it is the only component that knows who is asking. First, **`pairingId` is minted by the relay**: the worker's own id names nothing to it and is kept only to withdraw the claim the worker recorded, so a stale browser click can only decide the claim the owner was shown, never make the relay sign material for a device nobody confirmed. The recorded claim is frozen when it is made, and decisions on it are serialized, so two approvals cannot delete each other's result and a late `428` cannot unsettle one. Second, **a worker's `200` is not an approval**: enrolment success reaches the companion only for a claim this relay approved itself and holds the settled result of (approve → relay retries → worker `200` → relay caches → the companion's retry collects it). A `200` for an enrolment no approval covered is refused to the companion and logged once, without key material - otherwise a compromised worker could activate a machine on a household agent by answering success, and a still-pending claim could pair anything.

**Where each control is enforced**, because a check inside the agent's own process is a guard rail, not a control: the **device ceiling** is checked at the relay's device ingress (a signature plus configured config — no state); **peer reachability** is `NetworkPolicy` plus a receiver-side credential; **what a companion will actually run** is decided by the companion, under a restricted identity and a local allowlist; and **what the household sees** is decided by the relay shell, which renders only validated content and can hide a publication without asking the worker.

## 5. A2A

Internal only. Wire version **A2A 1.0** (1.0.0, 2026-03-12; 1.0.1, 2026-05-26).

- **Card** at `/.well-known/agent-card.json`: `name`, `description`, `version` (the agent's), `provider`, `supportedInterfaces` `{url, protocolBinding:"JSONRPC", tenant, protocolVersion:"1.0"}` with `url` on the **A2A port**, `capabilities` (`streaming:false`, `pushNotifications:false`), `securitySchemes`/`securityRequirements`, `defaultInputModes`, `defaultOutputModes`, `skills`, `documentationUrl`, `iconUrl`.
- **Methods**: `SendMessage`, `GetTask`, `CancelTask`. `ListTasks`, if offered, is scoped to the caller's own tasks. No streaming, no subscriptions.
- **Binding**: JSON-RPC, `content-type: application/json`.
- **Version**: `A2A-Version: 1.0` on every request; absent means 0.3, so this server returns `VersionNotSupportedError`.
- **Blocking**: send `params.configuration.returnImmediately: true` and poll `GetTask`; the default would hold the connection until terminal.
- **States used**: `SUBMITTED`, `WORKING`, `COMPLETED`, `FAILED`, `CANCELED`, `REJECTED`, `AUTH_REQUIRED`. `INPUT_REQUIRED` and `UNSPECIFIED` recognised, never produced.
- **Idempotency**: dedupe on `(peer, messageId)`; a resend returns the recorded response verbatim — a `Message` stays a `Message`; same key with a different payload is a JSON-RPC error.
- **"Needs a decision"**: the task completes with `metadata: {"manolo.outcome":"needs-decision"}`; the initiator continues the same `contextId` with a new task.

## 6. The task ledger moves into the pod — and the wire disappears

This is the slice that the new baseline changed. Today the relay owns the ledger and the scheduler and the worker executes: `relay.mjs:1449-1453` claims and dispatches; `relay.mjs:997-1072` is a write surface the worker calls back into for `park`, `progress`, `acceptFinish`, `settle`, `block`, `heartbeat`; `task-tools.mjs` carries a `relay()` client, an 8 s relay timeout, retry ladders, and an outbox of block intents awaiting acknowledgement (`task-tools.mjs:87-120`).

**Dies with the wire.** Every column and loop below exists only because the executor and the ledger were in different processes:

| Mechanism | Where | Why it exists | After |
| --- | --- | --- | --- |
| `dispatch_pending`, `dispatch_attempts`, `dispatch_epoch`, `next_at`, `claim_at` | `tasks` | retrying a dispatch across HTTP | gone; claim is one local transaction |
| `heartbeat_at`, `HEARTBEAT_MS` | ledger + worker | remote liveness | gone; liveness is "the session is running" |
| `stop_pending`, `stop_attempts`, `stop_next_at`, `MAX_STOP_ATTEMPTS = 60` | ledger | confirming cancellation across HTTP | gone; cancel is a local transaction |
| `run_fence`, `admission_contract`, `admissionRun()`, `ADMISSION_CONTRACT = 2` | both sides | refusing a late result from a submission a takeover replaced | **split**: the negotiated-contract plumbing goes, the fence stays — see below |
| `task_operations` | ledger | idempotency keys for retried HTTP writes | **kept, narrowed**: create/progress/park still need stable operation IDs and atomic receipts across checkpoint replay |
| `relay()`, `relayState()`, `RELAY_TIMEOUT_MS`, `SETTLE_RETRY_MS`, `BLOCK_REPORT_ATTEMPTS`, `BLOCK_RECOVERY_BACKOFF_MS`, `recoveries` | `task-tools.mjs` | calling back, and recovering when the call failed | gone |
| `CONTINUE_TEXT`, `MAX_CONTINUATIONS` | `task-tools.mjs` | **not** relay comms — same-session workspace recovery after an unavailable workspace | **kept**, with an equivalent durable retry bound |

**What "dies" means precisely: the RPCs die, the obligations do not.** Deleting an interface does not delete the state machine behind it. In particular:

- A **durable start/resume obligation** must still exist, or a crash between claim and admission strands the task; the column can change name, the obligation cannot. Backoff and `next_at` remain as local retry policy, including for an unavailable workspace, and `not_before` stays independent of them.
- `claim_at` ordered pending work and `heartbeat_at` is a *reported timestamp*, not a reaper. The replacement lease needs explicit **renewal** for a long execution and an explicit answer for parked work, which must not expire while a person is deciding.
- Durable **abort debt** survives the stop-retry columns: an unconfirmed stop must remain visible, and the abort of the durable conversation must be reconciled before the task reports `cancelled`.
- `dispatch_epoch` protected against stale completion of an *obligation*, which is a different hazard from a stale submission; the fence below covers the submission half, the claim lease must cover the obligation half.

**Fence precision.** Matching "the current run or higher" is not enough. Inside the committing transaction the caller's **original** submission identity and generation must equal the currently admitted, non-withdrawn one; the lease owner/generation and expiry must match; the operation's own state must permit it; and for resume, the exact pending item and any delivery receipt must match. A workspace *observation* must not withdraw a live run — only a retirement does. A recorded finish must bar replacement and failure, must be recoverable from its own receipt after the lease expires, and must still lose to a cancellation that commits before settlement.

**Notice binding.** A notice must be selected and stamped in the admission commit of the submission that carries it, not afterwards, and must be bound to that submission rather than to the conversation. A `POST /v1/notify` key dedupes the *enqueue*; it cannot close the window where a transport accepted the message and the process died before recording it.

**Restart transitions that need their own test.** Claim→admission, park→answer, answer→admission, execution→result, result→finish, cancel→abort. Two of these have no natural retry: the child has **already finished** but the ledger commit never landed (reconcile the durable result before reclaiming, without re-running work or re-checking accepted Git evidence), and an answer committed before Pi checkpointed the park (re-drive the same item, never a new child). Gate replay on the tombstone itself: startup currently resumes the harness before task recovery runs, and tombstone and abort are separate facts, not one.
| `/v1/tasks/:id/{executions,executions/v2,resume,cancel,transcript}` | worker | the relay driving an executor | gone |
| `POST /v1/tasks/…` write surface, scheduler loop, `dueDispatch`/`claim`/`ackDispatch` | relay | owning the ledger | gone |

**Survives with identical semantics.** The statuses (`queued`, `running`, `waiting`, `done`, `failed`, `cancelled`), `taskView`, blueprint and profile snapshots and their verification, `finish_required` and `acceptFinish`, PR evidence validation, one open item per task (`task_inbox_open` unique index), progress history, and notices.

**The fence is not a lease.** One writer removes the *negotiation*, not the ordering hazard: resume can admit a newer submission under the **same** execution id, and a late report from the replaced submission must not settle the task — `acceptFinish`, `settle` and `park` all reject a withdrawn run today (`task-store.mjs:504-507,522,606,624`). Pi Durable also replays submissions after a restart (`worker.mjs:856-859`). So the submission counter survives as a monotonic per-execution fence, checked **inside** the committing transaction together with task state, execution id and an unexpired claim lease. A lease alone is time-based and cannot fence a stale writer that arrives early.

**Create-time verification moves too, and it must.** The relay today enforces the blueprint snapshot, the profile binding, the review binding, the structured-task no-bare-success rule and the Git handoff checks (`relay.mjs:889-944`; `task-store.mjs:611-624,663-675`; `task-git.mjs:506-559`). The `finish` tool alone cannot enforce them. Each moves into the worker's own create/settle path, not just the ledger's SQL.

**Notice delivery must be re-anchored.** Only the relay's dispatcher stamps `task_events.delivered_at`/`turn_id` today, when it injects notices into a turn (`relay.mjs:1200-1211`; injection at `:1206-1209`). Keeping the table preserves history, not delivery. In the new design the worker stamps delivery when it admits the turn that carries the notices, in the same transaction, so the existing once-only assertion (the next turn gets them, the one after does not) still holds.

**Three things stay, deliberately.** A **claim lease**, so a crash mid-execution is reclaimable locally. The **submission fence**, so a replaced submission cannot settle. `task_events`, because a notice must survive until the conversation's next turn; its delivery gains one path, `POST /v1/notify`, for notices that must reach a transport.

**Restart protocol, stated once because it is where the wire's guarantees went:** a claim is one transaction that either admits the execution or persists a start/resume intent with a stable identity; startup reconciles live intents and reattaches to recovered submissions before anything is reclaimed, renewed or mutated. A cancellation commits a tombstone checked before replay and before admission, and the abort of the durable conversation is reconciled before the task reports `cancelled`; repeated cancellation is harmless, and cancellation still wins over an accepted finish (`task-store.mjs:773-817`). Any mutation is conditional on task state, execution id, fence and lease all matching inside the same transaction, and tool effects carry their own key so a replayed submission cannot repeat an outward action.

**Not kept**, by decision: no cross-agent atomic claim, and no rule forcing a peer to publish truthfully. Cross-agent dependencies expire via `deadline_at` and fence late replies locally.

## 7. Inbox with a resolver

A question carries a conversation, a task, a prompt, a status, an expiry and who judged it answered.

- **Web:** the owner answers in the workspace.
- **Messaging:** the conversation reports "task blocked on a decision"; the owner answers in the thread or later in the web Inbox.
- **A delegated agent** returns an A2A message saying it needs a decision; the initiating conversation decides whether that becomes an Inbox question to its own owner.
- **User-less agents** (family, voice) resolve their own questions, or hand them to their initiator.

**A task may only pause if its resolver is reachable** — otherwise it terminates with a "needs decision" notice through `POST /v1/notify` into a configured household channel, and expires visibly rather than silently.

**Attribution is judged, not mechanically bound.** The orchestrator makes the judgement, because it is the only participant that knows what "Tuesday" answers; the receipt records it, so an identical retry returns the same receipt. Two open questions on one conversation is the case to test.

**Privileged effects need exact-action approval**, separate from turn authority: publishing, pairing a device, granting access. The token says the owner authorised the turn; the approval says the owner approved *this*.

## 8. Failure semantics

| Event | Behaviour |
| --- | --- |
| Worker down, web submit | 503; the browser keeps text **and** the persisted turn id. **The queued-turn-survives-relay-restart guarantee is gone** — accepted. |
| Worker down, messaging | The relay's queue retries and delivers when the worker returns. |
| Browser closed mid-turn | Turn completes on the worker; reload resumes. |
| Worker restart mid-turn | Pi Durable decides; no relay retry loop exists to resurrect it. |
| **Relay restart** | Sessions die; in-flight proxied requests fail; a messaging pause resumes from the durable cursor. **No agent state is at risk** — the relay holds none, and there is no lease table to lose. |
| A task claimed, then the worker dies | A local claim lease expires and the next claim reclaims it. No epoch, no relay. |
| A task claimed with an unrecoverable side effect | The attempt records an unknown outcome and opens a review item instead of repeating the action. |
| Ambiguous Telegram delivery | Pre-existing window (`relay.mjs:1163-1168`): a rare duplicate in the thread. Accepted; worker dedupe cannot close it. |
| Device/runtime call with a stale token, unpairing, or during an outage | Refused locally in the pod; fail closed, never assumed. |
| Worker version skew across a rollout | `/healthz` on both components reports `{status, component, protocol}` from one constant (`src/protocol.mjs`). When a worker reports a version the relay does not speak, the relay refuses to proxy **or** dispatch: `503 {error: "protocol_skew", protocol: <relay's>, worker: <reported>}`. Compatible answers are short-cached for 30 s and refusals for 2 s, so a rollout is noticed in seconds without a relay restart and no refusal is cached forever. A worker that reports no version is not skew — it is older than the contract, or down — and the request itself refuses it with the answer that surface already used. |
| A transport user id that spells an owner name | A messaging turn's owner used to be the bare transport user id, which was also a legal browser owner name | Principals are namespaced (`telegram:<id>`, `discord:<id>`), a browser owner name may not contain `:`, and every owner assertion is checked against one grammar (`src/principal.mjs`) rather than a per-module copy. |

### Handoff windows

| Window | Risk | Closure |
| --- | --- | --- |
| Worker commits admission, proxy dies before replying | Browser never learns the turn was accepted | The browser persists the id it generated; admission is keyed by it; reconnect reads `GET /v1/turns/:id`. Today the id lives only in tab memory. |
| Two tabs submit concurrently | Relay serialisation is gone | One transaction with a conversation-scoped mutation guard; define which queued turn may publish a live snapshot. |
| Pause + item + notice | Item without notice, or notice without item | **Not** a cross-store commit. The worker commits pause + item + outbox row; an outbox drainer calls `POST /v1/notify` idempotently until acknowledged. |
| Claim committed, execution not started | Slot stranded | Local claim lease with a deadline. |
| Execution finished, result not linked | Duplicate execution *and* duplicate effect | `execution_id` fences the result; an effect key dedupes the outward action; an unknown outcome opens a review item. |
| `SendMessage` sent, response lost | Sender cannot tell whether the peer accepted | Dedupe on `(peer, messageId)`; the resend returns the recorded response. |
| Publish confirmed, draft changed underneath | Owner confirmed bytes the agent has replaced | Preview snapshots bytes and digest; publication binds the digest; mismatch is `409`. |

## 9. What gets deleted

**S1**: the relay's turn store (`web_turns`, `web_tool_images`, all their statements and indexes), `runWebTurn`, `liveTurns`/`setLive`, `relay_inbox_questions`, `runtime_devices`, the Device API and `/v1/runtime/execute`. Five couplings, all re-verified against `origin/main`: the Inbox-question joins on `turn_id` (`relay-store.mjs:117-124`); tool images keyed through the turn (`:138-140,269-288`); `runtime-relay.mjs:23` preparing a `web_turns` query at construction; the device hooks (`relay.mjs:111-118`) and the Sessions parent-id resolution (`:415-441`, called at `:784-785`); and Task scoping through `taskTurnScope`/`webTurnRow` (`:194-199`, called at `:918,949,961,980`), where task creation **records** `originTurnId` after that lookup (`:918-940`) rather than searching by it. Task notices ride web admission and are stamped at `:1200-1211`; runtime target injection is at `:1209`.

**S2**: the entire relay↔worker task protocol listed in §6, plus the relay's task scheduler loop and write surface.

**S5**: the relay stops opening dashboard tables and drops the agent draft HTTP hop. Owner dashboard URLs stay as worker proxies.

**S4**: `relay_inbox` and `POST /v1/inbox`, replaced by A2A.

**Tests that change meaning rather than moving**: `test/relay.test.mjs:436-455` proves a turn parked *before worker admission* survives a relay `SIGKILL` — the guarantee being removed, so replace the assertion. `:676-702` proves an Inbox answer creates one new chat turn; true through S1, replaced in S3. The four task test files (`task-flow`, `task-boundaries`, `task-blueprint-flow`, `web-tasks`, ~4,400 lines) shrink substantially at S2, because the protocol-ordering cases they encode stop existing — that is the single largest test change in this plan and it deserves its own review.

## 10. Slices

**S1 — everything the agent does is in the agent's pod, behind the old entrypoints.** Turn store, tool images, live, Inbox-question storage (`src/inbox-store.mjs`, which commits the continuation an answer owes in the same transaction as its receipt, and `src/inbox-drain.mjs`, which admits it and cannot take the worker down), sessions projection, Device API and runtime execution; admission tokens; the relay proxy, `POST /v1/notify`, and a versioned `/healthz`. S1 is deliberately **compatibility-only**: existing Task and Inbox behaviour must keep working through it (task CRUD resolved via the worker instead of `webTurnRow`, notices still injected on the next turn, the device and runtime wire routes unchanged in shape). It is not the slice where new scheduler or resolver semantics appear.
Acceptance: an owner cannot read another owner's turns through the list **or** any direct path; images and live render; reload after a worker restart shows the same history; a relay restart loses nothing; the relay boots with `runtimeAgent` set; a completed turn is refused an execution, an unpairing is refused, and runtime **command execution is gated off by default** (§13.16) — a gated worker refuses with `503 runtime_exec_disabled` and runs nothing, and with the gate explicitly enabled a valid `runtime_exec` still executes; a pre-existing runtime companion keeps working against the unchanged origin and re-enrols once, and an interrupted command is never replayed; a worker reporting a protocol version the relay does not speak is refused with `503 protocol_skew` instead of being half-served; a pending enrolment (single-use, short-lived, process-local) is parked as a claim and pairs nothing until the owner confirms the device's name and key fingerprint, and it dies on worker restart; two device subjects with colliding ids stay separate; a stale token is refused.

**S2 — the task ledger moves into the pod.** Delete the wire (§6), keep the semantics, replace the negotiated admission contract with a local submission fence, keep the claim lease, `task_operations` (narrowed) and `task_events` with delivery stamped on local admission.
Acceptance: a claim cannot be double-claimed; an expired claim lease is reclaimed locally; a replaced submission cannot settle (fence, not lease); cancellation tombstones before replay, reconciles the abort before reporting stopped, is idempotent, and beats an accepted finish; a replayed submission cannot repeat a tool effect; park → answer → resume is one transaction chain and a restart mid-chain yields exactly one continuation; create-time blueprint/profile/review/Git validation still rejects what the relay rejected; a notice survives to the next turn and reaches a transport through `POST /v1/notify` exactly once, and not twice; the four task test files are rewritten to the new recovery model, not deleted.

**S3 — Inbox semantics.** Judged resolver with recorded receipts, expiry, reachability — applied to **both** Inbox paths, which are currently different mechanisms: `task_inbox_items` already resumes the same task (`task-store.mjs:689-719`; `relay.mjs:1277-1299`), while a web chat question (`relay_inbox_questions`) still creates a **new chat turn**. S3 unifies them on same-task resume and records the judgement.
Acceptance: one answer commits once across a restart; identical retry returns the recorded receipt; two open questions cannot be resolved by one ambiguous reply; a task with no reachable resolver never pauses silently; a web chat question resumes its task rather than opening a new turn.

**S4 — A2A.** Card, `SendMessage`/`GetTask`/`CancelTask`, per-edge credentials, peer dedupe, version rejection; removes `relay_inbox`.

**S5 — dashboards fully in the pod (shipped independently of S3/S4).** Drafts and published revisions live in the agent's `dashboard.sqlite`. The owner previews relay-validated plain text. Publish and rollback require an approval signed by the relay over the action, owner, agent, target revision, preview digest and current publication. The worker checks the digest and current publication in the same transaction as the write. Existing relay dashboard rows are not migrated. This moves no messaging state and does not make the combined relay rollable.

**Rollback.** S1 and S2 are one-way once they take live writes. The offline PVC is a hostage, not a restore: it cannot recover worker-only writes and may reinstate stale policy. After the switch, recover forward. S4/S5 reversals are feature reversals on the new architecture.

## 11. Deployment

- Keep the surviving agent's id and PVC; add `family`/`voice` as new agents on fresh volumes — a store is bound to its identity.
- **One cutover after S1**, staged: compatible workers, dark routes behind the unchanged entrypoints, quiesce **both transport admissions and running Tasks**, drain transport jobs, and either resolve or explicitly carry forward outstanding Task items and receipts. Rehearse the switch on a copied store, not on the household's live one. Then switch, then smoke-test web/messaging/voice/device including a pre-existing runtime companion. S2 onward land as ordinary changes.
- First hour: cookie users sign in again; open tabs lose history and images; open decisions are lost; an in-flight runtime enrolment must be redone, and every paired companion re-enrols once (below).
- Per-agent Services exist (`workloads.yaml:439-455`); the card must advertise the **A2A port**, not 8081.
- Worker ingress admits only the relay today (`:484-494`); peer A2A needs a directed rule, and A2A must not share 8081 with the admin API (`NetworkPolicy` is port-level). Note the policy's existing fifth-rule pattern already selects `manolo.lan/component: worker`, so peer ingress is a rule addition, not a redesign.
- Peer edges move from `relay.json` `inbox` to Helm; `relay.json` requires an `inbox` array (`relay-config.mjs:38,68`), so this is a schema change. Env-injected secrets do not refresh in running pods.
- The admission key is a relay secret with its own rotation; rotating it invalidates outstanding tokens, which is fail-closed. Publish keys by `kid` so a planned rotation can overlap.
- **What each component is started with, because it is now the whole trust boundary:**
  - **Relay** — `MANOLO_ADMISSION_PRIVATE_KEY` from the relay Secret (never a value in the chart), `MANOLO_ADMISSION_KID` (its published id), and the config it already had: `MANOLO_RELAY_CONFIG`, owners, routes, rooms and `MANOLO_RUNTIME_AGENT`. Its device ingress reads `MANOLO_DEVICE_CONFIG` from an operator-mounted document — the chart does not render one, because that ceiling also names the issuer keys the relay verifies.
  - **Worker** — `MANOLO_ADMISSION_PUBLIC_KEYS` (the published half **only**), `MANOLO_OWNERS` (the principals it acts for, namespaced), `MANOLO_DEVICE_CONFIG` when it serves the Device API, and `MANOLO_RUNTIME_AGENT` set to its own id when it is the runtime agent. **A worker needs no private key**: it verifies owner authority and cannot mint it. A chart that rendered signing material into a worker would hand every pod the relay's exclusive power, so the chart fails the render if the published set carries a private JWK.
- **Existing runtime pairings are not migrated.** The registry, the pairing keys and the grants move with the state, so a companion that was paired before the cutover has to **re-enrol once** after it. That is an accepted consequence, not a defect: a pre-existing companion keeps working against the unchanged origin, and re-enrols once. Carrying pairings across would mean reading relay state into a pod and certifying the result — the restore problem in §13.11 in miniature.
- The `manolo-runtimes` Service used to render twice (two identical blocks); the chart now emits it once, and a deploy test asserts every Service name is unique.
- **Restore quarantine.** A restored PVC cannot certify its own revocations, so a restore brings the agent up with runtime ingress and publications disabled until pairings are re-established and published content reviewed. This is a deployment gate, not advice.

## 12. Deferred

MCP proxying for access control; WhatsApp as a transport; external A2A peers; streaming/subscriptions; migrating existing state (the cutover discards turn, inbox-question, task, dashboard, live and runtime-pairing state; transport queues and config are retained, and companions re-enrol, §11).

## 13. Risks

1. **An agent can lie** about its own work, including marking its own task complete. Accepted — owner authority never depends on its answers.
2. **An agent can break itself**, and now also **control what the household sees**: published dashboards live in its pod, so a compromised or wrong agent publishes what it likes. The relay can require an owner approval bound to the exact bytes, but it cannot stop the pod from storing something else afterwards.
3. **An agent controls its own paired devices.** Pairing is owner-approved and relay-signed; after that, the pod may command that device freely. A revocation takes effect only if the pod honours it.
4. **Cross-agent work is best-effort**, bounded by dependency expiry.
5. **One pod per conversation**: an agent's work is unavailable while that agent is unavailable. No warm standby.
6. **The relay is a single point** for web access, messaging ingress and admission. Narrower than today; its compromise is a household-level compromise, as it already was for credentials.
7. **A peer credential is a capability and its holder has `bash`**; mitigations are directional audience-scoped credentials and scoped `GetTask`/`CancelTask`.
8. **Replay** of a peer message or a turn token: dedupe on `(peer, messageId)`; tokens are bound to one turn, one agent and one input digest.
9. **A peer result is an injection channel** into a more privileged agent: peer provenance is never owner authority, and privileged effects need exact-action approval.
10. **Peer-driven growth**: per-peer byte/rate/task caps and retention.
11. **Restoring a PVC can resurrect access the owner revoked.** Pairing and dashboard state live on the same volume as the agent's own working files, so a rollback to an older snapshot restores pairings and publications that were retracted after it. Recovery from a snapshot is a security event, not a convenience.
12. **A paired runtime is unattended shell access**, with the companion user's filesystem permissions — not merely a grant to a device. Cheapest controls that do not reintroduce relay state: run the companion under a restricted identity, require local confirmation for commands outside a narrow allowlist, and keep an owner stop control that does not depend on the worker.
13. **A dashboard is household-visible content**, so a wrong or compromised agent can display false instructions even in plain text. Cheapest controls: keep rendering and validation trusted, label autonomous publications as autonomous, and give the owner a hide switch served by the relay shell rather than by the worker.
14. **Config is a ceiling, not a mirror.** If per-agent grants become pod-owned they must be a local restriction *within* the operator's configured maximum, never a second authority that can widen it. The same applies to peer edges.
15. **A gate inside the agent's own process is not enforcement.** The device ceiling, peer reachability and runtime limits must be checked somewhere the agent cannot rewrite: the relay's ingress for device calls (a signature plus config — no state), directional `NetworkPolicy` for peers, and the companion itself for what it will run. §4 names these as the enforcement points; a check inside the worker is a guard rail, not a control. **Pairing is where this constraint bites hardest, so it is built the other way round.** The worker records the claim a live code collects, the relay shows the owner the name that device claims and a short fingerprint of its key — never the key — and mints the approval only after the owner confirms *that* claim; the worker then verifies the approval against the claim it recorded, not against the enrolment body, and a body that differs from the recorded claim is refused. So the relay signs only material it has already displayed, and a stolen code pairs nothing until a person says which device they are looking at.
16. **Runtime execution authority is not yet trusted to the pod by default, so `runtime_exec` is gated off.** S1 named three ways a pod could obtain an execution the owner did not sanction in that act: the pairing approval was minted over fields the worker supplies; a relayed `execute` could fall back to the token stored with the turn rather than one presented for this invocation; and liveness was answered from a projection rather than from the turn service. **S1b has closed all three**, each with its own test, and none of them was closed by trusting the pod more: pairing success is now the relay's own approved claim and the claim id is the relay's (§4 "Approval"); an execution spends only the token stored at admission, and a token minted later is refused (§4 "Runtime execution"); and liveness is the turn service's authoritative submission state (§1). The gate **stays off by default** (`MANOLO_RUNTIME_EXEC=off`, chart `runtimeExec: off`) because turning it on is a deployment decision, not a bug fix: an operator enables one agent, watches `runtime_exec` on a household machine, and has a stop control (unpairing) that does not depend on the pod. A refused execution is `503 runtime_exec_disabled`, never a dispatch and never a silent failure; enrolment, polling, the inventory and revocation keep working either way. The wire changed with this slice, so it is a protocol version apart from S1 (§14.23).

**What is still owed before an operator enables it.** Review of S1b left four items open, all inside the gated path and none reachable while the gate is off or while no `runtimeAgent` is configured. They are recorded rather than fixed, because the remaining work is in a feature this deployment does not run:

- a worker `428` that arrives after a claim was decided can, in one ordering, be answered with a settled result whose name and key differ from the claimant's, and a late park can re-create a denied claim;
- recovery stops at the relay's cache: if the worker commits the pairing but its answer never reaches the relay, or the companion loses its own answer, a registered device can be stranded;
- the per-claim decision queue is bounded in effect but not in depth, so authenticated requests can accumulate behind one claim;
- the shipped companion does not print the fingerprint the owner approves, so the owner cannot distinguish the intended device from another caller using the same name.

Until those are closed, enabling the gate is a deliberate operator choice for one agent with a stop control that does not depend on the pod.

## 14. Decisions on record

| # | Decision | Applied |
| --- | --- | --- |
| 1 | Pause/resume built once, not as half a feature | S3 ships the whole chain (§10) |
| 2 | Attribution judged by the orchestrator, recorded | §7 |
| 3 | Owner authority preserved | §1 "owner authority"; §7 |
| 4 | A2A latest released line (1.0) | §5 |
| 5 | Peer relays ordinary decisions; privileged effects need direct confirmation | §7 |
| 6 | Cross-agent dependencies expire and fence | §6 |
| 7 | Keep the survivor's id and PVC; add `family`/`voice` fresh | §11 |
| 8 | Runtime authority from relay-minted proof, never a worker claim | §1; §4 |
| 9 | Dashboard publication bound to a previewed digest, in its own slice | S5 |
| 10 | One announced cutover; S1/S2 one-way; recover forward | §10; §11 |
| 11 | **All agent state in the pod; the relay holds state only for transports** | §1; §2 |
| 12 | **The task ledger moves into the pod, deleting the relay↔worker task protocol** | §6; S2 |
| 13 | **No authority leases** — they were a bridge to a destination being deleted | §1 |
| 14 | Device API and runtime execution move in S1, not last, so the lease is never needed | S1 |
| 15 | **Admission tokens are asymmetric** — an HMAC would put the signing secret in every verifying pod | §1 |
| 16 | **The submission fence survives the wire; only the negotiated contract dies** | §6; S2 |
| 17 | **Cutover is a compatibility-only S1, rehearsed on a copied store, with Tasks quiesced as well as transports** | §10; §11 |
| 18 | **Existing runtime pairings are not migrated**: a companion re-enrols once, because pairing state is the pod's own and carrying it across would certify relay state into a pod | §10; §11; §12 |
| 19 | **`/healthz` carries a protocol version and the relay refuses a worker it cannot speak to**, short-cached in both directions | §3; §8 |
| 20 | **Runtime execution is gated off by default** (`MANOLO_RUNTIME_EXEC=off`, chart `runtimeExec: off`); a refusal is `503 runtime_exec_disabled`, enrolment and polling are unaffected, and S1b closed all three reasons for the gate so what remains is the operator's own decision to enable one agent (§13.16) | §10/S1 acceptance; §13.16 |
| 21 | **A failed or version-less protocol probe is `unknown`, never `compatible`**, and is re-probed within seconds so an unreachable worker is not trusted for the compatible window | §3; §8 |
| 22 | **Pairing is owner-confirmed against the device name and key fingerprint**, and the relay never signs pairing fields the owner has not seen: the worker records the claim, the relay shows name + fingerprint (never the key) and mints on approval, and the worker verifies the approval against its recorded claim rather than the request body | §1; §4 "Approval"; §13.15; §13.16 |
| 23 | **The wire version moves to `2` for S1b**, because the slices disagree about what a pairing success *is*: an S1 worker forwards its own `200`, an S1b relay reports success only for a claim it approved. Both advertised `1`, so neither could refuse the other; a worker reporting `1` under a `2` relay (and the reverse, on a rollback) is `503 protocol_skew` | §3; §8; §13.16; `src/protocol.mjs` |
| 24 | **The relay owns the pairing claim id and is the authority for enrolment success**, and execution spends only the admission token stored with the turn: a worker `200` no approval covered is refused to the companion and logged once without key material, and a token minted later for the same turn is refused for execution | §4 "Approval", "Runtime execution"; §13.15 |
