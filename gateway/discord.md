# Discord gateway — isolated trial, Home Ops v1 draft

**Off by default.** No Discord deployment, credential, service exposure, image publication or live test is part of this trial. This is a separate single-home Node 26 service, not an OAuth gateway feature, a WhatsApp mode, or a token inside a home. See the [home enrollment and review contract](../bridge/discord-agent.md) and [deployment boundaries](../docs/deployment.md). Do not use any existing private home or conversation for validation.

## Home Ops inputs (synthetic example)

Mount `/run/discord` read-only, owned by a trusted operator, never supplied by a chat or by the home. `routes.json` is exact; this example reserves **one** incident before it occurs. There is no catch-all route or agent factory.

```json
{
  "version": "manolo.discord/v1",
  "enabled": true,
  "revision": "trial-01",
  "botId": "100000000000000001",
  "tokenRef": "trial-bot",
  "routes": [{
    "id": "storage-alarm",
    "kind": "incident",
    "home": "trial",
    "agent": "aca9988c-385d-457c-aa6d-441fb0298891",
    "guildId": "100000000000000002",
    "channelId": "100000000000000003",
    "threadId": null,
    "userIds": ["100000000000000004"],
    "mention": "required",
    "sharedAudience": true,
    "incidentId": "disk-001"
  }]
}
```

- IDs from Discord are unsigned 64-bit **strings**, 17–20 decimal digits, no leading zero. Revision, route, incident, event and token-reference labels are 1–80 ASCII letters, digits, `_` or `-`. Home is one lowercase DNS-style label (starts with a letter, maximum 41 characters). Agent is a dedicated lowercase session UUID, never reused. Exactly one authorized human per route, 1–64 unique routes and sessions in one home. No names, roles, mentions, thread titles or forwarded headers are identity.
- `incident`: unique, exact pre-enrolled `incidentId`; thread starts null. `channel`: omit `incidentId`, parent guild text only, thread null. `thread`: omit `incidentId`, give exact non-null public thread ID and parent. `dm`: omit `incidentId` and `sharedAudience`, set `guildId` and `threadId` null, pin an existing one-recipient bot DM channel. No parent fallback. A separate configured channel route explicitly permits parent conversation; prefer incident-only parents. `mention` is `required` (actual Discord mention list **and** textual `<@id>` or `<@!id>`) or `optional`.
- Mount the bot token only in `token-trial-bot` (`token-` plus `tokenRef`). No inline secrets, URLs in alerts, user-provided token paths or query credentials. Discord bot user ID and application ID must both equal `botId`; match authenticated REST and READY identities. Provide the gateway-side `agent.json`, `agent-ca.crt`, `agent-client.crt`, `agent-client.key` as specified by the home contract. Gateway and home independently pin the same home/revision/bot and route audience. Never share keys with WhatsApp, ingress or another home.
- Only with incident routes: `source-ca.crt`, `source-server.crt`, `source-server.key` for the separate private incident receiver. Use a dedicated client CA issuing only to the trusted producer with exact client CN `discord-source-trial` (`discord-source-` plus home). Its client must check the gateway server certificate chain and hostname. No front proxy substituting an identity. Isolate ingress with network policy. Deny Internet ingress and unauthorized egress; allow only Discord HTTPS/WSS, its attachment CDN, the fixed mTLS home endpoint and required DNS. Do not retain request bodies, tokens, links or prompt contents in telemetry.
- Durable, private `/state/discord.sqlite` on a **single writer** volume including SQLite journals; UID/GID 10001, restrictive permissions, no other bot processes. Keep across restarts. IDs, hashes, dispositions and thread mappings persist without chat bodies or credentials. No automatic GC or loss recovery: monitor capacity and stop if state is lost, rolled back or corrupt. Never start a second replica or clear the database to repeat a send.

## Incident exchange and enrollment

