# Connect Telegram or Discord

Private messages match an exact `(transport, userId, chatId)` route to one
agent. There is no fallback. IDs belong to the transport, not to the model.
For Pi workers, DMs, rooms, and browser chat use separate conversations. Use
Manolo-specific bots so any existing OpenClaw bots can keep running.

The [opt-in Infinitary worker](infinitary-worker.md#optional-link-one-telegram-dm) supports only ordinary private text
and at most one explicitly linked Telegram DM. Its browser owner and linked DM share one stock conversation, not
HTTP turn receipts. The Pi features below (attachments, rooms, Discord, Inbox, and work correlation) do not extend
to this worker. The relay can still answer its own commands without delivering a turn; an Inbox link grants nothing.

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

## Telegram attachments

A photo, or an image document (JPEG, PNG, GIF, or WebP), rides its turn as a
prompt image, so the model sees the picture rather than a description of it.
The caption is the turn's text; a picture sent without one gets a source line
instead of an empty instruction. One picture per message, at most 3.3 MB,
checked against the bytes and not against the sender's claimed type. Over the
XMPP bridge the bytes cross in bounded chunks and are never stored in the
relay's queue: the job holds a file id until the turn is submitted, so an
attachment survives a restart and a retry re-fetches the same file. A picture
that cannot be read - expired on Telegram's side, too large, or not one of
those four types - is answered in text instead of being dropped in silence.

A `document`, and any other file-bearing media with no dedicated handler
(video, audio, animation, video note, sticker), is saved as bytes for the
receiving agent instead of being shown to the model. The relay fetches it by
file id, the worker writes it under `attachments/telegram/` in that agent's
workspace, and the turn carries the caption plus a short reference to the
workspace-relative path. The bytes are read back before the turn is admitted,
so the reference is not a claim about a file that failed to land. The name is
generated from the update id and the bytes' own signature (an unknown body
becomes `.bin`); the sender's file name, claimed MIME type and caption are
never trusted, and nothing is opened or executed. At most 8 MB, enforced on
Telegram's report, during the bounded download, over the XMPP chunks and again
in the worker.

Rooms, agents without workspace file tools, and a conversation whose tools
run on a [workspace target](worker-tools.md#workspace-targets-over-ssh)
refuse an attachment rather than naming a path they cannot read. A retry
writes the same deterministic name again, so it replaces rather than
duplicates; a failed transfer is answered in text with the reason, and the
relay keeps no copy of the bytes or the caption.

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

## Inbox decisions over chat

A Task's Inbox question or report is answered on the workspace page, never in a chat message: the message a transport
carries is text to whoever is in that conversation, and a decision is an authenticated action against the exact offer
somebody saw. So the one thing a chat can do is hand over the page.

Send `/inbox` as the whole of a message in a private chat you are already routed from and the relay answers it itself,
with the workspace's Inbox:

```
Your Web Inbox: https://manolo.example/?section=inbox
Sign in there to read and answer it. A reply in this chat is not a decision.
```

The answer is written by the relay, not by the agent: there is no model turn, no Task or item read and no notification
queue entry, so it is the same answer whoever asks and whatever a pod is doing. It names the Inbox tab and no card
(`?section=inbox`, not `?inbox=task:<itemId>`), so a chat message can never carry an item, a Task, a title, an offer
revision, an audience or a receipt. Opening the link grants nothing - the page still asks for an owner session, and every
row in it is a read the ledger authorizes for that principal, with the offer's audience, current membership and
non-self-approval applied on the response itself.

Only a private chat with a configured route is answered, and every other destination keeps the behaviour it had: an
unrouted sender gets nothing, a notification has no author to answer, and `/inbox` in a room is an ordinary message to
that room's agent like any other. Nothing about the command is a decision, an approval or a way to answer an item - it is
the address of the page where those happen.

Set Helm `publicUrl` to the relay's public origin (`MANOLO_PUBLIC_URL`, rendered onto the relay) for the link to appear.
Unset, the same request is answered neutrally - the deployment has no public workspace address, and a reply in chat is
still not a decision - rather than pointed at an address this deployment cannot promise.

## Cross-surface continuity

DM notifications can carry bounded work correlation metadata so replies on
Telegram or Discord reference the originating Web work without mirroring
private transcripts or relaxing principal isolation. A resolved DM answer
begins with one plain line naming the referenced work, re-checked at delivery;
if the pinned context no longer stands, the answer is withheld rather than
delivered without its line.
See [Cross-surface continuity](surface-continuity.md) for verified identity linking,
revocation, reply-to precedence, retention limits, and room boundaries.
