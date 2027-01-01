# Scoped media and bounded presence fixtures (#303)

**Disabled, synthetic-only offline fixtures. Not a deployment,** not a gateway mode, not a bridge path and not part of a shipped image. The modules live under [`test/initiative-media/`](../test/initiative-media/) and are never imported by `gateway/`, `bridge/`, `runtime/` or the Docker build. There is no default activation switch, production credential, live account, external provider call, permission change, binding change, `#283` change or rollout. A passing fixture is an offline protocol demonstration, not evidence of a deployed capability.

The [WhatsApp bridge guide](whatsapp.md) records the separate deployed-capability limits. This fixture does not change them. It reuses the existing [bridge ledger](../bridge/ledger.mjs) for replay claims rather than creating a second durable ledger, and reuses the existing [bridge media codec/adapter module](../bridge/media.mjs) when exercising trusted synthetic inputs with real codecs.

## Shared v1 server-derived references

Both fixtures share one server-derived, opaque reference object with exactly these seven fields:

```js
{ home, binding, generation, audience, thread, event, initiative }
```

- `deriveRefs(secret, scope)` derives each field with HMAC-SHA-256 from a 32-byte server-only secret, a version tag (`manolo.initiative.v1`) and trusted scope values. Outputs are frozen 64-hex strings; raw home, thread or event identifiers never travel in them.
- References are not callable capabilities. Every media read/send/link and every presence start/refresh compares the full reference object against server state and rechecks an independent authorization callback and consent callback.
- A media ID is only a server lookup key and is never a bearer token. Using an ID without the exact current references, after revocation, after expiry, or from another audience/home/binding/generation/thread/event/initiative is denied. Task links contain metadata and the media ID only: no bytes, data URLs, provider URLs, captions or agent traffic.

## Media fixture

[`initiative-media.mjs`](../test/initiative-media/initiative-media.mjs) is a memory-only store and turn runner. Construction fails closed unless `enabled: true`, `synthetic: true`, `isolated: true`, and strict boolean `authorize` and `consent` functions are all supplied. Every operation rechecks both callbacks; missing/non-boolean/throwing callbacks, revoked consent or absent isolation deny. There is no production activation path.

### Server-bound media records

At ingest the server computes SHA-256 over the bytes and binds a frozen record to:

- **Purpose:** `conversation-input` or `reply-artifact`; sending requires `reply-artifact`.
- **Provenance:** adapter (`roam`, `whatsapp`, `discord`, `telegram`) and `source: synthetic`, with server `receivedAt`. Caller-supplied URLs, extra fields, live provenance or unknown adapters are rejected.
- **Media:** kind (`screenshot`/`image`, `voice-note` or `audio`), normalized MIME, caption (≤2,048 UTF-16 units) and size.
- **Digest/expiry:** server-computed digest, creation time and bounded expiry (default 5 minutes, maximum 30 minutes). The caller cannot re-purpose, re-tag, re-provenance or extend a record.

Bytes are copied into the in-memory record and copied again on read. Returned read buffers cannot mutate stored bytes. Revocation is bound to the same exact references and wipes the resident byte buffer immediately; expiry is checked against the injected clock at every access. Expired buffers are wiped opportunistically on access, ingest, `purge()` or explicit `close()` teardown—not automatically at the expiry clock tick; there is no background sweeper. The record count is capped at 128 (configurable lower, never higher). There is no disk persistence, history, backup or recovery, and no duplicate durable ledger. A disposable turn uses a `claim` callback backed by [bridge/ledger.mjs](../bridge/ledger.mjs) before any fetch; a duplicate event returns `duplicate` without downloading or processing again.

