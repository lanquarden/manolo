# Manolo assistant

The Manolo app for stock Pi Roam 1.12.0, shipped as the signed `manolo.assistant` capability with grant `assistant`. Choose **Manolo** in the app switcher or its tile beside Coding on Home (`?app=manolo.assistant.overview`). **Open Coding** stays available; session and project links open the original workspaces. Stock Home draws one plugin tile beside Coding; while Manolo is installed its tile takes that place, and Show me around remains under a new session's composer.

## Usage

[Explore local usage by project, model and session](usage.md) in the Usage tab. The [optional Usage component](usage-proof.md) is a separate, default-off trial for homes without this assistant.

## One prompt (0.6.0)

Type what you need below the portrait or [active card](plan-stage.md). [Prompt examples and behavior](chat.md) cover chat, reminders, task approvals, steering and reports. The other tabs remain available for inspection.

## Background updates

[Allow a single background turn](background.md) from a task’s details. Off by default. A future [follow-up suggestion](reports.md), blocker or completion report can notify the private coordinator while the dashboard is closed. This can cost money and uses normal session tools.

## Supervisor loop

**Schedule** answers “what is due?”; **Tasks** answers “whose turn is it?”; **Coding** shows the actual conversation. Each confirmed dispatch is one task keyed by its durable run ID. See the [board](task-board.md), [task record and timeline](ledger.md) and [agent reporting protocol](reports.md). New tasks keep their original approved brief and chosen model in the personal database. Treat task summaries, details, notes and backups as private data.

A pending question takes precedence over a completion claim. Unconfirmed submission, worker failure, observed activity and explicit reports remain separate facts. An idle worker with a recent answer but no final report prompts review, never automatic closure. The owner can close or reopen the record, not stop or restart work through this control. Feedback changes are mirrored without copying question or choice text; answer or dismiss pending feedback before removing its thing. The native inbox and ledger are not one transaction. If an inbox is removed with a pending card, its last observed pending state may still block closure.

The signed-in directory refresh samples activity roughly every five seconds when visible. These observations can miss short transitions or remain stale while the dashboard is closed. Agent reports are written at the time of the report. The supervisor reconciles **all open receipts** on each Today poll and coordinator check. It sorts by pending feedback, blockers, review, overdue checks, other quiet tasks and active work. A task missing confirmation for five minutes or idle without a result for thirty minutes since its last event gets a check-in, not an automatic retry. A busy session is not timed out. These are inspection prompts based on last-known facts, not proof the worker disappeared.

On Today, opening **Review task** replaces that proposal's card. Close restores it. Different proposal IDs remain independent even if the titles match. If submission is interrupted, check **Schedule** and Coding before retrying. An unclaimed proposal stays available; a claimed run with uncertain submission is a receipt to inspect, never an automatic retry.

**Session feedback history** folds away the latest answered preference per session, including previously prepared handoffs. These receipts are not pending counts. New questions and unresolved preparation or clarification stay on Today. The inbox retains its existing single-question lifetime; the history section does not archive every prior answer. Task timelines retain individual reports. A newer progress update replaces the previous update but does not clear a reported blocker. A later completion report supersedes that blocker and still needs review. Pending questions take priority for the same task.

Today shows up to four prioritized cards plus the existing feedback surface. **Remind in 1 hour** hides that revision from Today and the coordinator, not Tasks. The pause survives restart. A changed revision bypasses it and a closed record drops out. The supervisor reads one current record per run, so repeat polls cannot enqueue duplicate work. Timers are evaluated on read, not an independent daemon.

When the private coordinator prepares a model request with its main-only status tool available, a native prompt section checks for attention. It provides fixed text and counts only; no task names, report text or user-controlled instructions are interpolated. The model may request linked suggestions (including unverified goals and rationales) and up to 20 priority records with untrusted report summaries, not report details, briefs, owner notes or session transcripts. The hint is omitted when empty or unavailable. It never starts a model turn; there's no automatic retry, dependency execution, background recovery or autonomous dispatch.

## Coordinator and task sessions

The first chat request creates a private conversation. A first text send continues once after successful setup; first-use image uploads wait for a second Send. [Direct chat](chat.md) uses the native conversation and transcript, not a second store. Only Today has the composer. The other tabs link back to Today; the main session link opens the same conversation in Coding. Creating a second project named Manolo does not redirect messages. Opening the composer can start a worker but does not send anything. If a setup does not finish, inspect Coding before intervention; an incomplete binding blocks automatic replacement. Keep the main project and session private. Do not share the coordinator or use it for group chats.

The main agent is instructed to answer conversationally, check the task ledger and propose separate sessions for substantial work. This division is **guidance**, not removal of stock tools. Its session-scoped coordinator thing offers `status`, `route` and `propose`, not execution. Status includes scheduled and proposed titles, recent run IDs (sessions), submission states and activity where readable. It does not import task transcripts, guarantee completion or give an agent access to the owner's planner. A coordinator reminder proposal requires owner review before scheduling. [Routing](routing.md) explains the optional Jev classifier and model recommendations.

