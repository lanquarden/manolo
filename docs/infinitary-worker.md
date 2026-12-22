# Legacy Infinitary private text worker

For the primary deployment target, follow the [stock Infinitary runbook](deployment.md#maintainer-runbook) and use the native controller and separate trusted workstation worker. Neither uses this adapter.

The optional Linux text adapter runs beside a fresh stock home and uses public captain AXI commands. The relay admits private text turns and the stock app runs them. Use [Private chat](workspace.md#infinitary-private-chat) in a local browser or the relay's text API to submit a turn and read its receipt or history. Use the native app for stock work; the worker has no Task, card, approval, attachment, runtime, work-session, or Inbox API. Text is not consent for any of those actions. Neither the local browser launcher nor the optional Telegram example below is a step in the stock Kubernetes deployment.

## Start a fresh home on Linux

1. Install the stock [Linux `v0.8.21-alpha.244` release](https://github.com/infinitary-labs/infinitary-apps/releases/tag/v0.8.21-alpha.244) for your machine and verify the published checksum. Use the `infinitary-axi` executable from that same build. The worker requires healthy Linux release `0.8.21-alpha.244` and captain protocol `16.0.0` at startup and before each AXI conversation send or read. The Manolo worker is Linux-only. Native Windows desktop operation is assumed, not verified here.
2. Use an unprivileged OS account with a working Chromium sandbox and Git. Create two fresh, separate, private directories on persistent storage, for example:

   ```sh
   umask 077
   export INFINITARY_DATA="$HOME/infinitary-private/profile"
   mkdir -p -m 700 "$INFINITARY_DATA" "$HOME/infinitary-private/turns"
   infinitary --user-data-dir="$INFINITARY_DATA"
   ```

3. In the native app, finish initial Settings, configure and select a working First mate under **Settings → Intelligence**, and enable **Settings → Integrations → Infinitary command**. Confirm that a harmless text question gets a reply in the native composer. No device pairing is needed. Leave this home running, or quit it cleanly and use `infinitary --user-data-dir="$INFINITARY_DATA" run` for the same home ([upstream `run` guide](https://github.com/infinitary-labs/infinitary-apps/blob/a46cd095e7f43225746cd4465efeacb2ffa2ba76/docs/run.md); Linux needs Xvfb without a desktop display). Start only one stock app for the profile. `--user-data-dir` selects the app profile; `INFINITARY_DATA` tells AXI where to find it.

Use one Manolo agent and one worker process per home. Keep the profile and the worker state private to the trusted operator account; AXI is a captain interface, not a privilege boundary against another local process acting as that account. Mutually trusted projects may share this home. Use separate homes for people or projects that must not share model context. The first mate sees a single stock conversation, including native input and any explicitly linked DM. Owner-scoped Manolo status and history receipts do not partition what the first mate can recall in a new reply.

## Launch local browser chat

Use Node 24, a running stock home from the steps above with **Infinitary command** enabled, and a [trusted packaged Next export](local-development.md#package-next-for-standalone-private-chat). Run the launcher under the same unprivileged OS account as the stock home. Keep the existing persistent profile separate from `MANOLO_HOME_ROOT`, a private persistent directory for the standalone relay and worker state. Use absolute paths and owner-only directory permissions (`0700`); the parent of `MANOLO_HOME_ROOT` must already exist. Provision a separate owner-only file (`0600`) containing a randomly generated password of 32–256 non-space printable ASCII bytes, optionally followed by one newline. Keep the password out of the command, shell history, and logs.

From the repository root, for example:

```sh
INFINITARY_DATA="$HOME/infinitary-private/profile" \
INFINITARY_AXI=/usr/bin/infinitary-axi \
MANOLO_HOME_ROOT="$HOME/infinitary-private/manolo" \
MANOLO_INFINITARY_OWNER=alice \
MANOLO_AGENT_ID=private-home \
MANOLO_PASSWORD_FILE="$HOME/infinitary-private/browser-password" \
PORT=8090 node tools/infinitary-home.mjs
```

Open `http://127.0.0.1:8090/` (use the port the launcher prints when setting `PORT=0`) and sign in as `alice` with the password from the file. Both listeners are loopback-only; do not expose this launcher through a public endpoint or proxy it onto a shared origin. The launcher opts the dedicated relay into Infinitary browser mode and provisions ephemeral admission signing keys; it keeps no persistent signing secret. It reads the packaged `workspace/bundled-next.json` only, not a loose export, demo UI, or signed override. It does not install or start stock Infinitary, reset its profile, configure chat channels, or activate schedules. Stop the standalone relay and worker with Ctrl+C; retain the profile and Manolo state for the next launch.

## Connect the relay manually

Use Node 24 and install the checkout's dependencies (`npm ci`). Run the worker under the same OS account as the stock home. From the checkout, using the paths from above:

```sh
export MANOLO_AGENT_ID=private-home
export MANOLO_INFINITARY_OWNER=alice MANOLO_OWNERS=alice
export MANOLO_DATA_DIR="$HOME/infinitary-private/turns"
export INFINITARY_AXI=/usr/bin/infinitary-axi # use the absolute path from your package
HOST=127.0.0.1 PORT=8091 node src/infinitary-worker.mjs
```

Inject `MANOLO_AGENT_TOKEN` and `MANOLO_ADMISSION_PUBLIC_KEYS` in this process's private environment. Use a random token of 32–256 non-space printable ASCII characters for the relay/worker pair. The key set is a JSON object mapping a key ID (for example `local`) to its Ed25519 **public JWK**. The worker never needs the signing key, the browser password, or a bot token. Startup is ready when the worker prints `infinitary worker listening on 127.0.0.1:8091`. Keep the same canonical profile path and worker state on restart: the state records the agent, profile, browser owner, and optional bot/user binding and refuses a different binding. `MANOLO_OWNERS` is the active grant list, a comma-separated subset of the bound principals. Removing a principal from it and restarting disables that principal's worker access without changing the saved binding. A relay login or route alone does not grant worker access.

In a separate relay process, set `MANOLO_RELAY_CONFIG` to a JSON file with this shape:

```json
{
  "agents": { "private-home": { "url": "http://127.0.0.1:8091", "tokenEnv": "PRIVATE_HOME_TOKEN" } },
  "owners": { "alice": { "agent": "private-home", "passwordEnv": "ALICE_PASSWORD" } },
  "routes": [],
  "inbox": []
}
```

Set `PRIVATE_HOME_TOKEN` to the matching worker token and `ALICE_PASSWORD` to a different random value of 32–256 non-space printable ASCII characters. Set `MANOLO_ADMISSION_KID=local` and `MANOLO_ADMISSION_PRIVATE_KEY` to the matching Ed25519 private JWK; only the relay receives it. Provision these values through a private launcher or secret store, not in the JSON file, shell history, or logs. Give the relay its own `MANOLO_DATA_DIR`, separate from both directories above. Start it with `HOST=127.0.0.1 PORT=8080 MANOLO_INTERNAL_HOST=127.0.0.1 node src/relay.mjs`. For Private chat on this dedicated relay, also set `MANOLO_INFINITARY_AGENT=private-home` and provide the matching packaged Next export. This selects the browser UI; it does not grant worker access. Leave demo mode, work-session and runtime options off and keep the worker listener private.

### Optional: link one Telegram DM

Decide the binding before the first worker start. Verify the bot and the user's numeric ID from the trusted Telegram account and Bot API; configuring a mapping does not prove that the browser login and DM belong to the same person. Link only an account whose access to the shared stock context the operator has explicitly approved.

- Relay: inject `MANOLO_TELEGRAM_TOKEN` for a dedicated direct Bot API bot with no other poller or webhook. Add `{"transport":"telegram","userId":"123456","chatId":"123456","agent":"private-home"}` to `routes`, using the actual private user/chat ID in both fields. Keep `inbox` empty; do not add rooms or other transport routes to this worker.
- Worker: set `MANOLO_TELEGRAM_BOT_ID` to that bot's numeric ID (the portion before the colon in its token), `MANOLO_INFINITARY_TELEGRAM_USER=123456`, and `MANOLO_OWNERS=alice,telegram:123456`, using the same actual IDs. Without a DM, omit both Telegram variables and keep `MANOLO_OWNERS=alice`.

Verify with harmless text from the linked DM and confirm an unconfigured sender is not routed. A DM reply does not expose a browser receipt, or vice versa, even though the same first mate sees both surfaces.

## Send and verify a turn

Authenticate to the **relay** as `alice` (the `/login` session or HTTP Basic on a trusted local connection). Send `POST /api/turns` with `Content-Type: application/json`, `X-Manolo-Request: 1`, and a body such as `{"id":"hello-1","text":"Reply with hello."}`. Use a client ID of 1–128 ASCII letters, digits, underscores, or hyphens; `inbox-answer-` followed by 64 lowercase hex digits is reserved. Send ordinary text of 1–4,000 UTF-16 code units with some non-whitespace. Avoid control characters, invalid Unicode, slash commands, and `[manolo:` markers. Send neither images nor extra fields.

**Busy (HTTP 429) is not a failed turn.** The worker allows one unresolved adapter turn per home across the browser and linked DM. While it is pending, a different principal/client ID pair gets 429 without reserving that ID or dispatching it. The relay requeues a busy Telegram submission before admission. For Web, if the pending turn is yours, read its original `GET /api/turns/:id` until it settles. If not, wait for the other client; do not retry an unadmitted submission automatically. A busy response exposes nothing about the pending turn and does not trigger a stock read on another principal's behalf.

**Keep the original ID and exact text.** The durable receipt binds the input including whitespace; only the dispatched text is trimmed. An identical repeat under the same ID returns pending or the cached outcome without another send. Changed input under that ID returns 409. An admitted send is never retried, even after an error or restart.

**Poll as the submitting principal.** `GET /api/turns/hello-1` checks a pending receipt against the full marked question in the newest 30 stock rounds. An ACK is not a reply. Queued, withdrawn, problem, or ambiguous rounds are not successful evidence. Only an exact completed round with a safe reply can succeed: the worker uses the [native conversation's display text](https://github.com/infinitary-labs/infinitary-apps/blob/a46cd095e7f43225746cd4465efeacb2ffa2ba76/src/shared/lastTurn.ts#L21-L43), `reply.words` when present, otherwise `reply.text`, up to 16,000 UTF-16 code units. `GET /api/turns` lists up to 30 of your own receipts and can expire them, but does not check stock for replies. Verify a completed reply and that an unauthenticated request cannot read it.

**Keep native asks separate in time.** Stock [attributes a reply to only the latest overlapping ask](https://github.com/infinitary-labs/infinitary-apps/blob/a46cd095e7f43225746cd4465efeacb2ffa2ba76/src/core/orchestrator/takeBack.ts#L296-L307); the worker's limit does not cover the native composer or other captain clients. Let a native ask finish before submitting through Manolo, and don't send a native ask while an adapter turn is unresolved. An unresolved receipt expires after five minutes and is reported as failed on the next check; that only settles the receipt. It cannot suppress a late stock reply, cancel stock work, or prove that nothing happened. Inspect the native conversation before deciding whether to send anything new.

## Carry over preferences and review jobs separately

After private chat is usable, decide which preferences to re-enter. In the native Infinitary composer, give the First mate a short, explicit request to remember just the selected tone or reply preferences as a standing direction scoped to **First mate only**. Verify the saved wording and scope in **Knowledge → Directions**. This scope does not put those directions into crewmate instructions. Do not copy personality or profile files, conversation history, or secrets into the new home or repository. See the [pinned Knowledge guide](https://github.com/infinitary-labs/infinitary-apps/blob/a46cd095e7f43225746cd4465efeacb2ffa2ba76/docs/knowledge.md#standing-directions).

Review old jobs without moving or enabling them as part of chat setup. Stock recurring intervals have a 15-minute minimum, and additional daily or weekly times must be at least 15 minutes apart. A shorter cadence is not a direct match. When separately authorized to port a compatible job, review its prompt, time zone, next runs, missed-run behavior, and integration needs in native **Settings → Automation**. Use **Save draft** to keep it inactive; turning it on is a separate owner decision. This launcher does not move WhatsApp, Discord, voice, or jobs. See the [pinned Automation guide](https://github.com/infinitary-labs/infinitary-apps/blob/a46cd095e7f43225746cd4465efeacb2ffa2ba76/docs/automation.md#a-rule).

## Change the pin deliberately

This is a clean start, not a migration or rollback procedure for an old Manolo or Infinitary profile. Keep the stock app and AXI pinned together. An update replaces the installed program (including other accounts using that installation); an upstream command-mode run can stop with exit 75 on replacement and relies on its starter to restart it. Linux install costs depend on the package: deb/rpm normally need install authorization, an AppImage needs its own file to be writable, and recipe-based packages update through the package manager. Review the [upstream update rules](https://github.com/infinitary-labs/infinitary-apps/blob/a46cd095e7f43225746cd4465efeacb2ffa2ba76/docs/alpha.md) before approving any update.

The pinned Windows desktop installer is experimental and unsigned; updates are per-user and rely on the release site and published checksum, not a publisher signature. Keep OS security policy intact and use Linux if it blocks the Windows build.

A newer stock build can migrate its saved data, and an older build rejects unknown formats or database migrations. Stable vs. alpha is not a compatibility guarantee and toggling the channel is not a rollback. Before changing the pin, test the candidate app/AXI pair and Manolo's admission, reconciliation, and restart on a separate fresh home; review [saved-data compatibility](https://github.com/infinitary-labs/infinitary-apps/blob/a46cd095e7f43225746cd4465efeacb2ffa2ba76/docs/saved-data-compatibility.md) before opening retained stock data with it. An unreviewed AXI version is not a supported upgrade.
