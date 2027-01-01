# Sanitized latency telemetry fixture

**Isolated, disabled-by-default offline fixture.** This is not wired into `runtime/home.mjs`, the gateway, a bridge, a plugin or an image, and it is not an activation switch. It exists as a separately reviewable module for later transplantation. It reads only values exposed by supported public APIs and never contains payloads, names, credentials or sensitive IDs.

## Supported sources and labels

| Report category | Supported source | Honest meaning / label | Limits |
| --- | --- | --- | --- |
| `toolElapsed` | Pi Roam v1 public transcript entries: `ToolResultEntry` (`pi.tool-result`) `model[0].durationMs` | Durable elapsed from task start to settlement, including parks, reruns and downtime (`durable_elapsed_includes_parks_reruns_downtime`). It is **not** active tool execution time alone. | Only top-level tool-result entries within the scan window. Missing legacy `durationMs` is counted separately, not guessed. Nested tool calls are not individually reported. |
| `providerRequest` | Pi Roam v1 public transcript `AssistantEntry` (`pi.assistant`) `model[0].durationMs` | Provider/model request duration measured by the supported message stream (`provider_request_elapsed_monotonic_message`). `AssistantMessage.timestamp` is request start, so completion is `timestamp + durationMs` for completed-window retention; a long response that started before the window but completed inside it is retained. Not proxy latency, HTTP upstream timing, queue wait or supervisor stdio. | Absent durations (legacy results, deferred responses fetched later) are counted as `missingDuration`, never inferred. Fractional durations are kept exact for the strict `> 180000` threshold. |

## Explicit gaps (not inferred)

- **`queueWait` is unavailable.** No supported API exposes both durable submission admission time and placement/run-start time. `SubmissionRecord` has status but no timestamps; deriving wait from transcript entries, internal SQLite, proxy duration or supervisor stdio would be false attribution. The report returns `{ available: false, reason }` with that gap. A live host can observe wall-clock wait between public `submit()` and first appearance in public `ConversationView`/entries in a disposable trial, but that is an **observed live wait**, lost across restart/downtime and not equal to durable queue latency; this fixture does not feed or label it as durable queue wait.
- **`delivery` is unavailable.** No supported API exposes authenticated outbound send time and remote receipt time for channel delivery. Bridge/initiative state and local send acceptance are not delivery receipts; proxy latency, supervisor stdio and wall-clock guesses are not delivery latency. The report returns `{ available: false, reason }` with that gap.
- **`providerTelemetryStore` is not queried.** An earlier span-based path using `TelemetryStore.findTraces({ name: 'pi.ai.request', ... })` was removed: `TraceQuery.name`/`startMin` bound the earliest span of a trace (so nested `pi.ai.request` spans under another task span are missed), `page.cursor`/`limit` can silently omit spans, and no production home telemetry store is wired. Provider latency now comes only from public `AssistantEntry` `durationMs`; this gap is documented in `LATENCY_GAPS.providerTelemetryStore`.
- **No proxy/provider/delivery substitution.** Provider latency is never taken from proxy latency or supervisor stdio. Delivery latency is never inferred from proxy latency or a local adapter callback.

## Sanitization and bounds

- Inputs are trusted host-supplied supported-API records, but only the named numeric duration/timestamp fields are read. The module never accesses message content, tool names, provider/model names, response IDs, error messages, URLs, credentials, entry/conversation/session/person IDs, span attributes, events, links or error text. Tests install throwing getters on those fields to prove they are not read and check sentinel strings never appear in the serialized report.
- Output contains only fixed category/basis strings, numeric durations/counters, fixed gap reasons and limit metadata. It never includes input identifiers or free-form text.
- Default slow threshold is **>180,000 ms** (strictly greater; exactly 180000 is not flagged, and fractional values such as 180000.25 are kept exact and flagged). Tool result timestamps are result-creation times; assistant entries use request start + monotonic duration for completed-window retention. The report is bounded: default 64 slow samples (maximum 512) in a ring, 15-minute retention window (maximum 24 hours), at most 512 transcript entries per scan (maximum 4096), saturation-capped counters, and explicit dropped/truncated counters. Memory does not grow with input size or history.
- Only `samples` use the retention window. Each sample expires exactly at completion + `windowMs`, not a full window after ingestion. A scan at or after expiry counts that entry as stale. Category counters, `droppedEvents`, `truncatedInputs.entries` and the running `maxMs` are cumulative since construction or the last `reset()`; sample expiry does not reduce them.
- The clock is injectable (`now`) for controlled-clock expiry tests. `reset()` clears bounded state. Construction fails closed unless `enabled: true` and limits are valid positive integers within caps.
- The fixture scans incrementally supplied entries; repeated transcript scans of the same entries can recount the same entry. Callers should read new entries only.

## Current gaps / why no production wiring

The current home runtime has no supported multi-session view of all owners/sessions or channel receipt timestamps available to this isolated module. Wiring it to the home metrics route or gateway/plugin would require a separate reviewed integration using supported APIs and an explicit privacy decision. Until then, queue and delivery fields remain precisely unavailable rather than estimated. Nothing here reads Roam SQLite stores, proxy timings, supervisor stdio or provider payloads.

## Real disposable Roam trial

[`real-trial.test.mjs`](../test/initiative-latency/real-trial.test.mjs) starts a real disposable Pi Roam `testServer` with `TEST_MODEL_PROVIDER`, a scripted provider and the built-in local `bash` tool in an isolated short temporary root. It reads the actual public transcript via `AgentConversation.entries()` and verifies genuine numeric `ToolResultEntry.durationMs` (durable elapsed) and `AssistantEntry.durationMs` (provider request elapsed) feed the sanitized collector. The live tool call is only a short local `printf`/`sleep`; >180s cases use constructed public-shape entries and the collector's controlled clock, never a slow live call. The report is asserted not to contain prompt, answer, command output, tool/provider/model names, workspace/session/entry IDs or request IDs. Queue-wait and delivery fields are asserted as explicit unavailable gaps, including the difference between a live observed wait and durable queue timestamps.

Run all focused fixture tests:

```sh
node --test test/initiative-latency/*.test.mjs
```

## Verification

The unit tests use real `ToolResultEntry`/`AssistantEntry` public guards, a controlled clock, getter guards against sensitive fields, sampling bounds, expiry, fractional thresholds, completed-window semantics and exact gap reporting. The real trial uses a scripted local provider and short synthetic tool call in a disposable server; neither calls a live model, channel, credential or network service.
