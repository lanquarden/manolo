# Personal planner

The planner stores **local reminders and feedback**, not jobs. Opening or refreshing the dashboard shows which cards are due. There is no timer, push notification, background agent, prompt replay or external action. A choice labelled “Send”, for example, records only the text “Send” in your history. It does not send anything or grant approval.

## Card lifecycle

- Create a reminder with a title, optional detail, deadline and optional choices. Without choices it offers **Done**. A past deadline makes the card due immediately. The optional source session is a reference, never a permission or an instruction to that session.
- Active cards sort by deadline, earliest first. A card is due when its deadline is at or before the server clock. Merely reading the plan never consumes a reminder or changes its revision.
- Answer a due card with one of its exact choices. One-off cards leave the active list. For recurring cards, the next deadline is the first regular occurrence **strictly after** the answer. Missed intervals do not pile up.
- Snooze any active card to a time later than both now and its current deadline. This delays the current occurrence only. For example, snoozing Monday's 09:00 UTC daily reminder to Tuesday 10:00 UTC and completing it then schedules Wednesday 09:00 UTC.
- Dismiss removes a card, **including all future occurrences**. Answer rather than dismiss to keep a recurring series.

Daily and weekly mean fixed intervals of 24 and 168 hours from the initial deadline, not local calendar schedules. Local display times may shift at daylight-saving boundaries. Times are integer Unix milliseconds from 0 through 253402300799999 (end of 9999 UTC). A series ends if its next occurrence would be outside this range.

## Storage and integration

[Planner](plugin/planner.ts) uses Node's built-in SQLite. Supply `new Planner(path)` with a database file in an existing writable, persistent, private directory; call `close()` when finished. The server must determine the owner from the authenticated principal, never from browser input. `read(owner)` and `mutate(owner, action)` return a snapshot of that owner's active cards and most recent 50 events in reverse commit order. Older events are pruned. Event summaries contain the card ID, title, action, timestamp and any answer, not the full card. This is not a permanent audit log. Protect the database and backups as personal data.

Each mutation takes a SQLite write lock before checking the owner's item and revision. The item and history change commit together. Send both `id` and `revision` from the last snapshot for answer, snooze or dismiss. On a stale or unavailable item, refresh rather than replay. Each create generates a new ID; if the response is lost, check the plan before resubmitting.

Limits: 100 active cards per owner; title 1–160, detail 0–2000, source session 0–128 (empty means none), up to six choices of 1–80 UTF-16 code units each. Length limits apply before trimming. Titles and choices cannot be blank; choices must be distinct after trimming. The server and UI are responsible for checking access to linked sessions.

Run `node_modules/node-linux-x64/bin/node --test assistant/planner.spec.mjs` for disposable database tests covering reopen, multiple connections, isolation, recurrence, stale feedback, validation, rollback and retention. They do not exercise live sessions or a deployment.
