# Run an Infinitary private text worker

Manolo ships this worker as an opt-in CLI, not a deployment default. It runs beside one fresh stock Infinitary home and uses its public captain AXI commands. The relay admits private text turns; the stock app runs them. This is not a replacement for the Pi workspace: use the relay's text turn API for submit, status, and history, and the native app for stock work. The worker has no Task, card, approval, attachment, runtime, work-session, or Inbox API. Text is not consent for any of those actions.

## Start a fresh home on Linux

1. Install the stock [Linux `v0.8.20-alpha.208` release](https://github.com/infinitary-labs/infinitary-apps/releases/tag/v0.8.20-alpha.208) for your machine and verify the published checksum. Use the `infinitary-axi` executable from that same build. The worker checks release `0.8.20-alpha.208` and captain protocol `16.0.0` at startup. This launch recipe is for desktop Linux; Windows worker operation is unverified.
2. Use an unprivileged OS account with a working Chromium sandbox and Git. Create two fresh, separate, private directories on persistent storage, for example:

   ```sh
   umask 077
   export INFINITARY_DATA="$HOME/infinitary-private/profile"
   mkdir -p -m 700 "$INFINITARY_DATA" "$HOME/infinitary-private/turns"
   infinitary --user-data-dir="$INFINITARY_DATA"
   ```

3. In the native app, finish initial Settings, configure and select a working First mate under **Settings → Intelligence**, and enable **Settings → Integrations → Infinitary command**. Confirm that a harmless text question gets a reply in the native composer. No device pairing is needed. Leave this home running, or quit it cleanly and use `infinitary --user-data-dir="$INFINITARY_DATA" run` for the same home ([upstream `run` guide](https://github.com/infinitary-labs/infinitary-apps/blob/5f54890380fffedef297b62dfbb40e4afe1584d1/docs/run.md); Linux needs Xvfb without a desktop display). Start only one stock app for the profile. `--user-data-dir` selects the app profile; `INFINITARY_DATA` tells AXI where to find it.

Use one Manolo agent and one worker process per home. Keep the profile and the worker state private to the trusted operator account; AXI is a captain interface, not a privilege boundary against another local process acting as that account. Mutually trusted projects may share this home. Use separate homes for people or projects that must not share model context. The first mate sees a single stock conversation, including native input and any explicitly linked DM. Owner-scoped Manolo status and history receipts do not partition what the first mate can recall in a new reply.

## Connect the relay

Use Node 24 and install the checkout's dependencies (`npm ci`). Run the worker under the same OS account as the stock home. From the checkout, using the paths from above:

```sh
export MANOLO_AGENT_ID=private-home
export MANOLO_INFINITARY_OWNER=alice MANOLO_OWNERS=alice
export MANOLO_DATA_DIR="$HOME/infinitary-private/turns"
export INFINITARY_AXI=/usr/bin/infinitary-axi # use the absolute path from your package
HOST=127.0.0.1 PORT=8091 node src/infinitary-worker.mjs
```

Inject `MANOLO_AGENT_TOKEN` and `MANOLO_ADMISSION_PUBLIC_KEYS` in this process's private environment. Use a random token of 32–256 non-space printable ASCII characters for the relay/worker pair. The key set is a JSON object mapping a key ID (for example `local`) to its Ed25519 **public JWK**. The worker never needs the signing key, the browser password, or a bot token. Startup is ready when the worker prints `infinitary worker listening on 127.0.0.1:8091`. Keep the same canonical profile path and worker state on restart: the state records the agent, profile, browser owner, and optional bot/user binding and refuses a different binding.

In a separate relay process, set `MANOLO_RELAY_CONFIG` to a JSON file with this shape:

```json
{
  "agents": { "private-home": { "url": "http://127.0.0.1:8091", "tokenEnv": "PRIVATE_HOME_TOKEN" } },
  "owners": { "alice": { "agent": "private-home", "passwordEnv": "ALICE_PASSWORD" } },
  "routes": [],
  "inbox": []
}
```

Set `PRIVATE_HOME_TOKEN` to the matching worker token and `ALICE_PASSWORD` to a different random value of 32–256 non-space printable ASCII characters. Set `MANOLO_ADMISSION_KID=local` and `MANOLO_ADMISSION_PRIVATE_KEY` to the matching Ed25519 private JWK; only the relay receives it. Provision these values through a private launcher or secret store, not in the JSON file, shell history, or logs. Give the relay its own `MANOLO_DATA_DIR`, separate from both directories above. Start it with `HOST=127.0.0.1 PORT=8080 MANOLO_INTERNAL_HOST=127.0.0.1 node src/relay.mjs`. Leave demo mode, work-session and runtime options off and keep the worker listener private.

### Optional: link one Telegram DM

Decide the binding before the first worker start. Verify the bot and the user's numeric ID from the trusted Telegram account and Bot API; configuring a mapping does not prove that the browser login and DM belong to the same person. Link only an account whose access to the shared stock context the operator has explicitly approved.

- Relay: inject `MANOLO_TELEGRAM_TOKEN` for a dedicated direct Bot API bot with no other poller or webhook. Add `{"transport":"telegram","userId":"123456","chatId":"123456","agent":"private-home"}` to `routes`, using the actual private user/chat ID in both fields. Keep `inbox` empty; do not add rooms or other transport routes to this worker.
- Worker: set `MANOLO_TELEGRAM_BOT_ID` to that bot's numeric ID (the portion before the colon in its token), `MANOLO_INFINITARY_TELEGRAM_USER=123456`, and `MANOLO_OWNERS=alice,telegram:123456`, using the same actual IDs. Without a DM, omit both Telegram variables and keep `MANOLO_OWNERS=alice`.

Verify with harmless text from the linked DM and confirm an unconfigured sender is not routed. A DM reply does not expose a browser receipt, or vice versa, even though the same first mate sees both surfaces.

## Send and verify a turn

Authenticate to the **relay** as `alice` (the `/login` session or HTTP Basic on a trusted local connection). Send `POST /api/turns` with `Content-Type: application/json`, `X-Manolo-Request: 1`, and a body such as `{"id":"hello-1","text":"Reply with hello."}`. Poll `GET /api/turns/hello-1` for the result, and use `GET /api/turns` for the latest 30 or fewer turns in your own history. Verify a completed reply and verify that an unauthenticated request cannot read it. Use ordinary text of 1–4,000 UTF-16 code units containing some non-whitespace; avoid control characters, invalid Unicode, slash commands, and any `[manolo:` marker. Do not send images or extra fields.

Keep the original client ID and exact text, including whitespace. The worker records the attempt before asking stock to send; a repeat with the same ID and input does not send twice, and changed input under that ID conflicts. An ACK is not a reply. Polling reconciles only pending attempts by matching the full marked question in the newest 30 stock rounds. No exact completed round means no successful receipt. After five minutes an unresolved attempt fails; failure or timeout does not prove stock never received it or undo any effects. The worker does not blindly resend after errors or a restart. Check the original ID and, if needed, inspect the native conversation before deciding whether to send anything new.

## Change the pin deliberately

This is a clean start, not a migration or rollback procedure for an old Manolo or Infinitary profile. Keep the stock app and AXI pinned together. An update replaces the installed program (including other accounts using that installation); an upstream command-mode run can stop with exit 75 on replacement and relies on its starter to restart it. Linux install costs depend on the package: deb/rpm normally need install authorization, an AppImage needs its own file to be writable, and recipe-based packages update through the package manager. Review the [upstream update rules](https://github.com/infinitary-labs/infinitary-apps/blob/5f54890380fffedef297b62dfbb40e4afe1584d1/docs/alpha.md) before approving any update.

The pinned Windows desktop installer is experimental and unsigned; updates are per-user and rely on the release site and published checksum, not a publisher signature. Keep OS security policy intact and use Linux if it blocks the Windows build.

A newer stock build can migrate its saved data, and an older build rejects unknown formats or database migrations. Stable vs. alpha is not a compatibility guarantee and toggling the channel is not a rollback. Before changing the pin, test the candidate app/AXI pair and Manolo's admission, reconciliation, and restart on a separate fresh home; review [saved-data compatibility](https://github.com/infinitary-labs/infinitary-apps/blob/5f54890380fffedef297b62dfbb40e4afe1584d1/docs/saved-data-compatibility.md) before opening retained stock data with it. An unreviewed AXI version is not a supported upgrade.
