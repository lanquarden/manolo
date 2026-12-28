# Conversations in Manolo

The **Conversations** tab is a filtered view of real Coding sessions, not a second message store. It is for the signed-in owner of this Pi. Select a project or a session to inspect it in Coding.

1. Choose **New project** to create a private Coding project such as `Telegram` or `WhatsApp`, or use an existing Coding project. The project is the grouping you see in both views.
2. Choose **New conversation**, pick the project, channel and DM or Group, and supply a name and instructions. For instance, `Telegram · Group · Family` might have the instructions “Help coordinate dates. Ask me before sharing anything from my calendar.”
3. Open **Instructions** on a row. Inherited Roam Instructions are read-only here. Save a local entry or add one when missing. Each save uses the selected session and native thing permissions, not the project or a browser copy. Unsaved changes are lost on closing. Check files, machine access, tools and sharing separately in Coding.

The directory and reminder picker show the ready main assistant by its bound ID and channel names beginning `Telegram · ` or `WhatsApp · ` (including older names without DM/Group). Task receipts take precedence over channel names, including older runs outside the recent list. Empty groups and unrelated sessions are hidden, not archived. The full directory still supports task tracking, feedback and project selection. A storage outage may hide channels until refresh.

Channel labels are names, not connected accounts or verified identities. Nothing imports, submits, forwards or replies to messages. Creating twice makes two sessions, even if the labels match. Rename, move or archive in Coding; the next directory refresh reflects the change.

## What the directory reads

On Pi Roam 1.11.0, `Dashboard.projects()` follows a single registered `SelectionList` as the caller, paging the live workspace rows under Pi. It reads no transcripts, instruction text, files or model responses, and does not start workers. It includes empty projects and the sessions directly inside each Coding project; sessions outside projects are not shown. Project and session names need not be unique. Grouping and links use workspace IDs.

The snapshot exposes the main conversation’s `run` state, the foreground conversation count `busy`, and `answeredAt` (latest final answer time in epoch milliseconds, zero if none). These are the last published Coding row facts, not a worker health check. Without a valid summary the state is `unknown` and both numbers are zero. No failure details are returned. The full directory is read on each refresh; it targets personal homes, not installations with unbounded numbers of projects.

Each project also carries `task`: `ready` (private) and `shared` both require a visible Coding project and permission to create sessions. `no-access` and `unavailable` are not selectable. Shared projects require [explicit consent at approval](plan-stage.md#shared-projects). This is the owner-only directory’s action hint, not a permission grant. Task model discovery and preparation repeat the same checks on the server and never trust a client-supplied name or stale eligibility.

## What creation writes

- Both actions use the signed-in caller’s `Workspace` Make permission, not a server root. Names are single-line, nonblank and at most 100 characters. `createProject` checks the root offers Coding projects, then makes a fresh `manolo-…` directory in the server’s configured home on This device. A name is never used as a path. If creation fails, cleanup only attempts to remove the empty folder. Removing a project later does not clean up files.
- `createChannel` accepts an existing Coding project, not an arbitrary parent workspace. It makes a private session with the project’s defaults, then makes an Instructions thing inside that session with the supplied text (1–4,000 characters, not just whitespace). Private is a Roam sharing setting, **not** filesystem isolation. Project defaults and applicable instructions still matter; instructions are not permission enforcement.
- The two writes are separate commits. `configured: false` means setup could not be confirmed. Inspect the returned session in Coding and finish setup before use. After a lost connection, check Coding before retrying either creation action.

Run `node_modules/node-linux-x64/bin/node --test assistant/channels.spec.mjs` for offline tests with simulated caller references and disposable directories. These tests do not connect to a messaging service or run a model.
