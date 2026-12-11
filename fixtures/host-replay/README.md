# Host replay fixtures (#90, scope 4)

An offline replay drives **this** host — the real Pi Durable Harness, the real turn admission, the real Task
orchestrator/worker tools and the real ledger — with recorded model outputs and stubbed effects. It gates the host, not the
model: the answers are the recording, so a replay can never show that a prompt produces a better answer. That question
belongs to the separate behavioral evaluation lane (#90 scope 5), which this directory does not implement.

`test/host-replay.test.mjs` runs these scenarios through `replay-host.mjs`.

## Recordings are fixtures, not transcripts

Raw recordings are private and are **not** kept here. `validateRecording` refuses a file with `private: true`, `transcript`
or `raw`, and the three scenarios shipped here are synthetic and reviewed (`reviewed.note` is required). To replay a real
incident, do it outside the repository: copy the recording into a private location, strip what is not needed, and point
`loadRecording(name, { dir })` at that directory. Do not commit it.

## A recording

| field | meaning |
| --- | --- |
| `schema` | `manolo.host-replay/v1` |
| `scenario` | stable name; the file is `recordings/<scenario>.json` |
| `reviewed` | who reviewed the fixture, when, and what it covers. Required: an unreviewed fixture is not evidence |
| `turns` | the owner's turns, admitted through `turnService().put` exactly as a relay admission is. Each is admitted twice: the second admission is the relay's retry of the same turn id |
| `lanes.conversation` | recorded assistant outputs for the Conversation, in order |
| `lanes.task` | recorded assistant outputs for the Task child the replay dispatches, in order |
| `stubs` | effects the replay serves from a recording instead of performing them |
| `dispatch` | whether the replay claims and dispatches the delegated Task through the host's own scheduler entry |
| `expect` | the per-scenario gate |

A step is `{ "text": "...", "toolCalls": [...] }`; a tool call is `{ "tool", "arguments", "replay": "host" | "stub" }`.

`host` means the recorded call is dispatched to the tool the host itself installs. It is refused if the host installs no
such tool, or if that tool's durable replay policy is not `safe`: a recorded output may not stand in for an effect the
host deliberately never repeats. `stub` means the call reaches a registration in `host-replay-stub-effects`, which keeps the
tool's name and parameters (so the model is offered what it would have been offered) and returns the recorded result
instead of the effect.

## What the report counts

Per scenario, never one universal rule:

- `tasks`, `duplicateTasks` — obligations the ledger wrote, and repeated obligations with the same title and input;
- `inboxItems`, `inboxResponses` — what the owner's Inbox holds, and whether anything answered it (a replay has no live
  Inbox, so an item is `open` and undelivered);
- `correctiveTurns` — the host's own count from the execution document: a bare final earns exactly one;
- `unexpectedFailures` — unrecorded model requests, failed tool results, tool calls the fixture never declared, failed Tasks;
- `modelRequests` per lane and `toolCalls` per tool, read back from Pi's entries rather than from the fixture.

The three shipped scenarios deliberately disagree: delegation expects no Inbox item, ambiguity expects exactly one open
question and a `waiting` Task, completion expects one corrective turn and a `done` Task.

## Failing closed

A missing file, an unreadable one, an unknown schema, an empty lane, a `stub` with no stub, a count the report cannot
answer, or a tool the host does not install is an error before anything is driven. The replay replaces `fetch` for its whole
duration, so a network path fails the run and is counted in `networkCalls` rather than silently reaching out.
