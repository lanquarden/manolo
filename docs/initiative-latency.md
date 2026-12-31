# Sanitized latency telemetry fixture

**Isolated, disabled-by-default offline fixture.** This is not wired into `runtime/home.mjs`, the gateway, a bridge, a plugin or an image, and it is not an activation switch. It exists as a separately reviewable module for later transplantation. It reads only values exposed by supported public APIs and never contains payloads, names, credentials or sensitive IDs.

## Supported sources and labels

| Report category | Supported source | Honest meaning / label | Limits |
| --- | --- | --- | --- |
| `toolElapsed` | Pi Roam v1 public transcript entries: `ToolResultEntry` (`pi.tool-result`) `model[0].durationMs` | Durable elapsed from task start to settlement, including parks, reruns and downtime (`durable_elapsed_includes_parks_reruns_downtime`). It is **not** active tool execution time alone. | Only top-level tool-result entries within the scan window. Missing legacy `durationMs` is counted separately, not guessed. Nested tool calls are not individually reported. |
| `providerRequest` | Pi Roam v1 public transcript `AssistantEntry` (`pi.assistant`) `model[0].durationMs`, or `pi.ai.request` spans from the supported `@earendil-works/pi-telemetry` `TelemetryStore.findTraces()` API | Provider/model request duration measured by the message stream or the supported request span (`provider_request_elapsed_*`). Not proxy latency, HTTP upstream timing, queue wait or supervisor stdio. | Absent durations (legacy results, deferred responses fetched later) are counted as `missingDuration`, never inferred. `pi.ai.poll` is a single deferred poll, not the logical request lifetime, and is ignored (bounded count). If both sources are scanned into one collector, the same request can be counted twice; choose one source per calculation. |

## Explicit gaps (not inferred)

- **`queueWait` is unavailable.** No supported API exposes both durable submission admission time and placement/run-start time. `SubmissionRecord` has status but no timestamps; deriving wait from transcript entries, internal SQLite, proxy duration or supervisor stdio would be false attribution. The report returns `{ available: false, reason }` with that gap.
- **`delivery` is unavailable.** No supported API exposes authenticated outbound send time and remote receipt time for channel delivery. Bridge/initiative state and local send acceptance are not delivery receipts; proxy latency, supervisor stdio and wall-clock guesses are not delivery latency. The report returns `{ available: false, reason }` with that gap.
- **No proxy/provider/delivery substitution.** Provider latency is never taken from proxy latency or supervisor stdio. Delivery latency is never inferred from proxy latency or a local adapter callback.

## Sanitization and bounds

- Inputs are trusted host-supplied supported-API records, but only the named numeric duration/timestamp fields are read. The module never accesses message content, tool names, provider/model names, response IDs, error messages, URLs, credentials, entry/conversation/session/person IDs, span attributes, events, links or error text. Tests install throwing getters on those fields to prove they are not read and check sentinel strings never appear in the serialized report.
- Output contains only fixed category/basis strings, numeric durations/counters, fixed gap reasons and limit metadata. It never includes input identifiers or free-form text.
- Default slow threshold is **>180,000 ms** (strictly greater; exactly 180000 is not flagged). The report is bounded: default 64 slow samples (maximum 512) in a ring, 15-minute retention window (maximum 24 hours), at most 512 transcript entries per scan (maximum 4096), 100 traces and 64 spans per trace (capped maxima 500/256), saturation-capped counters, and explicit dropped/truncated counters. Memory does not grow with input size or history.
- The clock is injectable (`now`) for controlled-clock expiry tests. `reset()` clears bounded state. Construction fails closed unless `enabled: true` and limits are valid positive integers within caps.
- The fixture scans incrementally supplied entries/windows; repeated transcript scans of the same entries can recount the same entry, and repeated telemetry queries skip spans already seen at or before the previous scan end.

## Current gaps / why no production wiring

The current home runtime has no supported multi-session view of all owners/sessions or channel receipt timestamps available to this isolated module. Wiring it to the home metrics route or gateway/plugin would require a separate reviewed integration using supported APIs and an explicit privacy decision. Until then, queue and delivery fields remain precisely unavailable rather than estimated. Nothing here reads Roam SQLite stores, proxy timings, supervisor stdio or provider payloads.

## Verification

```sh
node --test test/initiative-latency/latency-telemetry.test.mjs
```

The tests use real `ToolResultEntry`/`AssistantEntry` public guards, a controlled clock, synthetic supported `TelemetryStore` records, getter guards against sensitive fields, sampling bounds, expiry and exact gap reporting. They do not call a model, channel, credential or network service.