Trusted refs, provenance, platform, TTL options and voice policy are snapshotted before even the first authorization callback and never read through mutable caller aliases; provenance adapter must match platform. Every reply, including unsupported/failed fallback text, is minted server-side and bound in an internal handle to the exact origin refs, platform, phase (`reply` or `fallback`), event ticket and retention expiry. Input-derived text and artifact replies are additionally bound to the exact originating input ID: `deliverReply` revalidates live input read consent, expiry and revocation immediately before delivery. Generic unsupported-media fallback uses an event-only contract. Both input-derived replies (including text fallback) and event-only fallback recheck explicit `reply` and `send` authorization at final release immediately before invoking the adapter; withdrawing reply consent denies delivery with zero adapter calls. Voice policy is re-evaluated after synthesis and immediately before sending a voice artifact, falling back to bound accessible text only while general `reply` and `send` authorization remains valid. Model-created and synthesized artifacts are marked as reply-bound: direct `media.send` cannot bypass `deliverReply`, its input liveness checks, voice policy, or one-shot delivery. `deliverReply` rejects forged or cross-audience/cross-platform/cross-phase handles, rechecks authorization and expiry, and consumes a one-shot delivery claim before invoking the adapter. Artifact `send` also consumes its own one-shot claim. Only literal `true` (direct or resolved) acknowledges a handoff. Missing, numeric, string and object results do not count. An unacknowledged handoff, failure, timeout or rejected Promise quarantines that reply as uncertain; repeated delivery is denied rather than retried. All reply types use the same validated TTL ceiling (default 5 minutes, maximum 30 minutes).

### Format, isolation and parsing ceilings

- v1 fixture media is limited to **PNG/JPEG images/screenshots** and **Ogg Opus audio/voice notes**. Length is checked before copying or base64 decoding. PNG validation walks bounded chunks, verifies CRCs, IHDR fields, IDAT zlib output size and IEND; Ogg validation checks non-reflected Ogg page CRCs, page sequence/serial, OpusHead, OpusTags and bounded audio pages; JPEG checks bounded marker structure. Unsupported types (PDF/documents, general files, video, SVG/HTML, archives, arbitrary MIME) return an accessible generic text fallback and never reach a codec or model in this fixture.
- A **voice note** is distinguished from an **ordinary audio file** by trusted adapter metadata (`ptt`/voice flag), never by MIME alone. A single outbound media policy covers both model-supplied and synthesized artifacts: a voice-note artifact requires voice originating from a voice-note input with explicit voice permission; otherwise the reply becomes accessible text. Ordinary audio is transcribed/labelled and answered in text even when voice replies are enabled.
- Files are bounded to 3 MiB (configurable lower, never higher), captions to 2,048 units, media expiry to 30 minutes and fixture records to 128 (configurable lower, never higher). Multi-attachment messages are not accepted by this fixture. Unsupported or oversized attachments fail closed to a generic accessible text fallback without calling model/codec.
- Attachment descriptors accept bytes only from the trusted adapter callback. Arbitrary URLs, redirects, filenames/paths, HTML/SVG/PDF parsers and provider links are rejected. The fixture never downloads a URL or forwards raw provider URLs.
- Trusted synthetic inputs can use the existing real `bridge/media.mjs` path: `collectAttachment` for size/digest validation, `modelInput` for image normalization/audio decoding through the bounded FFmpeg invocation, `synthesize` for mock-speech WAV→Ogg Opus conversion and `voiceBody` for Ogg Opus/PTT validation. That test mocks speech/model HTTP locally, makes no external provider call, decodes the generated synthetic Ogg and returned voice with FFmpeg, and distinguishes genuine missing prerequisites from import regressions. Structural validation and `isolated: true` are **not parser isolation or a sandbox**: they are fixture preconditions for trusted synthetic inputs. Real codec invocation is restricted to those verified trusted synthetic fixtures; production codec workloads still require a separately isolated, resource-bounded deployment and must not parse arbitrary hostile media here.
- Consent for processing is represented by the required strict `consent` callback; isolation by the required `isolated: true` trust precondition. They are fixture preconditions, not a production sandbox. Production would still need independent workload isolation, network policy, retention/deletion, resource limits and provider review before any activation.

