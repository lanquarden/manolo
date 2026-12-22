# Home 1.11.0 integration

Mount `roam/home/plugin` as a Roam plugin. Open `?app=manolo.home.start`. Provide `/manolo-home/project.json` (operator JSON, may appear after startup) with E1 strings `{workspace,session,machine,folder,base}` and optional string `name` (defaults to workspace). Mount a writable persistent `/manolo-home/state` directory for SQLite. Trusted E3 publisher atomically replaces `/manolo-home/evidence/<taskId>.json` with `{taskId,commit,base,verdict,checks,draft,nextAllowedAction}` strings; use the taskId returned below. The next action is informational. Evidence never triggers execution; approval records only the checkpoint and never authorizes merge or deployment.

`./contract.ts` exports `HomeApp`, `Home` (remote like ShoppingList), `HomeView`, `HomeAction` (both type and schema). `read()` and `mutate(action)` both return HomeView directly, all fields required, unavailable strings empty:

```
{project:{name,workspace,session,machine,folder,base,revision}, owner, taskId,
 status:'unconfigured'|'ready'|'working'|'blocked'|'waiting'|'finished'|'cancelled',
 message, checkpoint, receipt,
 offer:{id,action,expiresAt}, evidence:{taskId,commit,base,verdict,checks,draft,nextAllowedAction}}
```
All leaves strings except `expiresAt` (epoch ms). Link stock Coding with `project.session` (UI builds route). Poll read. Only show Keep working at `ready` (idle with verified latest final answer): `{op:'keep',revision:project.revision,checkpoint}`. `working` before handoff means still in Coding, not live adoption. At `waiting` send `{op:'answer',taskId,offer,approve:true}` or false, passing entire offer unchanged. Cancel `{op:'cancel',taskId}` while waiting, blocked or working with taskId. Cancellation stops Home progression only. Show message on failures and blocked. One admitted task per fixture. No session submissions, no Home shell.

## Recovery boundary

Stock `SessionControl.answer({entries:1})` gives state and final answers, not a run ID. Home requires the newest entry to be a final answer to this signed-in person's input. It fingerprints Project revision, owner, answer timestamp and text without persisting the transcript. A subsequent input, worker loss or different answer blocks handoff or progression. The operator supplies the trusted session-to-machine mapping; Home does not attest execution location. Use Coding to stop a live run; an unqualified `SessionControl.stop` could interrupt different work.

Approval expires after 15 minutes. SQLite stores the immutable offer, decision and synthetic receipt in `/manolo-home/state/home.sqlite`. After approval the next Home read rechecks the checkpoint and records the receipt in one local write transaction. No background daemon or external action: if disconnected before this step, reopen Home to finish. Without a Project or existing ledger, Home returns `unconfigured` without opening a worker or creating storage.

Run `roam/node_modules/node-linux-x64/bin/node --test roam/home/work.spec.mjs` for the process-exit, replay, drift, cancellation and evidence controls. These use scripted observations, not a live Roam worker.
