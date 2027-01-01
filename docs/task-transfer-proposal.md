# In-flight Task ownership (#54) — design only

The [board](../assistant/task-board.md) supervises work; moving a card, opening a session or changing a chat label cannot transfer it. Keep the [continuity design](assistant-continuity.md) for private identity, immutable origins and delivery receipts. This proposal adds one mutable relationship, not another executor.

## Choose the smaller change

- **Same Conversation, new delivery destination:** keep the Conversation and Task graph. The authenticated home owner confirms a separately verified private destination and expected route revision. Recheck account, audience, thread and scope, then increment the revision. Fence old send tickets; route only undelivered, permitted notices. Do not copy history, broaden access or resend completed messages. Web → Telegram would need a verified adapter first; a label is insufficient.
- **New supervising Conversation or replacement Orchestrator:** only if responsibility must move, explicitly transfer selected in-flight children to a running parent pinned to the target Conversation. Leave delivery unchanged. If both changes are needed, require both reviews and pause delivery while either binding is invalid. No automatic transfer on disappearance or restart.

## Commit rule

The owner reviews exact child IDs, old and new parent and Conversation IDs, current ownership epochs and pending responsibilities. Bind a unique command ID to those fields, actor, home, reason and authorization generation. Recheck authenticated owner, private scope, active endpoints and permissions at commit; no authority by reply, shared view or possession of an ID. Deny missing ancestry, self/descendant cycles, stale versions, different owners or homes and unresolved sends. Walk both supervisor chains to an explicit null parent. Reject missing or ambiguous records, absent parent fields, repeated IDs and inactive ancestors. The replacement must be outside the retiring supervisor’s entire subtree, even branches not moving. Serialize graph validation with competing moves and cancellations, including ancestor changes. Require unique Task, run, event and command IDs within their respective scopes. Resolve each requested child exactly once and validate the whole batch before changing any edge. Reject missing or duplicate children and ambiguous receipts, including on replay.

In one durable transaction, change only each direct child's supervising parent and increment its epoch. Preserve original requester, parent and Conversation, Task and execution IDs, worker, transcript, progress and descendants. Append an immutable change receipt with sequence, time, command binding and before/after epochs. Exact authorized retry returns that receipt without changing state; conflicting reuse fails. Fence stale management requests at execution, not just enqueue. Never relaunch the worker. If native authority and the receipt cannot be fenced together, refuse the move.

## Which operation wins?

| Race | Serialized outcome |
| --- | --- |
| Child finishes | A root completes without a parent wake; owner-facing result delivery is separate and outside the model. Finish first: terminal child blocks the batch; its one final wake stays with the old parent. Drain it before retiring that parent and review remaining children anew. Transfer first: completion by stable run ID resolves the new parent, not a cached callback address. |
| Inbox question, queued wake or notice | Keep one durable event per Task, run, kind and source sequence. Resolve the current parent and authorized audience on claim; check epoch, route revision and live recipient ancestry again on consume. Preserve the human respondent and action scope. Reject stale answers; re-present the same unresolved request to its authorized respondent, never convert it to approval. Hold incompatible audiences for owner review. Settled events stay settled. |
| Parent cancellation | Cancellation first fences transfer and explicitly withdraws obsolete pending requests, preserving receipts. Transfer first excludes moved children from the old cascade. Revalidate each edge and epoch before a stop; stale stop jobs fail. Before retiring any supervisor in the cascade, drain completed children’s pending notices and wakes and reconcile uncertain claims. Block the entire retirement if unresolved; never withdraw a final wake as obsolete. |
| Crash or uncertain delivery | Reopen the last commit and deduplicate command and event IDs. Resolve unclaimed events against current bindings. A claimed external send without reliable settlement blocks affected moves and retries until reconciled by evidence or owner review. Never infer non-delivery or replay a prompt. Local uniqueness is not exactly-once transport. |

## Executable design check

Run `mise exec -- node --test test/task-transfer-model.test.mjs`. The [finite model](../test/task-transfer-model.test.mjs) uses invented tasks, a fixed owner and two mock surfaces. It exercises both serial orders, stale tickets, batch failure, replay and JSON round trips at commit boundaries. A ticket models supervision, not permission to answer. Cancellation validates the full running subtree in one simulated commit. No native storage, real authentication, channel, scheduler or Task transition is invoked.

Before implementation approval, require independent tests of transaction isolation under concurrent ancestor swaps, stale permissions and revocation, actual restart at each write/send boundary, multi-level cancellation and authorized Inbox reconciliation. The model assumes atomic commits and cannot prove those properties.