### Synthetic turn behavior

`runMediaTurn` orders the gates as follows:

1. Verify fixture readiness and exact references.
2. In groups, verify a **real structured mention** from the platform metadata (for example WhatsApp `contextInfo.mentionedJid`, Discord `mentions` plus `<@id>`, Telegram entities or Roam mentions). Plain `@text`, captions, display names and arbitrary booleans never count.
3. Recheck authorization, claim the event in the existing ledger, then recheck authorization immediately before the trusted adapter fetch callback. Denied or duplicate events never fetch.
4. Fetch only from the trusted callback, reject unexpected URL fields, classify and validate bytes, ingest as a server-bound `conversation-input`, then resolve a **live authorized read** immediately before codec input. Raw fetch bytes are never passed directly to a codec.
5. Run the injected codec/model path with live read and authorization rechecked after every asynchronous boundary: after conversion before model submission, after model completion, and after synthesis before reply creation. Read denial, revocation or TTL expiry during conversion/model/synthesis stops before the next stage or reply; codec `permitted()` is not trusted as the only gate.
6. A permitted inline artifact (model-supplied or synthesized, under the single outbound policy) is ingested as `reply-artifact` and later sent by `deliverReply` after binding, authorization, expiry and one-shot checks immediately before the adapter call. If the artifact is not permitted, invalid or synthesis is unavailable, the final user-facing text is returned as bound accessible text fallback. If authorization itself is revoked or the input expired, the turn is denied rather than bypassed.

The tests cover a synthetic support-request screenshot returning a permitted inline artifact, voice-note → voice reply and voice-note → accessible text fallback, ordinary audio → text reply, model-supplied voice artifact policy denial, artifact denial fallback, reply binding/one-shot/uncertain quarantine, final reply-consent withdrawal for plain/artifact/voice-fallback/event-only fallback with zero adapter calls, artifact delivery-binding bypass denial, live read denial and expiry/revocation during codec/model/synthesis, input revocation/expiry before delivery for text and artifacts, refs/provenance mutation during callbacks/fetch, voice-policy re-evaluation after synthesis and before delivery, structural PNG/Ogg validation and Ogg CRC, oversized synthesis before `voiceBody`, record/TTL limits, retention/purge/close, replay, cross-audience/denial/revocation/expiry, hostile/unsupported inputs and a group mention-before-fetch check.

## Bounded presence fixture

[`initiative-presence.mjs`](../test/initiative-media/initiative-presence.mjs) is a disabled synthetic-only state machine with the same explicit enable/isolation/consent/authorization prerequisites. It takes a fake clock in tests and rechecks authorization and consent on start and on each refresh; checks are strict booleans and exceptions deny.

- A lease is **5 seconds**, refresh runs every **3 seconds**, and hard activity stops at **20 seconds**. A lease-expiry timer clears activity even if a refresh callback is delayed or lost; a delayed refresh beyond the lease clears instead of extending stale activity.
- Activity starts only for a reply-warranted turn. Denied turns, listen-only modes and unsupported transports emit no indicator and schedule no timers.
- Transports must implement a defined synchronous contract: only literal `true` is success. Promise/thenable results are treated as failure, their rejections observed, and async transport callbacks are not accepted.
- For transports without an explicit clear action (Telegram), no refresh is sent whose 5-second lease would extend past the absolute 20-second deadline; the last valid lease expires at or before the deadline.
- Delivery, cancellation, failure, interruption, revocation and the 20-second timeout clear immediately (once) and cancel timers. Revocation prevents restarting activity for that reference scope.
- Recording and upload indicators are mapped only where the transport supports them. Unsupported indicators are no-ops.

## Transport matrix

This matrix separates **current repository adapters** from the **#303 offline fixture**. “Fixture” means the synthetic modules in this directory model the behavior offline; it does not mean the live adapter exports it. No row authorizes live credentials, accounts or deployment.

