# Discord agent enrollment (offline trial)

**Off by default.** No production service, bot, live route, token, endpoint or image rollout is provisioned. The [Discord gateway](../gateway/discord.md) handles Discord identity, REST permissions, incidents and posting. The managed Kurowire plugin in one private home independently controls whether a particular sender may prompt a particular worker. Neither a Discord reply nor a shared view grants authority. A producer can send alerts without a working agent. Revoking the agent **does not stop alerts**; stop the producer and gateway separately.

## Independent trust

Use disposable installations only. Keep the bot token and producer credentials out of the home. Use separate read-only operator mounts outside the project, a dedicated CA and leaf certificates for this pair only, and a fresh shared 32-byte random key (64 lowercase hex characters). Never reuse WhatsApp credentials, another home's trust, forwarded identity headers or user-controlled URLs. No secret values belong in review, chat, logs or source control.

* Gateway `/run/discord/agent.json`: exact keys `home`, `revision`, `botId`, `key`, `url`. Use an HTTPS URL with path `/exchange`, no userinfo, query or fragment. Supply `agent-ca.crt`, `agent-client.crt`, `agent-client.key`; client CN `discord-gateway-trial` for home `trial`.
* Home `/run/manolo-discord` (test override `MANOLO_DISCORD_DIR`): `receiver.json` with the same four non-URL fields plus integer `port` (1025–65535). Supply `ca.crt`, `tls.crt`, `tls.key`; server CN `discord-home-trial`, SAN matching the gateway's fixed URL. The listener binds **127.0.0.1 only**. This trial uses one loopback network namespace; separate hosts would need separately approved isolated transport preserving end-to-end TLS. Do not expose a public route. Missing receiver means no listener.
* Requests and replies use `manolo.discord/v1`, mutual TLS and direction-specific HMAC-SHA256 bound to home, revision, bot and timestamp. Replies also bind the request MAC. The gateway is trusted to attest current Discord identities, membership and incident root; the home cannot verify Discord independently. A stolen gateway identity plus key could forge those attestations. Protect both processes, storage, clocks and the model provider. Stop both ends before changing credentials, restart and review with a new revision.

## Review one exact audience

1. In a private project use one trusted ordinary primary and **one fresh empty private non-operator session per route**, never the primary, WhatsApp session, another user's worker or an existing conversation. Use the same primary for both transports. On a legacy WhatsApp installation revoke and reconfirm its original binding first to persist that primary. Existing WhatsApp-only operation requires no change. Reserve a single linked Markdown note per agent, no other links, tasks, checks, grants, pending decisions, cell or elevated rights. Pin its model/provider. The sealed worker cannot use tools, delegate, automatically compact or retry. A failed confirmation can leave permanent safety reservations; do not recycle workers.
2. Use a dedicated guild parent with immutable membership and permissions. Public thread history is visible to the parent audience, guild owner and administrators, including future readers with history permissions. One approved sender does **not** make a guild thread private. Role, brief, inherited instructions, grid text, linked note, project and worker context must contain **no DM-only data or secrets**. Keep the project empty of unrelated context. The model sees prompts, channel instructions, untrusted attachment text and previous turns. Recipients may elicit or copy that information. Tool denial is not a confidentiality filter.
3. Independently provision `bindings.json` on the home. Example matching the gateway guide (replace symbolic local identifiers with actual IDs from the disposable installation):

```json
[{
  "home":"trial", "revision":"trial-01", "botId":"100000000000000001",
  "route":"storage-alarm", "kind":"incident", "incidentId":"disk-001",
  "guildId":"100000000000000002", "channelId":"100000000000000003",
  "threadId":null, "userId":"100000000000000004",
  "agent":"aca9988c-385d-457c-aa6d-441fb0298891",
  "owner":"person-id", "project":"project-id", "grid":"grid-thing-id",
  "primary":"ordinary-session-id", "pin":"linked-pin-id", "document":"markdown-thing-id",
  "provider":"model-provider-thing-id", "model":"model-id"
}]
```

   All fields required; use `null` for absent IDs. `route` matches gateway route `id`; `userId` is its single allowed author. For `dm` use the exact bot DM channel and null guild/thread/incident. For `channel` use the exact guild and parent with null thread/incident. For `thread` also pin the exact thread ID, incident null. For `incident` preapprove one exact incident and parent, never a wildcard: the first authenticated gateway delivery for the verified bot-created root permanently pins the thread **before** worker admission, even if admission later fails. Review again to see the pin. A changed thread cannot take over.

4. Signed-in owner: open **Discord channels** in the managed coordination view, enter the provisioned route ID, review every ID, inherited instruction and linked note, and explicitly confirm. A stale review cannot authorize edited contents. Changes require matching consent before dispatch. The same owner can revoke by route even without the current binding file. Revocation invalidates the consent generation, not already delivered material or a prompt already submitted. Confirmed status is a snapshot, not proof the bot or agent is online.

## Failure and retirement

The home rechecks the approved context, privacy, worker seal and native cursor before submission and before returning an answer. One exact plugin receipt may produce up to 2,000 UTF-16 units of plain text, or `[NO_REPLY]` for silence. No general chat fallback. The gateway rechecks the source and posts only there. Lost worker, stale cursor, timeout, membership drift or ambiguous delivery: **do not replay**. Stop and inspect privately. If the gateway is disconnected, neither an alert nor an agent response should be assumed delivered.

Persist the private home including `discord.sqlite`, grant/task/trace reservations, native conversation state and the separate gateway ledger together. Claims and tombstones survive restart, revocation and revision changes. Never erase, roll back or independently restore a ledger to clear a failure. The home ledger holds IDs, digests, generations, claims and cursors, not message text; stock conversations do retain content. Before downgrade/removal, stop inbound and producer traffic, revoke, quiesce and archive the dedicated sessions and retire trust. A previous plugin cannot enforce new reservations.

Offline verification: `mise exec -- node --import @earendil-works/pi-roam/v1/testing/register bridge/discord-agent-check.mjs` uses disposable certificates, stock workers, a scripted model and synthetic Discord socket/REST. It does not validate live Discord, deployment or provider confidentiality.

After the synthetic restart, the fixture allows five seconds for two checks together: an active review of the same DM route with the pre-restart review digest, and an authenticated loopback `GET /exchange` using the fixture certificates. An inactive or changed review fails immediately. The wire listener checks the client identity before returning `404` for GET; the probe checks the server identity and requires that specific response. It sends no envelope and cannot claim a message or start a turn. Only readiness is polled, with bounded backoff.

The fixture then checks replay and wrong-thread rejection, sends `Quiet` **once**, and requires `silent` and no new posts. Readiness is a snapshot, not proof of worker or model availability, the reason for a later rejection, or the cause of an earlier `uncertain` result.
