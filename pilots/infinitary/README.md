# Infinitary pilots (#207)

[Phase 1 runtime evidence](#release-and-checks), [synthetic enrollment and routing](routing.md), and [synthetic family scheduling](scheduling.md) for [Manolo #207](https://github.com/lanquarden/manolo/issues/207). **Pilot evidence only; [the next gate is an isolated everyday-use trial to inform a migration decision](#adoption-gate).** A stock Infinitary home owns its first mate and record. These trials ship nothing in Manolo and do not authorize deployment, cutover, a fork or access to personal accounts or volumes. Use only disposable homes, synthetic inputs, scratch projects and private pilot networking. Only the approved [deployed proxy trial](#deployed-proxy) may use the dedicated pilot key. The Kubernetes device trials used temporary operator-only loopback transport, not a deployed route. Do not expose a home publicly.

## Release and checks

The current migration gate covers the computer app only. Linux is the test target; Windows compatibility is assumed, not verified. There is no Apple desktop target. Phone testing is deferred until requested. Use the [isolated Linux desktop kit](offline/desktop.md) for pairing and reconnect, not helper work.

Use [Infinitary v0.8.20-alpha.208](https://github.com/infinitary-labs/infinitary-apps/releases/tag/v0.8.20-alpha.208), commit `5f54890380fffedef297b62dfbb40e4afe1584d1`, not the moving downloads page or the nearby source revision linked in the issue. `git rev-parse HEAD` in the upstream checkout matched the GitHub tag ref. `gh release view v0.8.20-alpha.208 -R infinitary-labs/infinitary-apps --json assets` advertised the Linux amd64 `.deb` digest below; `sha256sum` on the downloaded bytes matched it. Reproduce in a disposable download directory using public release assets:

```bash
repo=infinitary-labs/infinitary-apps
tag=v0.8.20-alpha.208
asset=infinitary-0.8.20-alpha.208-linux-amd64.deb
gh api "repos/$repo/git/ref/tags/$tag" --jq .object.sha
gh release download "$tag" -R "$repo" -p "$asset"
printf '%s  %s\n' 7a3f3082dbc96fdfaad25173a700bef338536b0908671ea649de966592e62f74 "$asset" | sha256sum -c -
```

| #207 check | Observed | Still required |
| --- | --- | --- |
| 1. Unattended Kubernetes home | **Pass for graceful replacement:** the synthetic fixture showed idle boot, unchanged pending decision and automatic redelivery of interrupted work without a steer. The [live mounted-curl trial](#live-mounted-curl-trial) retained the exact unanswered decision and answered a fresh quick ask after replacement. | Forced replacement with active work or a pending decision; recovery of in-flight live inference and externally effective work. |
| 2. Existing inference proxy | **Pass for the scoped live mounted-curl trial:** a fresh stock home read the seeded witness through real delegation, reached a native waiting decision without operator action, preserved it through graceful replacement and answered a fresh quick ask. Two earlier live stock trials did not reach a waiting decision. | A supported way to supply the app's subprocess dependency; no independent upstream attribution for the stock requests or evidence of safe replay of live work. |
| 3. Native computer app | **Pass for stock Linux on a temporary private path:** in the [Kubernetes peer trial](devices.md#kubernetes-private-peer-trial), the same device reconnected after graceful home replacement on the same operator forward, retained its card and got a distinct native reply. Home-side removal closed the session. The earlier [control-only trial](devices.md#kubernetes-controller-trial) required manual forward restoration. | An approved durable private route and reconnect behavior on it. The later [synthetic routing pilot](routing.md) tested admission across homes and a room, not that durable route. |
| 4. Paired workstation executes | **Pass for synthetic work on the Kubernetes peer:** verified placement and worker read, mid-task stdio relay loss/rejoin on the same worker, and the same unanswered decision after graceful home replacement. Revocation dropped the Waiting task. A separate [local helper kill](devices.md#check-4-place-work-disconnect-rejoin) caused redelivery and a repeated read. | Deployed-proxy work on a peer, forced home recovery and safe replay for externally effective work. |
| 5. Manolo conversation and card bridge | **Partial:** stock conversation continuity and exact-version read-back passed. A [real CLI reply loss](#stock-command-reply-loss) left one exact owner-bound choice that reconciled after restart without retry. The separate [joined Inbox trial](#local-inbox-effect-pilot) deduplicated one question; the [conflict trial](#stock-conflict-trial) showed a noncurrent offer UUID did not prevent resolution of the current offer. | Socket/TLS failure behavior and a production bridge with authenticated source, authorized delivery and exact-offer consent. Ordinary cards are for benign choices only, not approvals or effects. |

## Start and restart

The [pinned `run` guide](https://github.com/infinitary-labs/infinitary-apps/blob/5f54890380fffedef297b62dfbb40e4afe1584d1/docs/run.md) describes the same Electron app running without a window. Linux needs Git and Xvfb; it does not need a logged-in desktop for core startup. Use one process and an unprivileged user with a writable persistent home. Install the verified `.deb` in a disposable Debian-family environment (e.g. `apt install ./infinitary-0.8.20-alpha.208-linux-amd64.deb` in a disposable Ubuntu guest), never on a personal host. Keep dependencies in the image; keep the disposable state outside the image. `run --settings` supplies program paths, not model credentials.

1. In the isolated runtime, as the pilot user, write `printf '%s\n' '{"path":["/usr/bin","/bin"]}' > "$HOME/boot-settings.json"`. With no desktop `DISPLAY`, start `infinitary run --settings "$HOME/boot-settings.json"`. Read the current process's startup log and run `infinitary status --json` from the same user and PID namespace; require `running:true` and Linux `environment.display:"own"`. This shows startup, not serving readiness. Do not use a persisted marker or a different pod's status as a readiness probe.
2. Send SIGTERM to the supervised process; require exit 0. Start a fresh container/pod against the same pilot state and require a new startup log and live in-container status. In a separate trial, force termination and check what the new run actually recovers. Never infer that work resumed from process status.
3. Once a synthetic provider and scratch project are available, repeat while a bounded task is underway and again while an identifiable decision is pending. Preserve the task/card IDs, card version, pre/post status and a harmless scratch effect count. Record whether the same work continues, waits for input, repeats an effect or needs a person. Keep normal shutdown and forced termination results separate.

**Local idle replacement.** A rootless Debian container used the unmodified `.deb` payload and launcher. Bare startup failed the Chromium sandbox check (exit 133); with `--no-sandbox` **before** the verb, the networkless container reached windowless startup. `bash verify.sh localhost/pilot207-axi` observed three idle boots with `status --json` reporting `running:true`, `display:own`: initial boot, replacement after SIGTERM (exit 0), and replacement after SIGKILL (exit 137). All three used the same mounted state and database inode. After SIGKILL, a separate one-shot container's PID 1 falsely satisfied the old marker; a current-run startup log and in-container status, not that probe, verified replacement. The sandbox override was offline only. This was an idle process and state-reuse check, not a volume integrity test.

**Isolated Kubernetes idle replacement (2026-12-16 UTC).** The operator runbook's `start`, `validate`, `restart` and `teardown` checks passed. The pinned package checksum matched and the first pod reported windowless startup with its own Xvfb at `17:42:55.666`. The replacement reported ready at `17:44:04.527`; its retained stop record showed exit 0 for the first run. The pod UID changed, the PVC UID did not, and a synthetic sentinel persisted. A TCP probe to the Kubernetes API timed out in each tested run; that is one isolation check, not comprehensive network validation. Teardown verified the disposable namespace, PV and backing volume were gone. This first trial tested idle state only.

**Operator setup.** With no home, AXI returned `NO_CHANNEL`. On a fresh running home, it returned `REFUSED` because **Infinitary command** is off by default. In the [offline stock-release run](offline/README.md), an operator enabled it once in the disposable GUI; `bridge probe` then reported the pinned release and protocol and worked again after switching the same profile to `run` without a desktop. No account sign-in was used.

### Kubernetes pending and in-flight trials

Use the reviewed manual procedure in `pilots/infinitary-207/README.md` in the operator's home-ops checkout, plus the [checked-in offline provider and scratch project](offline/README.md). These are disposable experiments, not a deployment or a permanent recovery script.

**Prepare and stage the temporary tools.** The Kubernetes base image has Xvfb and session D-Bus but lacks `xdotool` and `curl`. Build the amd64 Debian donor using the [offline build recipe](offline/README.md#build-and-isolate), then use the reviewed local image as `DONOR` (no pull, network, or host mounts). From the Manolo checkout, prepare a private snapshot:

```bash
umask 077
scratch=$(mktemp -d)
podman run --rm --pull=never --network none --http-proxy=false --read-only \
  --cap-drop=ALL --security-opt no-new-privileges --user 1000:1000 \
  --workdir / "$DONOR" bash -ec '
    set -o pipefail
    { for app in xdotool curl; do
        printf "usr/bin/%s\n" "$app"
        ldd "/usr/bin/$app" | while read -r name arrow path rest; do
          [[ "$arrow" == "=>" ]] || continue
          [[ "$path" == /lib/x86_64-linux-gnu/* ]] || exit 1
          case "$name" in libc.so.*|libm.so.*|libresolv.so.*|libpthread.so.*|libdl.so.*|librt.so.*) continue;; esac
          printf "%s\n" "${path#/}"
        done
      done; } | sort -u | tar -chf - -T -
  ' > "$scratch/tools.tar"
tar -tvf "$scratch/tools.tar"
sha256sum "$scratch/tools.tar"
```

Review donor provenance and the archive before approving a digest: only the two stock binaries and their resolved library files, no loader/glibc replacement, links escaping the tree, special files, host data, or other payloads. The archive used in the trial hashed to `e0118dc8d6769839576837044d525074d6635fa12407ed4b378fe1d5bfd3c8f2`; that is an observed hash, not a prescribed hash for a rebuild. If the tools or digest are not separately approved, stop.

On the explicitly authorized context, start the fresh pilot. Verify namespace ownership/restrictions and the exact Ready `home` container via read-only checks before staging or exec; repeat on each replacement. Let `px` stand for `kubectl --context "$CTX" -n "$NS" exec -i "$POD" -c home --` with those verified values. Check the **same private snapshot** immediately before streaming it; run under the disposable non-root user and fail if the scratch directory already exists:

```bash
printf '%s  %s\n' "$REVIEWED_SHA256" "$scratch/tools.tar" | sha256sum --check --strict &&
  px sh -ec 'umask 077; mkdir /pilot-home/experiment; tar --no-same-owner -xf - -C /pilot-home/experiment' < "$scratch/tools.tar"
```

Under that scratch directory, create executable `bin/curl` (a `/bin/sh` wrapper exporting `LD_LIBRARY_PATH=/pilot-home/experiment/lib/x86_64-linux-gnu` and `exec`ing `/pilot-home/experiment/usr/bin/curl "$@"`); verify it with `--version`. Keep library overrides scoped to these tools. Stage the checked-in offline `models.json` at `$HOME/data/auth/models.json` without overwriting existing state, and seed `/pilot-home/experiment/project` from `PILOT207.txt` as in the offline recipe (no remote). Stage `provider.mjs` as `/pilot-home/experiment/provider.mjs` with just one reviewed change: prefix the generated fallback `infinitary-card-axi ${verb}` command with `PATH=/pilot-home/experiment/bin:$PATH`. Verify the original fallback occurs once and review the diff before upload; it still calls the stock card command. For operator AXI, set `PATH=/pilot-home/experiment/bin:$PATH` and `INFINITARY_DATA=$HOME/data`, then invoke `/install/payload/opt/infinitary/resources/axi-bin/infinitary-axi`. No install into `/usr`, global `PATH` edit, or local-door file access.

1. If the home has already started without the model file, use the reviewed `restart` procedure before attaching the fixture. After **each** restart, rebind to the new Ready pod and verify a new pod UID, the same PVC UID and sentinel, and a clean exit for the exact prior run. Start the staged provider with `node` on loopback and confirm its fresh listening log before polling AXI; do not broaden network access or kill PID 1 by hand.
2. Open the private desktop beside the windowless home once. Use `Xvfb :77 -screen 0 1280x900x24 -nolisten tcp -fbdir <private-tmp-dir>`; wait for its Unix socket. With `DISPLAY=:77`, run `dbus-run-session -- /install/payload/opt/infinitary/infinitary --no-sandbox --user-data-dir="$HOME/data"` (no `run` verb). Inspect the Xvfb framebuffer locally (`magick xwd:- png:-` on the streamed `Xvfb_screen0`); click each verified control using `/pilot-home/experiment/usr/bin/xdotool mousemove X Y click 1` with that `DISPLAY` and `LD_LIBRARY_PATH=/pilot-home/experiment/lib/x86_64-linux-gnu`. No X forwarding or exposed port. Close only the desktop window when done. In the first attempt, the trial stopped at “A provider needs sign in,” without enabling AXI or submitting work. On the fresh retry, the same notice appeared alongside an available composer and normal Settings. Enable **Infinitary command** via that UI only; require stock `infinitary-axi api inf:app:first-run --json` to show `gateOpen:false`, and confirm a fresh native “Four.” note and its loopback fixture request. No sign-in was needed on the retry; the notice's origin is unknown. If the composer or Settings is blocked, stop rather than bypassing the gate.
3. Adopt the scratch repo and submit the offline project ask once. Save `infinitary-axi task list --project P207 --json`, `card list --json` and `card show <id> --json` when the task is waiting with one decision. Gracefully replace the pod, reattach the fixture, and compare the same task/card reads and fixture log. Leave the decision unanswered.
4. Run the fixture with `PILOT207_DECISION_PAUSE_MS=120000` and submit a **separate** scratch task once. When the fixture logs `before-decision` after receiving the real repo read result, confirm the task is running with no new decision and immediately use the reviewed `restart`. The hold is 120 seconds from the fixture receiving that result, not from operator observation. Verify the old log has no `decision` stage (the trial also logged `cancelled-before-decision`). Restore the fixture with the pause set to `0`. Poll task/card state and fixture logs for at least 150 seconds after starting observation; do not continue, steer, resubmit or answer a card. Finish with the reviewed teardown and reclamation checks.

**Observed on the fresh retry (2026-12-16 UTC).** `P207-2` stayed waiting; its decision was byte-identical across the pending and subsequent in-flight replacements, including ID, version, witness body and actions. Task/card lists matched immediately across the pending replacement. The fixture was back by `18:12:10` and recorded no requests in that post-reattachment check. No decision was answered.

For `P207-3`, the hold was observed at `18:12:26`, rollout began at `18:12:28`, and the old request was cancelled before emitting a decision. The replacement started at `18:12:54.108`; the fixture was back by `18:13:30`. Read-only samples showed `interrupted` with no card through `18:14:53`; by `18:15:00`, the task was waiting with one decision. The new fixture logged one repeated read and one decision. No continue, steer or resubmission occurred. This was automatic redelivery, not resumption of the cancelled request. Across 23 samples in the 155-second observation (completed at `18:16:05`), no duplicate decision was observed and no export ran. Teardown verified that the disposable namespace, PV and backing volume were gone.

The app became ready before the fixture was reattached after each replacement. These timestamps bound operator-visible events, not exact fixture downtime; attempts before the fixture was listening could not appear in its logs. One finite run with scripted inference does not rule out later replay or establish exactly-once behavior, safe external writes, or recovery with real providers.

**Local restart with work.** After TERM and same-profile app restart, the waiting task and its decision card were unchanged, with no new model requests. In a separate trial, TERM cancelled an in-flight request after the repo read. Task `P207-3` showed `interrupted` immediately after restart; `task continue` left it idle at that point.

The crewmate trace for `P207-3` on 2026-12-16 UTC shows:

| UTC | Observed |
| --- | --- |
| `17:33:50.891` | First read of `PILOT207.txt` before shutdown. |
| `17:34:37.148` → `17:34:37.188` | Manual steer; repeated read at `17:34:37.158`, then `emit_card`. One decision was visible in the immediate snapshot. |
| `17:35:56.667` → `17:35:56.703` | “Delivered again after a restart,” with a warning to check prior work; another read at `17:35:56.674`, then `emit_card`. Later recheck confirmed two decision cards. |

The scripted provider ignored the warning. This shows a duplicate card in this fixture, not that every provider duplicates or that an external write repeated. Because the steer preceded delayed replay, the trial does not establish that manual intervention was required or what replay alone would have done. Neither local work trial replaced a pod or used a forced kill.

## Proxy runbook

The [offline run](offline/README.md) and [paired-workstation check](devices.md#check-4-place-work-disconnect-rejoin) used the synthetic fixture directly. A separate Linux desktop trial used the **same pinned stock CLIProxyAPI binary** (`v8.1.17`), not the deployed proxy or its configuration. Discovery and streaming tool checks worked, but `/v1/models` omitted context/output limits and `/v1/model/info` returned 404. Manually entering the fixture's known limits (65,536 context, 4,096 output) unblocked Save. The desktop got a native **Four.** note; delegated scratch work reached Waiting with one decision containing the witness from the actual file read. After clean desktop shutdown, proxy restart and desktop relaunch on the same profile, the connection stayed Ready, First mate and Hard model choices persisted without re-entering the placeholder key, task/card lists matched, and a fresh question produced a new note through the restarted proxy.

**Separate offline policy rehearsal.** With the same pinned CLIProxyAPI image, the real `key-model-access` v0.2.2 plugin and the exact home-ops renderer (`4f05d55`) using synthetic keys, the pilot catalog returned only `opencode-go/deepseek-v4.1-flash`. Its Chat Completions request reached the loopback fixture; a request for `glm-5.3-flash` returned `403 model_access_denied` and never reached the backend. The unauthenticated catalog returned 401; Basic still listed both fixture models and served the second. The rehearsal kept the rendered policies intact and changed only the listener binding and loopback upstream setup. The third Basic model was not served in this fixture. This did not test real inference, other production plugins or their composition, or cluster access.

### Reproduce with the offline fixture

Use the checked-in [Containerfile and rootless build instructions](offline/README.md#build-and-isolate), including the `--network none` desktop container `$C`, fixture provider and synthetic Git project. **Skip copying `models.json` into the profile** so the fresh desktop uses only the Custom API connection. Before starting the apps, require loopback only, no external routes, host mounts or published ports; run the proxy in the desktop's network namespace. Pull the public image before running the isolated test. Save this synthetic config to a disposable file (`$PROXY_CONFIG`):

```yaml
server:
  host: "127.0.0.1"
  port: 8317
management:
  allow-remote: false
  disable-control-panel: true
  disable-auto-update-panel: true
access:
  api-keys: ["fixture-client-placeholder"]
api-keys:
  openai-compatibility:
    - name: "offline-fixture"
      base-url: "http://127.0.0.1:18707/v1"
      keys:
        - api-key: "fixture-upstream-placeholder"
      models:
        - name: "pilot207-deterministic"
          max-context-length: 65536
oauth:
  auth-dir: "/tmp/pilot-auth"
```

```sh
proxy=docker.io/eceasy/cli-proxy-api:v8.1.17@sha256:e82783f73cfa5032d0b8f6c028117574b2d1c2ddca22b3f00aff41708d3e03ac
P="$C-proxy"
podman pull --platform linux/amd64 "$proxy"
podman create --name "$P" --network "container:$C" --http-proxy=false \
  --cap-drop=ALL --security-opt no-new-privileges --user 1000:1000 \
  "$proxy" /CLIProxyAPI/CLIProxyAPI -config /tmp/config.yaml
podman cp "$PROXY_CONFIG" "$P":/tmp/config.yaml
podman start "$P"
```

Open the [private desktop](offline/README.md#enable-the-local-command-in-the-gui), but keep it running in window mode. In **Settings → Intelligence → Custom API** use `http://127.0.0.1:8317/v1`, Chat Completions and the inert client placeholder; approve HTTP for loopback only. Fetch the fixture model, enter its known limits, Save and require Ready. Select it for First mate and place it in Hard. Ask the fixture quick question in the main composer; use the [AXI project adoption and ask](offline/README.md#ask-restart-and-answer) to delegate, then verify the decision witness without answering. Save sorted task/card lists; stop the desktop cleanly, stop/start the proxy, and relaunch the same desktop profile. Compare lists and selections before asking again; verify a fresh note and matching proxy POSTs. Remove only the owned proxy and desktop containers, proxy first. Never substitute live credentials or routes for these placeholders.

### Deployed proxy

**Activated for #207 only.** [Home-ops #954](https://github.com/lanquarden/home-ops/pull/954) (`f461bacd`) and [#956](https://github.com/lanquarden/home-ops/pull/956) (`37bbd47`) are active. The operator observed `SecretSynced` Ready before Recreate, then verified the exact Flux revision and a Ready rollout. The existing Basic client checked `/v1/models` from its own worker and saw the same three models, with no credential export.

[Home-ops #955](https://github.com/lanquarden/home-ops/pull/955) is the reviewed manual procedure: `--deepseek` is opt-in and offline remains the default. Its positive and negative TCP checks validate egress, not proxy ingress or authentication. The first staging attempt stopped before inference because `xdotool version` needed `DISPLAY`; the pilot was cleaned up and recreated, and the replacement was healthy.

**Direct smoke, separate from stock Infinitary.** The first validator got HTTP 403 but checked `error.code` instead of `error.type` and stopped before any permitted generation. The corrected validator saw only `opencode-go/deepseek-v4.1-flash` in `/v1/models` and verified `403 model_access_denied` for `glm-5.4`. One authorized non-streaming completion returned HTTP 200, `42` and `stop`. The raw equality assertion failed: the response model was `deepseek-v4.1-flash`, not the prefixed request ID. A separate assertion on that existing evidence passed for the exact pair `opencode-go/deepseek-v4.1-flash` → `deepseek-v4.1-flash`, with no new request. The [OpenCode plugin documents the public prefix](https://github.com/massiveits/opencode-go-cliproxyapi/blob/v0.2.3/README.md); its [pinned adapter passes the native Chat Completions body through unchanged](https://github.com/massiveits/opencode-go-cliproxyapi/blob/2cfb5f7fc796b5c0c34ea2effb3aedc79c77a2dd/internal/adapter/chatcompletions/convert.go#L81-L88).

**Original stock Linux trial: quick reply passed; no waiting decision.** Stock Custom API Save showed both connection and model Ready over Chat Completions, using an in-memory Kubernetes Secret volume and **Token command**. The first mate reported the public model ID; the same model was placed in Hard for crew. One quick ask returned `4`. Task detail attributed delegation to that model, and the actual crew read matched the seeded synthetic witness exactly. These are app selection and task attribution, not independent per-request upstream model evidence. The [plugin sets the upstream session header from a canonical ID, inbound header, or derived ID](https://github.com/massiveits/opencode-go-cliproxyapi/blob/v0.2.3/internal/plugin/executor.go#L151-L188), in that order. Stock used no session-header override; the upstream header and its source were not observed on the wire.

`emit_card` returned, but no native decision appeared during the bounded wait and the task stayed running. Despite **Ask first** and the scratch-only prompt, tool metadata showed additional successful reads and a failed shell call. The operator inspected only scoped metadata with basenames, not the contents of the extra reads. That metadata did not indicate a credential read or successful write; basenames do not establish absolute paths, and the evidence cannot rule either out. The failed shell call is not evidence of a write. The operator interrupted the task and confirmed idle with no open decision. No export or card answer was performed by the operator. There was no retry, continuation, replay, restart, or follow-up ask. The operator verified removal of the disposable namespace, PV and Longhorn backing storage.

**First fresh stock trial (2026-12-17 UTC): no waiting decision.** A new quick ask returned `11`, and delegated task `P207-2` read the seeded witness. In the 240-second wait, the task stayed running and no native decision appeared. Read-back identified one gate-stopped `emit_card` and a separate `emit_card` result with `NO_CHANNEL` and `curl: not found` despite `error:false`. The operator's AXI call could use curl via a private `PATH`, but the app subprocess could not. This does not establish the cause of the original trial's failure. The operator interrupted `P207-2` and confirmed idle; no restart, card answer or replay followed.

#### Live mounted-curl trial

**Trial-only dependency staging.** In another clean home with the reviewed `--deepseek` procedure, separately stage the [reviewed tools archive](#kubernetes-pending-and-in-flight-trials); the standard procedure does not provide this mount. On every pod boot, the install init container copies `tools.tar` from the seed volume into its private directory on the `/install` `emptyDir`, verifies that copy against the pinned SHA-256, then extracts only the reviewed curl binary and donor libraries. Fail initialization if verification or staging fails. The stock app gets `/install` read-only and a read-only single-file mount of the wrapper at `/usr/bin/curl`. The wrapper sets the donor library path only for the curl execution and `exec`s the staged binary. No shared image or global library path changes. Verify `/usr/bin/curl --version` in the app container on each boot; this is a dependency check, not evidence that the card path works.

**Observed (2026-12-17 UTC).** The fresh stock home selected the sole scoped model for First mate and Hard. A quick ask returned `13`. One new task read the actual scratch file and matched its seeded witness to the decision body. After 88 seconds, the only task was Waiting/Idle with exactly one linked native decision. No operator promotion, action or approval was needed; the decision stayed unanswered. The reviewed graceful restart verified a new pod UID, the same PVC UID, the retained sentinel and exit 0 for the exact prior run. Before and after restart, `cmp` matched the sanitized First mate selection, task detail and card projection. A distinct native note answered the fresh quick ask with `16` after a read-only reconciliation of the reply; there was no resend. The task was still Waiting/Idle and the card ID, task linkage, offer/lifecycle, actions and body hash still matched. Stock attribution is not independently correlated upstream model evidence. The two fresh trials' disposable namespaces, PVs and Longhorn backing storage were verified removed by the operator.

**Stop gate for another live trial.** With fresh operator approval, use a fresh disposable home, synthetic data and only the dedicated scoped inference client. Stay offline if privacy between homes and principals or the client's scope cannot be verified. Stop on failed archive or app dependency checks, unauthorized effects, cross-principal access, or failure to reach the matching witness and exactly one linked native waiting decision within the bounded observation window. **Ask first** and prompt limits are not isolation or consent; ordinary trusted worker commands alone are not a stop condition. Leave the card unanswered. Do not resume or replay interrupted work; reconcile uncertain submissions rather than retrying. Only after the waiting gate passes, replace the same disposable home gracefully and require exact task/card read-back and a distinct new quick reply. Stop on a mismatch. Record stock model selection separately from independently attributed upstream evidence.

## Bridge

The [bridge runbook](bridge.md) exercises the stock captain command alongside one disposable home, under the same account and on loopback. It does not create a Manolo route or narrow the captain's authority. Under wire contract `16.0.0`, `inf:converse` returns only `{ok:true}`. The adapter journals attempts and searches a bounded set of native rounds for tagged text and origin; it never resends an uncertain attempt. Neither transport replay nor event deduplication establishes turn delivery, and a missing match is not proof of non-delivery.

The adapter checks the displayed offer and lifecycle before pressing, then sends both with the action. Only certain upstream decision kinds enforce that binding atomically. `inf:cards:past` shows the ending but not the offer/lifecycle or interaction ID. For task-linked decisions, `inf:tasks:detail` lets the adapter join the `card_resolved` event to the `card-choice` timeline entry by observation ID. The event's `data.action` records the action; the timeline ref records the offer/lifecycle version and interaction ID. The joined record identifies the admitted choice. Matching its interaction ID to a journaled submission ties that choice to an attempt, not to an external effect.

The offline stock run found one marked native round after discarding the send result; status failed while the home was down and found the same round after restart. A repeat with the same ID was fenced. The same-home Linux desktop continued the exchange once the synthetic fixture was adjusted to emit a reply card; the first attempt produced a generic round and a “may have missed” notice.

**Paired Linux desktop continuation.** In a separate trial, the adapter sent one tagged question with local `--drop-ack`. The paired remote desktop reconnected automatically after a clean home restart at the same address, without re-pairing or a resend. Its native main composer submitted a marked follow-up; the synthetic provider logged `native-with-history`, which required the matching original question in an earlier user message of the actual provider request. Bridge read-back found a distinct reply round. Clicking **Got it** on the follow-up note closed that note, not the original, and was not a decision answer or an effect receipt. Read-back proves receipt, not wire acknowledgment; no transport fault was injected. The separate [changed-address trial](devices.md#check-3-pair-restart-revoke) did not test conversation history.

### Task-linked choice read-back

These were separate trials on stock Linux with synthetic scratch tasks:

- **Native controller:** the home CLI submitted the task; the paired desktop, with no helper, clicked **Use JSON** once. Home AXI linked one resolution to the exact pre-click offer/lifecycle and action. The task was Done and the desktop reopened the past choice after a clean same-address home restart; task detail and past ending were unchanged. A later adapter preflight refused the closed offer without pressing. The native interaction ID was learned after the click; the API did not independently identify the clicking device.
- **Direct stock CLI:** `inf:cards:act` submitted a different choice with a caller-chosen interaction ID and the offer/lifecycle. The command exited successfully with stdout discarded. The exact task, card, action, version and caller ID matched on read-back before and after restart. An independent ordinary `card act --version` run via the older adapter also left exact-version evidence in stock AXI, but its CLI-generated interaction ID was learned only afterward.
- **Adapter read-back:** in a separate run, `bridge answer … --drop-ack` used ordinary `card act --version`. `card-choice` and task-aware `card-status` matched the pre-press tuple before and after restart with `ackRecorded:false`, without a second press. Omitting the task ID from `card-status` returned `unverified`; asking about the wrong action returned `mismatch`. This ordinary path matched the recorded choice, not a caller-known submission ID. An earlier adapter run rejected a bogus version before pressing and fenced a repeat after one press; that run checked the ending by card ID alone.
- **Bound adapter attempt (`5d28b2e`):** `card-offer` captured the task/card/version/action for a questionless scratch decision. `answer-offer … json --drop-ack` returned `uncertain`. Without a task override, `card-status` reported `choice:"matched"`, `attempt.interaction:"matched"`, and `ackRecorded:false`, unchanged after a graceful restart on the same profile and journal. Stock task detail independently matched the timeline interaction ID to the saved submission ID. An exact repeat returned `already-attempted`; stock read-back still showed one choice and one resolution.

The read-back runs above used no overlapping presses or injected wire loss, and ran no export or external effect. The bound run demonstrates admitted-choice and attempt correlation, plus a same-journal replay fence—not server-side idempotence, atomic stale-version rejection or exactly-once behavior.

### Stock conflict trial

In one offline trial on the pinned stock Linux release, two `inf:cards:act` client processes overlapped, each pressing the same synthetic task card and exact offer/lifecycle once with a different action and interaction ID. Both exited 0; JSON's stdout was discarded locally and CSV returned a reply. Joined `past → detail → past` read-back showed one captain choice and one resolution, bound to the JSON version and submission ID only. CSV's action mismatched the recorded choice and its attempt remained held unverified, not cleared for retry. `cmp` matched the immediate and later post-restart public projections after a graceful restart on the same profile. This observed one admission in this race, not exactly-once behavior or controlled wire loss.

A separate stock `card act --version` control supplied a random noncurrent offer UUID with the current lifecycle, not a historically displayed revision. The command exited 0 and read-back showed **Use JSON** resolved the actual current offer. A success reply is not an admission receipt, and ordinary cards cannot be used to approve consequential actions. No export or other external effect ran.

### Local Inbox effect pilot

Run `node --test test/infinitary-effect.test.mjs` from this checkout. The scripted source delivers one export-format request to the real Manolo relay `POST /v1/inbox/question` and worker. Wrong source home/task, destination agent/owner/parent and changed payload are refused. A loopback shim closes the first caller's socket after Manolo commits. The owner's `GET /api/inbox` shows one open question before and after the fixture processes are killed and reopened on the same state. Three concurrent deliveries with different card/tool IDs return that same question ID; the other owner's Inbox stays empty.

**Joined stock run (2026-12-16 UTC).** After a clean stock windowless restart, the synthetic provider repeated the read and marked proposal on the original task without a second ask or steer. The public proposal kept the same card ID, offer/lifecycle and body, with a later `createdAt` (126,123 ms newer), not a second card ID. The driver validated that update and raced its delivery against the original retry held after a real post-commit Manolo ACK loss and same-state reopen. Both receipts returned the original open question; the owner saw exactly one, unchanged, and the tester saw none. The trial's independent `bash verify.sh` evidence check passed. The Inbox question was the only effect; no export or deployment ran. The local driver does not prove remote source authentication or general exactly-once effects.

**Reproduction outline.** In separate networkless containers, use the pinned stock home with a synthetic provider that reads a scratch witness, emits a marked informational proposal and holds, and import `startExportQuestionFixture(root)` from [`effect.mjs`](effect.mjs) for Manolo. Pass only validated observations over a private stdio pipe. Admit a parent and call `issue({home, task}, parent)` once using independently observed source IDs, not IDs from the binding or model text. Drop the acknowledgment after commit, hold the retry, then `close` and reopen on the same root and confirm the exact owner question with `readInbox`. Restart stock on the same profile and require fresh provider stages and a newer public timestamp on the same task and marked card without resubmitting. Deliver from that update and release the held retry together; compare both receipts and independently read both Inboxes. Keep synthetic Manolo credentials inside its own fixture.

#### Stock owner-answer trial

At Manolo `2633f3c`, a controlled offline harness ran the real loopback relay and worker and injected a transport that checked the call and invoked actual stock AXI on one disposable home. The other owner received HTTP 404, with no AXI dispatch or intent. Before the sole `inf:cards:act` call, the write-once intent matched the issued operation, question, literal authenticated `json` answer, task, card, offer/lifecycle and the submission ID sent to AXI. The legitimate owner received HTTP 200 with a bound continuation; that receipt was not evidence of stock admission.

Stock returned `{}`; the bridge discarded the ACK locally and reported `uncertain`. Independent `past → detail → past` read-back joined one captain choice to one resolution and matched the exact version and submission ID, with `ackRecorded:false`. After graceful stock restart on the same profile and reopening Manolo on the same disposable state and journal, read-only reconciliation found the identical intent, continuation and choice, with zero new AXI changes. The test did not simulate wire loss or establish crash recovery, general authority or permission to export. The [mock-AXI regression tests](bridge.md#offline-owner-answer-proof) and the [stock concurrent and noncurrent-version checks](#stock-conflict-trial) were separate; they were not extra presses in this trial.

#### Stock command reply loss

A separate trial at `2633f3c` closed the read end of the actual stock CLI's stdout pipe before the one authorized synthetic `inf:cards:act`. The CLI terminated on SIGPIPE (13); the transport failed with exit 74 and delivered zero JSON reply bytes. The bridge reported `uncertain` without `dropAck` or a retry. The other owner received HTTP 404 with no intent or stock call; the legitimate HTTP 200 acknowledged the Manolo answer, not the stock action. Independent read-back matched the exact owner-bound intent and submission to one choice and one resolution. The evidence and bound continuation were unchanged after reopening Manolo and gracefully restarting the same stock profile, with zero new stock actions. This was real local command-output loss, not socket/TLS loss, crash recovery, or evidence that retries are safe.

## Adoption gate

[#97](https://github.com/lanquarden/manolo/issues/97) remains the comparison baseline, not a feature-parity checklist. A stock home could replace execution machinery; it does not by itself replace Manolo's identity links, audience checks, or distinction between a shared item and access to a private trace. Before adoption, identify what happens to three guarantees: (1) recovery reconciles an exact execution/submission and does not blindly repeat effects, (2) only an authorized answer to an exact offer counts, with evidence that can settle retries, and (3) verified outputs and exact commit/base reviews gate deterministic progression without a model call. The [Board migration gates](../../docs/board-migration.md) and [primitives catalog](../../primitives/README.md) describe their current owners. A captain command, a version check or a successful demo alone is not evidence that these guarantees transfer.

The [offline routing pilot](routing.md) tested native controller enrollment and removal, exact DM and room delivery, misroutes and revoked grants. The [stock scheduling pilot](scheduling.md) tested a synthetic family shortlist and one authenticated non-effectful preference. Neither grants production authority or establishes durable reconnect.

**Proceed only to a minimal isolated everyday-use pilot to inform the migration decision.** Use disposable homes and synthetic data for concurrent, mutually trusted scratch projects and benign cards on native Linux. Windows compatibility is assumed, not verified; phones are deferred. Assess everyday gaps against unchanged #97, a pinned upgrade on disposable state and a reversible migration path before recommending any adoption. Test reconnect only on an approved durable private route; temporary operator paths are not that route. Verify that shared visibility does not open private conversations, task traces, files or credentials across principals. Keep existing Manolo workers and the production runtime untouched: no deployment, production traffic or cutover.

Limit ordinary stock decisions to benign choices, with no external effects or approvals. Keep exact-offer consent, retry fencing and authorized submission reconciliation in the accountable boundary. [Manolo worktrees are not a security sandbox](../../docs/tasks/blueprints.md#repository-tasks-and-worktrees): mutually trusted projects and Blueprints may share a worker, with credentials scoped to it. Per-project command isolation is optional; privacy across homes and principals is not.

The home replacement evidence is graceful only. Synthetic work was redelivered after pod replacement and after a killed helper, repeating a read; local steer plus replay produced duplicate cards. One peer trial without recorded redelivery and one reconciled stock choice do not establish exactly-once behavior. Forced home recovery, recovery of in-flight live inference, safe externally effective work, and production bridge authority remain unproved.
