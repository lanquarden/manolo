# Delegate from web chat

Work sessions run in the same agent's pod but in separate Pi Durable
conversations. Use a work session to delegate from chat and follow its
transcript. Use a [Task](tasks/README.md#use-tasks) for scheduled work, progress
tracking, or a durable pause for owner input.

## Enable and try a work session

1. Update the relay and worker images, then set the Helm value
   `workSessionAgent` to a comma-separated list such as `"primary,canary"`.
   Outside Helm set `MANOLO_WORK_SESSION_AGENT` on the relay. The flag is off
   by default and covers only authenticated web turns for the named agents.
2. Sign in to the canary, ask it to delegate a small task, and open the work
   link from chat. In the Next workspace that link opens the transcript inside
   **Conversations**, where work sessions are shown but never listed. The
   detail is also a link: `/?session=<id>`, the session's own ID, read through
   the same authorized `/api/sessions/{id}` route. A press writes it, so a
   copied URL, a reload and a Back traversal land on the same transcript;
   a session this conversation may no longer read, or one that is gone, says so
   on the detail instead of showing an empty transcript. The address holds one
   execution detail: an address that also names a Task (`/?task=`) is the
   Task's, and writing either link retires the other's key - a Back out of one
   returns to the detail it displaced, and closing one answers the key its
   address still names (a Task closed out of `/?task=…&session=…` opens the
   session). An Inbox card beside either link is kept for the Inbox tab, never
   the tab a transcript opens on; a Back that leaves only the card returns to
   the Inbox. Returning to **Conversations** re-reads the session the detail
   shows and clears the rows the earlier read returned while that read is in
   flight, so a refusal never leaves rows on screen and a pending read claims
   no access.
   The legacy shell's **Sessions** explorer still shows recent work and can
   include ended sessions to inspect a completed transcript. Access follows the
   originating conversation, not just the agent; the explorer shows recent work.

The chat agent can use `delegate_work`, `get_work_result`, and
`inspect_manolo` (read-only app metadata, not source or environment access).
`delegate_work` waits up to 90 seconds; check a pending result with
`get_work_result`. A child can use the worker's installed tools, including
the default file and shell tools if `codingTools` is enabled. It cannot
delegate again or inherit the parent's paired-device authority: a paired
runtime is attached to the agent's own admitted conversations, never to a
delegated work session, so an agent may host work sessions and a paired
machine at the same time.

## Add a text blueprint

Set `agents.<id>.workBlueprints` in Helm or set `MANOLO_WORK_BLUEPRINTS` to
the equivalent JSON object on the worker:

```yaml
agents:
  canary:
    workBlueprints:
      review:
        description: Review short project notes
        instructions: Lead with the conclusion and flag missing evidence.
```

`inspect_manolo` lists the available entries and `delegate_work` can select
one by ID. A session remembers the selected revision across restarts. These
blueprints change instructions only; they grant no tools or credentials.
Keep the text free of secrets. For pinning tools, model profiles, and repositories,
see [Task Blueprint bundles](tasks/blueprints.md).

## Ask the owner a question

In an enabled chat turn, `request_human_input` posts a question in **Inbox**
and lets the turn finish. An answer queues a follow-up in the original chat;
an identical retry does not queue another. Declining closes the question
without a follow-up. Neither action approves execution or pauses a child
session. A [Task question or report](tasks/README.md#use-tasks) instead resumes
the Task's child conversation without inserting a chat turn.