### Media and content

| Transport | Text | Images / screenshots | Documents / PDF | General files | Voice note | Ordinary audio | Video | Captions | Multiple attachments | Unsupported types |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Roam** | Stock native text; fixture refs/types only | Stock session image input exists; fixture models synthetic screenshot only | Not in this fixture; stock Coding files separate | Not in this fixture | Not implemented by fixture/Roam adapter | Not implemented | Not implemented | Native text or media caption remains untrusted; fixture caption bound ≤2,048 | Not modeled | Fixture returns accessible fallback; no hostile parser |
| **WhatsApp** | Current bridge: verified text only except opt-in family group media path | Current family group accepts JPEG/PNG after claim; fixture models scoped synthetic screenshot | Current family group: PDF (`pdftotext`), plain text/CSV bounded 32,000 bytes; private DM media not supported | Unsupported/ignored by current bridge | Current family group accepts Ogg Opus audio; fixture separates PTT voice note and permits voice reply or text fallback | Fixture distinguishes non-PTT Ogg audio and answers in text; current bridge does not yet separate it | Current family group MP4 contact sheet first 9 s; fixture v1 rejects video to accessible fallback | Caption accepted/bounded in current family group and fixture | Not supported (one media frame per message) | Generic notice in current family path; accessible fixture fallback; private text path drops media silently |
| **Discord** | Current gateway: incident/channel/thread/DM text within route bounds | Unsupported in current adapter; fixture only models mention/metadata and does not add Discord media | Unsupported | Only one `text/plain` `.txt` attachment 1–3,000 bytes in current adapter; other MIME denies the whole prompt | Not implemented | Not implemented | Not implemented | Not applicable | Rejected (max one attachment) | Denies whole prompt in current adapter; fixture accessible fallback |
| **Telegram** | No runtime adapter in this repository | Not implemented | Not implemented | Not implemented | Not implemented (future must treat voice notes separately from audio) | Not implemented | Not implemented | Not implemented | Not implemented | Not implemented; fixture only defines bounded presence mapping and structured mention rules |

### Replies, reactions, quotes and outbound artifacts

| Transport | Quoted replies | Reactions | Outbound media/artifact | Typing / recording / upload indicators |
| --- | --- | --- | --- | --- |
| **Roam** | Native conversation quoting/thread context is stock UI, not part of this fixture; quoted content is untrusted, never authority | Not handled by fixture; no signal/typing | Fixture returns permitted artifact inline as bytes through trusted callback; task links contain no bytes; no new Roam upload route | No external presence transport in fixture; native activity UI is separate |
| **WhatsApp** | Current bridge has no quoted-reply wire; mention context is separate. Fixture does not accept quoted payload as authority; process current message only | Ignored/not forwarded; no prompt, fetch or activity on reaction | Current family group returns text or Ogg Opus PTT voice; no arbitrary outbound files/images. Fixture models inline permitted artifact via adapter callback only | Fixture maps `composing`/`recording`/`paused`; current bridge does not yet emit presence. Lease 5 s, refresh 3 s, max 20 s; clear on interruption |
| **Discord** | Current adapter accepts a direct reply to the source message within the same authorized route; quote content is still untrusted text | Not handled; no reaction events or activity | Current adapter has no outbound files; agent text only with mentions disabled. Fixture models permitted inline artifact callback only | **No typing/presence**: current trial adapter deliberately requests no typing/presence permission; fixture transport is a no-op |
| **Telegram** | Not implemented; future quoted context must be untrusted reference, never extra audience or authority | Not implemented | Not implemented | Fixture maps `typing`, `record_audio`, `upload_photo`, `upload_document`; no explicit clear action, so activity stops renewing and expires; no runtime adapter exists |

**Graceful fallback rules:**