The only incident input is mTLS `POST /exchange` on private port 8443, `application/json`, ≤128 KiB via the existing [bridge wire](../bridge/wire.mjs). No public webhook or bot-secret forwarding. The producer owns truthful content, event ordering, incident identity and redaction. Submit one at a time; no automatic redelivery. Example:

```json
{
  "version": "manolo.discord/v1",
  "revision": "trial-01",
  "route": "storage-alarm",
  "incidentId": "disk-001",
  "eventId": "d1-open",
  "state": "open",
  "severity": "critical",
  "title": "Storage threshold crossed",
  "summary": "Synthetic volume above 90%. Check the offline runbook."
}
```

1. Independently authorize the producer, fixed channel audience **and** the fresh isolated agent reservation in the home. The trusted route may post alerts without a working agent. No command in a Discord message approves a binding, grants tool access or changes the destination.
2. An `open` claims the event durably, sends an embed to that parent and creates a type 11 thread **from that bot message**; root ID = thread ID. No search by name, second root, replacement, automatic unarchive or blind retry. Successful HTTP 200 JSON: `{"status":"sent","threadId":"100000000000000005"}` (illustrative). Only after confirmation does the thread become routable.
3. An authorized user replies there, e.g. `<@100000000000000001> What should I inspect?`. The gateway re-reads the exact message and audience. The home checks its independent reservation and binds the first authenticated exact thread according to the home contract. Only that agent can respond, as a reply to the same source message. Bot/webhook/system/forwarded, stale, edited, wrong guild/parent/user or cross-thread inputs are not prompts. Messages older than five minutes or over ten seconds ahead by snowflake are denied. No answer is sent on a silent result. Responses are bounded to 2,000 UTF-16 units, no pings (`allowed_mentions.parse=[]`, `replied_user=false`), link previews suppressed for agent text. Output is still untrusted text; Discord users can follow links or copy it.
4. Use new `eventId`s for `update` and `resolved` with the same incident/route/revision. Severity is `info`, `warning` or `critical`, nonblank title ≤160 (one line), summary ≤1,800 UTF-16 units. No arbitrary destination, URL field, attachments, components or raw embed object. Updates and final resolution are embeds **in the original thread**, not parent edits. Resolution closes gateway routing permanently; it does not delete history, close the agent, revoke consent or mutate Discord thread settings. No reopen. A new incident requires a fresh reservation.
5. A repeated confirmed `(incidentId,eventId)` returns `duplicate` with original `threadId`; changed content is `conflict`. Invalid input or ordering is `rejected`; a recorded rejection stays rejected. `unavailable` is not acceptance (e.g. not READY or busy). `uncertain`, lost response, timeout, unconfirmed POST, restart during submission or missing confirmation: stop, inspect provider and ledger privately, **never replay a prompt or create a replacement**. A pending incident write quarantines that incident. No cancellation/repair API. Malformed wire requests and untrusted clients fail at HTTP/TLS. Read status, not just HTTP 200.

## Bot permissions and safety boundaries

Use a dedicated bot and single shard. No Administrator, Manage Threads, webhook, moderation or owner privileges. Gateway v10 intents: `DIRECT_MESSAGES` for DMs, `GUILDS` + `GUILD_MESSAGES` for guild routes and privileged `MESSAGE_CONTENT` only for optional-mention guild routes (requires portal approval). No typing, presence, bulk history or member-list subscription. Confirm REST guild/member access for these exact accounts in a separately authorized canary; failure denies routing.