A proposal appears in **Today**. Review the project, brief, timing and model. Or type a brief starting with **Task:** directly. **Approve & Build** is a real submission to a new private session and may incur costs. **Schedule task** stores a brief for review, not permission to run it. **Schedule** lists saved tasks and recent dispatches separately from reminders. Use the Coding links to check outcomes, steer or stop work. The queue, owner-to-session binding and proposals live in `manolo-tasks.sqlite` under the Pi's private data directory. Protect it as personal data. See [task dispatch](dispatch.md) and [recurrence, missed occurrences and replay safety](queue.md).

### Reference and boundaries

Reviewed Infinitary at `7cda696b8416f941f04e4d441ae8d9f23ab142ea`: the [coordinator contract](https://github.com/lanquarden/infinitary-apps/blob/7cda696b8416f941f04e4d441ae8d9f23ab142ea/docs/orchestrator-contract.md), [scheduler](https://github.com/lanquarden/infinitary-apps/blob/7cda696b8416f941f04e4d441ae8d9f23ab142ea/src/core/orchestrator/scheduler.ts), [decision uses](https://github.com/lanquarden/infinitary-apps/blob/7cda696b8416f941f04e4d441ae8d9f23ab142ea/src/shared/decisionUses.ts), [routing](https://github.com/lanquarden/infinitary-apps/blob/7cda696b8416f941f04e4d441ae8d9f23ab142ea/docs/routing.md) and [cards](https://github.com/lanquarden/infinitary-apps/blob/7cda696b8416f941f04e4d441ae8d9f23ab142ea/docs-site/src/content/docs/cards-and-decisions.md). Manolo borrows the single coordinating thread, project-bound briefs, separate receipts, bounded recommendations and one outstanding feedback question per session. Unlike Infinitary, it does not automatically wake a worker on a timer, provide a card discussion thread or enforce an isolated coordinator toolset. Telegram and WhatsApp have no transport here. Future owner DM adapters must verify the sender and channel binding before using the same mailbox, deduplicate delivery and preserve path-specific reply context. Never identify an owner by a display name.

## Try it

Use a disposable Pi with no messaging, model or workstation credentials. Grant the signed capability (`manolo.assistant: [assistant]`), or put a copy of [plugin](plugin/) in that test server's plugins folder as `manolo-assistant` before startup. Do not copy the repository or test harness into the plugin. Sign in as the disposable owner. Nothing is seeded.

1. In **Conversations**, make a private project named Telegram and add a conversation called Weekend with instructions. Open Instructions to inspect inherited settings and edit the local text. [Directory and creation details](channels.md).
2. In **Today**, type `Decision: Pick one | A | B` and review the card, optionally linking that session. Leave the date blank for an immediate card. Pick a choice or snooze it. Check **Schedule** for upcoming reminders and recent decisions. [Timing, storage and limits](planner.md).
3. For agent-originated questions, opt into [session feedback](requests.md) in the session’s Settings. This is distinct from your own planner. Neither surface grants permission to execute a task.

The [Today task orbit](task-orbit.md) surrounds the wireframe [Manolo mark](../assets/brand/README.md) with up to four task letters. Use the key for task status, selected model and inspection. The portrait still opens Conversations. See the guide for the synthetic demo, comparison, signal sources and limitations.

## Why one plugin?

One app, owner-only remotes and three session thing kinds share a version and ship together. Tabs are views, not independent runtimes. `channels.ts` delegates to Coding, Sessions and Prompt for their existing records. `planner.ts` keeps private reminders and recent choices in `manolo-planner.sqlite` in the Pi's private data directory. Session feedback lives in Roam instead, with its own permission checks; the coordinator can draft but not schedule reminders. Stock Coding and the earlier [checkpoint trial](../home/interface.md) are unchanged.

External messaging bridges and autonomous task execution would have different credentials, delivery and approval boundaries. They are **not** part of this plugin. Channel names are labels, not chat bindings. Only the explicitly armed background update may submit a coordinator notice. No external message ingestion or automatic task replay.

## Verify without installing

Use the [one-command branch replay](../docs/orchestration.md) for all CI assistant gates. Individual checks after [local setup](../docs/roam-results.md):

```sh
mise exec -- node --test assistant/*.spec.mjs
mise exec -- node assistant/browser.mjs
mise exec -- node assistant/task-form.browser.mjs
mise exec -- node --test assistant/clipboard.browser.mjs
```

The browser journey needs a working `CHROMIUM_BIN` and a private temporary directory (set `TMPDIR` to a mode-700 directory if needed). It starts a disposable loopback test server via Roam's testing API, signs in a test owner, checks guest refusal and reduced motion, exercises the planner, creates a project and conversation, answers a test worker’s feedback request and follows the Coding link. It tests chat, reload, task submission, the timeline, owner review, coordinator hint and snooze with a scripted local model. No real inference is used. Set `MANOLO_SHOT` to a local PNG path to save the synthetic phone view. The browser journey is separate from the unit tests in `npm run roam -- controls`. The task form journey checks reserved/shared destinations, retargeting and reload, delayed model responses, empty-model recovery, explicit model choice and no preapproval dispatch.

The [Today clipboard browser test](chat.md#rollout-and-verification) verifies real image bytes through the stock upload, worker and OpenAI-compatible request path, without live inference.
