# Connect Telegram or Discord

Private messages match an exact `(transport, userId, chatId)` route to one
agent. There is no fallback. IDs belong to the transport, not to the model.
DMs, rooms, and browser chat use separate conversations. Use Manolo-specific
bots so any existing OpenClaw bots can keep running.

## Telegram DMs

1. Create a bot with BotFather and start a DM. Use a bot with no webhook or
   other poller. Read your numeric user and chat IDs from a trusted Bot API
   `getUpdates` response.
2. Add `MANOLO_TELEGRAM_TOKEN` to the relay Secret and the route below to your
   Helm override. Add `telegram:123456` (with the actual user ID) to the target
   worker's `agents.<id>.owners`, preserving existing entries such as `owner`.
3. Send a DM from the allowed account and verify that another account doesn't
   get a reply.

```yaml
relayConfig:
  routes:
    - {transport: telegram, userId: '123456', chatId: '123456', agent: primary}
```

Telegram can show a best-effort typing indicator while the worker runs;
there are no progress messages. Long replies are truncated. The Bot API has
no idempotency key for sends, so a crash or timeout after Telegram accepts a
reply can cause a duplicate. Undelivered updates expire on Telegram's side;
Manolo does not repair the cursor automatically after a long idle period.

For the optional bridge, see [Telegram over XMPP](../pilots/slidge/TELEGRAM.md).

## Opt-in Telegram rooms

Use the direct Bot API, not XMPP, and configure one binding per room. This is
`relayConfig.rooms` in Helm or the `rooms` array in `relay.json`. Add each
member's `telegram:<userId>` principal to the target worker's
`agents.<id>.owners`:

```yaml
relayConfig:
  rooms:
    - transport: telegram
      chatId: '-1001234567890'
      agent: canary
      wake: mentions
      members: ['123456', '789012']
      instructions: 'Answer scheduling questions concisely.'
```

- **`mentions`:** set `MANOLO_TELEGRAM_BOT_USERNAME` in the relay Secret,
  without `@`. Only matching Telegram mention entities with remaining
  text wake the agent. Plain text and replies to the bot alone don't count.
- **`all`:** eligible text from any allowlisted sender can wake the agent if
  Telegram delivers it. Turn off BotFather privacy mode on a dedicated bot
  if it needs to receive ordinary group messages.
- **Room limits:** only standalone human text is admitted. No forwards,
  edits, service messages, anonymous senders, voice, or forum topics.
  The relay holds at most four active jobs per room session and silently drops
  overflow. Replies attach to the triggering message.

Members share one room conversation. Replies are visible to everyone with
room access, not just the allowlist. Room instructions are non-secret,
limited to 2,000 UTF-16 code units, and configured outside chat. Room turns
don't inherit private instructions, skills, coding tools, paired runtime
access, work links, or a web mirror.

## Discord DMs

Enable Discord after the Telegram smoke test if using both transports.

1. Create a separate bot without administrator permission. A small private
   server shared with the bot can help you open its DM.
2. Turn on Developer Mode to copy your user ID and the DM channel ID. Add
   `MANOLO_DISCORD_TOKEN` to the relay Secret and append the route below.
   Add the corresponding `discord:<userId>` principal to
   `agents.<id>.owners`.
3. Test the allowed DM, a different account, and a guild channel. Only the
   allowed DM should get a reply.

```yaml
relayConfig:
  routes:
    - {transport: discord, userId: '123456789012345678', chatId: '234567890123456789', agent: primary}
```

Quote both IDs so they are not parsed as numbers. Include any existing
Telegram routes in the same list. Discord starts only when a Discord route
exists. It requires no public HTTP callback or privileged Message Content
intent for bot DMs. Guild and group conversations are not supported.

Admitted replies survive relay restart. Gateway resumption is best effort;
messages the relay never received aren't backfilled. Discord's short nonce
window reduces duplicates but does not guarantee exactly-once delivery.