Require a dedicated guild text channel with exactly three explicit overwrites: deny `VIEW_CHANNEL` to @everyone; individual bot and sole user allow `VIEW_CHANNEL`, `READ_MESSAGE_HISTORY`, plus `SEND_MESSAGES` for channel routes or `SEND_MESSAGES_IN_THREADS` for threads. Incident bot additionally needs `SEND_MESSAGES`, `EMBED_LINKS`, `CREATE_PUBLIC_THREADS`. Allow the human `ATTACH_FILES` only if desired. All routes under a parent must keep the **same viewer**, even across revisions on this ledger. Never repurpose a parent for a different audience, widen historical ACLs, or share a parent across deployments. Guild owners, administrators and anyone controlling ACLs, integrations or storage can see or expose history despite channel overwrites. **Not private**: `sharedAudience:true` acknowledges that elevated access for every guild route; review those principals out of band. Do not post private home material. Manual changes after the last GET can race a send, including Discord auto-unarchiving on POST. Pause the service before changing ACLs. Locked/archived/deleted/wrong-owner incident threads and absent roots fail checks; never rely on root deletion to remove a thread.

Only one authenticated UTF-8 `text/plain` attachment, 1–3,000 bytes, ASCII basename (letters/digits/`_`/`-`, ≤60) plus `.txt`, is eligible. Claim and check source first, GET exact `https://cdn.discordapp.com/attachments/{channel}/{id}/{name}` from the live message, no bearer token or redirects, 5 s timeout, matching size, type and valid nonbinary text. Label untrusted text for the agent, 4,000 units total; no signed URLs, filesystem paths or arbitrary fetches sent home. Unsupported/broken attachments deny the whole prompt, not just the file. No outbound files. No user-controlled rich embeds. Text is still a prompt-injection and disclosure risk.

One ordered lane, 32 outstanding operations; overload can stop the service. In-memory resume only, jittered heartbeat, watchdog, authenticated generation and bounded replay before RESUMED. Sequence is **not** durable acceptance. Disconnects, backlog, certificate changes, worker loss, rate limits and crashes can lose work; at-most-once claims are not exactly-once delivery. No history backfill. Single REST lane conservatively pauses all routes on 429/reset, honors fractional seconds, bounded retries only on explicit 429 with fresh preflight; stable message nonce is secondary protection, never a recovery mechanism. No automatic reset of exhausted identify budget. Use restart backoff and check Discord session-start limits before operator restart.

## Build and rollout gates

```sh
mise exec -- npm ci --ignore-scripts
mise exec -- npm ci --prefix bridge --ignore-scripts
mise exec -- npm test --prefix bridge
mise exec -- node --import @earendil-works/pi-roam/v1/testing/register bridge/discord-agent-check.mjs
mise exec -- npm run check
docker build -f Dockerfile.discord -t manolo-discord:check .
docker run --rm --network none --read-only manolo-discord:check
```

The standalone image's disabled entrypoint exits before opening sockets or state. Enabling would require **both** `MANOLO_DISCORD=enabled` and `enabled:true`, a separately reviewed image digest, storage, ingress policy, credentials, explicit owner consent and a new deployment decision. No chart change or active Home Ops manifest here. Gate on CI, safety review, disposable guild permission and attachment checks, restart, duplicate and disconnect tests before considering any real route. Approve live provider tests separately. Home enrollment is a separate managed capability gate; do not infer rollout from a build.

**Stop procedures differ.** Today/home review or revocation controls agent access, **not** authenticated source alerts. To stop alerts, isolate the producer and stop the Discord service; to stop both also revoke the home binding. Disable startup, remove source trust and rotate bot credentials on suspected exposure. Preserve private ledger and reconcile in-flight operations before any restart. Changed mount contents stop service; use coordinated cold revisions (a changed revision does not inherit open bindings). No safe hot reload, replay or rollback to stale state.

**CI selection is not activation.** The default `.dockerignore` excludes Discord modules from the existing WhatsApp image; only `Dockerfile.discord.dockerignore` admits the standalone adapter for its separate smoke build. There is no Discord publish job. Existing conservative main-push filters still select home/gateway/WhatsApp publication for a common `.dockerignore` change and WhatsApp for `bridge/` edits. The home-side managed code and `bridge/discord-agent.mjs` also select the conditional signed canary when releases are enabled. These are future merge effects to review before merging, not evidence that any image or capability is running.