- **Reactions:** never a prompt, never authorize a binding, never trigger media fetch or typing activity. Current adapters ignore them; fixture has no reaction input.
- **Quoted content:** never widens audience, never supplies media bytes or an arbitrary download URL, and never overrides a current structured mention. Unsupported quoting is ignored while the current authorized message may still be processed; ambiguous or cross-audience quotes are denied.
- **Unsupported media types:** the fixture returns generic accessible text instead of silence and avoids codec/parser invocation. Current adapters retain their documented behavior above (for example WhatsApp private drops media silently, Discord denies the whole prompt). Silence is never evidence of processing.
- **Voice synthesis/artifact denial:** returns accessible text to the user; revocation still stops delivery rather than falling back around authorization.

## Limits and explicit non-claims

- No production adapter, plugin, chart, image, credential, binding or permission change. No live WhatsApp, Discord, Telegram, speech or model service is called. No push, merge or rollout is authorized.
- No durable media store, no new ledger, no queue/reconciliation or exactly-once delivery claim. Reply/record one-shot delivery claims are in-memory and disposable; production must reuse the existing durable ledger semantics and reconcile uncertain sends. Revocation/expiry/audience checks are demonstration gates, not a deployed security boundary.
- No real consent UI, age verification, moderation, transcription accuracy claim, speech quality claim or format conversion beyond the existing bounded `bridge/media.mjs` path. Signature/structure validation is not parser isolation; production codec isolation, resource limits and provider review remain separate gates.
- Raw media is never placed in task links, task notifications, provider URLs or exported helper metadata. `mediaId` is a lookup key only.
- If isolation or consent is missing, both fixtures fail closed at construction or operation.

## One synthetic turn across both fixtures

The [lifecycle test](../test/initiative-media/initiative-lifecycle.test.mjs) shares one opaque scope, fake clock and consent decision between the media store and the indicator lease. It starts activity only after a claimed, validated input reaches the reply path. Listen-only, foreign-home and duplicate events generate no indicator. A foreign cancellation cannot stop the original turn.

The trial caps the whole turn at the shorter of the input lifetime and the presence maximum. Cancellation, timeout or general consent withdrawal stops activity and closes the disposable store even if processing is still pending. Losing only speech permission during synthesis synchronously clears recording, prevents refresh and leaves accessible text available. The final text handoff also clears any remaining recording indication. An interruption after handoff is **uncertain**, not a failed send to retry. A late acknowledgement cannot change that result. Closing the store cannot retract bytes already handed off or forcibly stop a pending callback. The terminal latch lasts one fixture instance; it is not crash recovery or a replacement for durable claims.

Run without bridge dependencies, external codecs or an adapter:

```sh
mise exec -- node --test test/initiative-media/initiative-lifecycle.test.mjs test/initiative-media/initiative-presence.test.mjs
```

## Offline verification

Run only synthetic checks from the repository root:

```sh
mise exec -- npm ci --ignore-scripts
mise exec -- npm ci --prefix bridge --ignore-scripts
mise exec -- node --test test/initiative-media/initiative-media.test.mjs test/initiative-media/initiative-presence.test.mjs
mise exec -- npm run check
```

FFmpeg with libopus and Poppler are needed only for the real-codec subtest, matching [bridge/media.test.mjs](../bridge/media.test.mjs). The test decodes both the generated synthetic Ogg and the returned voice stream with FFmpeg and checks a truncated PNG is rejected by the real codec path. Missing FFmpeg/bridge prerequisites report a skip only when `MANOLO_REQUIRE_REAL_CODEC=1` is not set; with it set, missing prerequisites or any skip fail the command:

```sh
mise exec -- env MANOLO_REQUIRE_REAL_CODEC=1 node --test test/initiative-media/initiative-media.test.mjs test/initiative-media/initiative-presence.test.mjs
```

The core fixture tests use deterministic synthetic PNG/Ogg validation and a fake clock with no timers or network.
