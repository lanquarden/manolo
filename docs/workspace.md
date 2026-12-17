# Use the web workspace

## Sign in

Open the relay URL. The `/login` page signs you in to the worker assigned to
your account. Signing out revokes the session; a relay restart signs everyone
out. Basic Auth remains available for scripts. Use HTTPS for shared access.

The relay uses an in-memory `HttpOnly`, `SameSite=Strict` session cookie with
`Secure` enabled by default. It throttles failed sign-in attempts per address
after ten failures in ten minutes.

### Gateway sign-in

Set Helm `webProxyAuthHeader` (or `MANOLO_PROXY_AUTH_HEADER`) to the identity
header your authenticating gateway sets, for example `x-auth-request-user`.
The header must name a configured owner; duplicate headers are refused. This
bypasses the sign-in form. Enable it only when the gateway strips any
client-supplied copy, sets the verified identity, and is the only way to reach
the relay.

## Infinitary private chat

A dedicated relay can opt in with `MANOLO_INFINITARY_AGENT=private-home`.
Only the configured browser owner of that agent receives `workspace: "infinitary"`
from authenticated `GET /api/session`. This selects the UI, not permissions.
Next checks the session before requesting workspace data: it opens **Private chat**
instead of the Pi workspace for that owner. It does not start Pi reads or the
freshness stream. Neither a URL parameter nor a missing turn endpoint can select
or switch the mode. Other owners keep the Pi workspace described below.
Private chat sends the expected owner and agent in `X-Manolo-Private-Chat`
on turn requests and sign-out. This header cannot authenticate anyone. If a
different account has signed in since the tab opened, the relay refuses the
request before dispatch or sign-out and the tab clears its view.

**Private chat** shows the agent identifier. Type in **Message** and select
**Send**. Questions and replies are plain multiline text; HTML and Markdown
links are not rendered. Use **Sign out** to end a cookie session; sign in
again if the session expires. This view has no Pi Tasks, cards, approvals,
attachments or Inbox. See [local setup](infinitary-worker.md#launch-local-browser-chat).

The page reads your receipt history and checks pending turns by ID. One adapter
turn can be unresolved per stock home, across clients. The browser never
automatically sends a message again on reload, a redirect, a lost reply,
HTTP 409 (the ID conflicts), or HTTP 429 (the home is busy). If the result is
uncertain, check the original receipt and the native conversation before
deciding whether to send anything new. A missing or expired receipt is not
proof that stock did nothing. The tab saves only a receipt ID for recovery, not
message text. If a lookup finds no receipt, **Clear draft** releases the composer
without retrying or cancelling anything. If the home is busy, wait for the pending turn
to finish before choosing to send again.

## Chat

- **Queued** means the worker hasn't accepted the turn yet; **Running** means
  it has. The workspace retries a pending submission after reload. Worker
  restart on the same volume preserves admitted turns.
- While the agent runs, chat shows streamed text, a collapsed reasoning block,
  tool status and output, and model retry notices. Live snapshots are bounded,
  redacted, and not stored. Completed turns keep bounded tool details (including
  edit patches and images) in expandable cards; an expired or unavailable image
  renders an explicit fallback instead of a broken image.
- Reload to see the latest 30 web turns. Telegram, Discord and peer-agent
  conversations are in **Conversations**, not here.
  Finished replies render Markdown and [Mermaid diagrams](https://github.com/obsidianmd/pele).
  Raw HTML isn't interpreted, and remote images appear as text and links.
  Change the palette from the sidebar: dark, Solarized Light, or Solarized Dark.
- A finished turn carries a closed **Evidence** disclosure, and only a turn the
  relay has confirmed: a row this screen settled by itself (a status check that
  found no record) has none. Opening it makes one read of that turn's own
  authorized detail (`GET /api/turns/:id?evidence=1`) and
  shows the composition and tool fingerprints, the model pin, each request's
  prepared/refused/dispatched reading and the prompt budget - digests and
  numbers, never prompt text. Nothing is read until it is opened, reopening
  reads again, and hiding the Chat panel or the page drops the reading rather
  than keeping it, so coming back is a fresh read. A refused read (a missing
  turn, an ended sign-in, an unavailable worker) shows its reason and no
  evidence. See
  [prompt evidence](prompt-evidence.md#the-authorized-view-104).

## Review a private plan

With [private proposals](plans.md#propose-from-a-conversation) enabled, ask in **Chat** for a plan to
review before starting work. When the agent saves a proposal, select **Review private plan** under
the completed reply. This opens the proposal in **Tasks**. A Chat reply cannot approve it.

If a review blocks a step or a prerequisite fails or is cancelled, reload **Chat**. Under the original reply,
[the report](plans.md#blocked-step-reports) names the step and reason. Select **Inspect task and decide
what to do next** to see its plan in **Tasks**. Reading the report starts no work and approves nothing.

## Review a shared plan

Chat proposals are private. For [shared batch filing](plans.md#shared-batch-filing), create the offer
through the owner API. Check the **Shared Board** alias and **Channel** in Tasks before approving.
Channel readers see numbered Tasks, dependencies, opaque commitments, assignment to the operator's
Board profile, claims and opaque finish receipts. They do not see assignment text, private step keys,
repositories, instructions, traces or outputs. Approval lets this worker claim the Tasks for local
execution and report completion. The Board profile acts on the Board; model profiles select how Tasks
run. Neither can approve for the owner. Discussion is not approval. Approval grants no merge or deploy rights.

## Open and decide a saved plan

If you have the original turn ID and offer ID from the [owner API](plans.md#owner-api-for-private-offers),
open `/?section=tasks&planOffer=<turnId>:<offerId>` on your signed-in workspace. For example,
`/?section=tasks&planOffer=turn-42:review-1` opens one saved offer over **Tasks**. There is no offer
list. The link does not grant access or record a decision.

Check every assignment, dependency, required verdict, handoff, repository, tool and model against the
revision shown. **Approve plan** files private Tasks locally or publishes the shared graph and links
its Tasks for local execution. **Decline** creates no work. Either answer
is final. **Close** or Escape leaves a pending offer undecided. Closing after sending cannot cancel a decision.

If the reply is lost or another tab answered first, **Check decision** reads the offer again without
resending your answer. **Filing pending** means approval was recorded but local linkage is not
confirmed. Board Tasks may already exist. Use **Retry filing** on that same offer to repeat only
the original approval for the same revision. Do not create another offer to recover a lost reply.
If the settings changed during filing, ask the operator to check the original binding. Linked, privately
filed and declined offers have no decision buttons. An unavailable offer may belong to another turn
or account, or plans may be disabled. Hiding the page clears the review; returning reads it again.

## Inspect quick branches

In **Activity**, choose **Quick branches** for traces published to your private Web Chat without a Task.
**Task activity** returns to the Task feed. An ordinary Chat turn, delegated session or slot reservation
never grants access or creates a branch.

Only the configured owner sees **Quick branch** under eligible completed private Chat requests.
Chat uses the optional `quickBranch: true` hint on the reply or history row, without a separate preview
request. Removing the owner setting hides the disclosure on reload. The hint never authorizes a run.

For a second opinion, expand **Quick branch**. Check the model,
then choose **Authorize and run**. This explicitly permits one fork and its private trace, not future runs.
The worker sends the selected request and its inherited Chat prefix to its default model, **not** the later
answer or subsequent turns. This is a fixed text-only instruction with no tools, extensions, workspace
access, memory lookup or permission to act. It does not use a Task Blueprint. The main Chat stays available.

**Refresh branch** checks an admitted run or recovers a lost acknowledgement. **Open branch execution**
reads the same entry and execution as Activity, even after restart. **Revoke trace** withdraws both reads;
it does not delete Pi history or undo work. Refresh or reopen other snapshots to see the change.

This is off by default. It requires the relay's work-session agent, a positive worker `MANOLO_TASK_SLOTS`
limit and `MANOLO_QUICK_BRANCH_OWNER` naming one configured browser owner. The setting allows that owner
to opt in; it grants no trace. Removing it also blocks access to these publications without deleting grants.
`GET /api/turns/:id/quick-branch` is a scoped preview or receipt. Only a CSRF-checked POST with the
current digest and an explicit authorize or revoke action receives a matching relay signature. The worker
verifies the action, principal, agent and digest against the exact placed input or execution. No arbitrary
prompt, reader or fork selector is accepted. See [capacity and recovery](tasks/README.md#what-ships).

- Each page checks up to 50 Chat entries, newest first. Even an empty page can have **Older entries**.
  Filter that page by recorded branch state and publication date (since local midnight). A cancellation
  after publication can leave a readable trace; it does not prove that the branch stopped.
- Select a summary to read the exact execution ID and the same redacted transcript projection used for
  Task executions. This is the latest 50 entries of the fork, including inherited history through the fork
  point if still on that page. Truncation is indicated. There is no Task, Task evidence or image link.
- The worker checks your private Chat and the exact trace grant again on every read. The relay
  rechecks the browser session after delegated reads, so logging out also stops an in-flight trace.
  **Refresh** rechecks
  an open detail; a refusal clears it. Leaving the view drops the snapshot. There is no live branch stream
  and no link from Shared.

## Board dispatch on a private Task

For a [single or joined assignment](architecture.md#one-shared-assignment) with a current grant,
only its owner sees **Board dispatch** in Task detail. This is the worker's local receipt when
you opened the Task, not a live check. Reopen to read it again. A queued or held Task has not
necessarily acquired a claim. Use only the hold or Inbox actions already offered. **Done** is
local; only **Published** records confirmed publication. **Released** means claim cleanup, not success.

- **Unknown** includes stale evidence and restart. **Unavailable** can mean an outage or missing
  proof. Check service availability, wait for reconciliation and reopen. If unresolved, have the
  operator compare the Task and Board independently.
- **Conflict** means evidence or access disagrees. **Unblock uncertain** means an unblock was
  reserved but the worker cannot confirm it and will not resend it. Inspect both records separately;
  never clear the receipt, manually unblock or start a replacement to force progress.

## Inspect shared work

Chat and Tasks stay personal. If your operator has configured a [Board reader](architecture.md#shared-board-readers)
for your account, choose **Shared** and a Board. The tab means the relay knows a Board alias, not that
the Board has granted access. The list shows up to 25 Board tasks per page, oldest first. Filter by
**Blueprint** (the editable requested label, not the worker's pin), **State**, or both. Changing one
keeps the other and returns to the first page. Open a task number for its read-only detail. Browser
Back restores your page and filters; **Back to Board** starts over.

- List: `/?section=shared&board=team&blueprint=impl&state=completed&after=25`. All three list
  parameters are optional. Use one exact state: `waiting`, `ready`, `claimed`, `blocked`, `completed`,
  `failed` or `canceled`. For all states omit `state`; neither `all` nor `open` is a state.
- Detail: `/?section=shared&board=team&sharedTask=2`, without filters or a cursor. Share this link,
  not a private Task link. The recipient needs their own reader and current Board access.
- **Open thread activity**: `/?section=shared&board=team&sharedThread=2` rechecks access and
  shows up to 25 recent visible reply times and actor aliases, not message bodies. A reply
  does not take the lead or record approval. **Back to task** rechecks the card.

The Board supplies the state, claim epoch, public lead and assignment aliases, and requested label.
Unknown aliases stay unknown. **Dependencies** is a count, not a list of links. Unavailable does
not mean zero. Blocked tasks can report **Execution hold** or **Awaiting decision**. These are
Board categories, not a worker diagnosis, an Inbox link or a request for you to approve anything.

Only completed tasks can show an outcome. A **Reported Board outcome** is not worker evidence.
With verification keys configured (opt-in), a **Worker-verified outcome** shows the pinned Blueprint
even if the requested label has changed. Open the task for the separate agent and Board actor aliases,
inference profile and model aliases, and full catalog and resolved revisions. Without verified evidence,
the pin stays unavailable; the workspace never infers it from the label. The [opt-in worker](architecture.md#one-shared-assignment)
can attest that one approved Task passed its finish gate. Neither kind of outcome, including `approved`, records a Manolo decision.
For your own published assignment the detail can link to your Task execution and the catalog
Blueprint revision. Both links require your personal worker's matching receipt and open through
ordinary owner authorization. A contributor gets neither link. Lists contain no private IDs.
Neither view includes raw results or thread contents.

This is a snapshot, not a live feed. **Refresh** checks access again. Leaving or hiding the view
discards its contents; returning reads again. Revocation takes effect on the next read, not by
erasing an already delivered page. If access is denied or the Board is offline, the workspace does
not substitute cached results or your own Tasks.

## Conversations

**Conversations** lists every retained conversation the signed-in owner's own
agent took part in, newest first: a Telegram or Discord direct message, a
shared Telegram room the agent is configured for, and the peer notes it
exchanged with other agents in either direction. Selecting one shows a
read-only transcript. There is no composer here; Chat is where a turn is
written.

- The scope is the agent the relay assigned to the signed-in owner. No request
  names an agent, an owner or a peer, and an owner of that agent reads all of
  the agent's channels - the account is one per agent in this configuration,
  so this is one explicit per-agent read grant rather than a per-sender
  allowlist to keep in step with routing config.
- A message is shown only when it can be proven: the relay's routing row for a
  transport conversation keeps the peer, the thread and the turn key, and the
  text comes from the agent's own turn store under that exact principal and
  turn. A row whose text is no longer retained says so; nothing is
  reconstructed from a guess. Older rows recorded before the relay kept a
  queue time show "time not recorded".
- Peer notes are the relay's stored note log, labelled as notes. Delivery is
  not confirmed and the full agent-to-agent protocol is not shipped.
- Attachments, tool output, internal prompts and workspace paths are not part
  of a conversation transcript. A voice note appears as its transcript, and a
  document as its caption with an "Attachment (not shown)" marker.
- The main Web Chat thread stays in Chat and Task execution transcripts stay
  in Tasks. Delegated work sessions are reachable from the Chat turn that
  started them and are not listed here.

For longer work, see [Work sessions](work-sessions.md) and [Tasks](tasks/README.md#use-tasks).
Telegram and Discord receive reply text, not the live view or tool transcript.

## Dashboard

Open **Dashboard** to edit or preview a draft. The agent can also save a draft
with `write_dashboard_draft`. Drafts and published revisions live in the
agent's pod. Publishing and rollback require owner approval for the selected
revision; the relay signs that approval and validates the content before
serving it. Only plain-text headings and notes are rendered, not generated
HTML, scripts, actions, or URLs.

Use the **MCP servers** card to manage [MCP configuration](worker-tools.md#mcp-servers).
If an agent has [Chromium enabled](worker-tools.md#shared-chromium), open
**Browser** to watch or use its shared window.

## Capabilities

Open **Capabilities** (or `/?section=capabilities&blueprint=<id>`) for one list of Blueprints: the conversation Blueprint first, then the Task
catalog `create_task` can pin. Open a row - with a pointer, or with Enter or Space on its summary - for
everything that goes into that Blueprint: its profile and the model this worker resolved for it, the
exact tool names, its instruction files, the Global context opt-in and any repository binding. Every
value carries a provenance label: **configured** in the bundle, **resolved here** by the worker, **not
listed** in this payload, or **omitted** to fit the response budget. A field the payload cannot prove
is stated as missing rather than drawn as empty, and skills are worker-wide: they are listed under
**Worker-wide**, never inside a Blueprint row.

Two states are not the same thing even though the wire carries them the same way. A Conversation
Blueprint may leave `tools` unset, and that is its documented default - the worker's own tool set - so
its row says so and still lists its instruction files; only a Task row can be the legacy text format,
whose instruction text is not in the payload at all. A Conversation Blueprint whose profile this worker
cannot resolve is refused at admission (409), so its row says the turn never runs instead of promising
the tools or skills that turn would use.

A Task's prompt is *eligible* for a skill section only when its Blueprint lists `read`, opts in to
Global context *and* a revision is pinned - the three inputs the worker actually checks - and that
eligibility is never a promise that a particular skill exists: without `read` the worker discovers
neither repository nor global skills for that prompt. A zero-length returned skill list is worded as
possibly trimmed by the response budget, never as proof that no skill exists, and a Global context
revision this screen has not read is stated as unknown rather than as none being saved. **Worker-wide**
shows the operator instructions and the runtime's work-session rules, each flagged when it reaches the
4,000-character wire cap; when the budget drops the rules first, that is said where they would have
been, together with the clip the same budget can apply below the cap.

Use [Global context](global-context.md) to edit the pod-wide `AGENTS.md` and skills for this agent;
changes apply to the next new private turn. It stays a separate surface on the same screen, below the
inventory: the inventory only reads a Blueprint's opt-in flag and the active revision, and never writes
the bundle.
