# Infinitary offline fixture (#207)

Exercise the stock Linux home, a real scratch-project decision, and the [captain-command adapter](../bridge.md) without a provider account. This is a deterministic loopback server, not an inference proxy, an app patch, or a Manolo runtime. Never use a personal profile or mount host home, runtime, configuration, or desktop sockets. Do not copy the disposable profile or its door files out of the sandbox.

## Build and isolate

From the Manolo root, obtain the [pinned amd64 `.deb`](../README.md#release-and-checks) and set `PACKAGE` to its path. This recipe requires rootless Podman on Linux amd64. The image verifies the package digest and extracts the unmodified payload without running the package's install scripts. The [Containerfile](Containerfile) supplies Node 22, Git, curl, jq, Xvfb, Openbox, D-Bus, xdotool and scrot. Only the image build needs package-network access; the app never gets it.

```sh
F=pilots/infinitary/offline
ctx=$(mktemp -d)
cp "$F"/Containerfile "$F"/provider.mjs "$F"/models.json "$F"/PILOT207.txt "$ctx/"
cp "$PACKAGE" "$ctx/infinitary-0.8.20-alpha.208-linux-amd64.deb"
podman build --platform linux/amd64 --http-proxy=false -t localhost/pilot207-fixture "$ctx"
C=pilot207-fixture-$$
podman run -d --name "$C" --network none --http-proxy=false --ipc private \
  --cap-drop=ALL --security-opt no-new-privileges localhost/pilot207-fixture sleep infinity
podman inspect "$C" --format 'network={{.HostConfig.NetworkMode}} mounts={{len .Mounts}} ports={{len .NetworkSettings.Ports}}'
podman exec "$C" sh -ec 'umask 077; mkdir -p profile/auth runtime project bridge-state;
  cp /fixture/models.json profile/auth/; cp /fixture/PILOT207.txt project/;
  git -C project init -q -b main; git -C project add PILOT207.txt;
  git -C project -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm Seed'
podman cp pilots/infinitary/bridge.mjs "$C":/state/bridge.mjs

provider() {
  podman exec -d -e PILOT207_DECISION_PAUSE_MS="${1:-0}" "$C" sh -c \
    'echo $$ > provider.pid; exec node /fixture/provider.mjs >>model.log 2>&1'
}
provider
podman exec "$C" grep -F 'listening on 127.0.0.1:18707' /state/model.log
axi() { podman exec "$C" infinitary-axi "$@"; }
bridge() {
  podman exec -e INFINITARY_AXI=/usr/bin/infinitary-axi -e MANOLO_BRIDGE_STATE=/state/bridge-state \
    "$C" node /state/bridge.mjs "$@"
}
```

Require `network=none mounts=0 ports=0`. `models.json` declares the app-scoped Pi provider documented in the [pinned first-launch guide](https://github.com/infinitary-labs/infinitary-apps/blob/5f54890380fffedef297b62dfbb40e4afe1584d1/docs/first-launch.md); its `mock-key` is an inert placeholder, not a sign-in. There is no custom account to add and nothing to configure in `run --settings`. Do not bypass the account gate if the composer is unavailable.

## Enable the local command in the GUI

```sh
podman exec -d "$C" Xvfb :77 -screen 0 1280x900x24 -nolisten tcp
podman exec -d -e DISPLAY=:77 "$C" openbox
gui() {
  podman exec -d -e DISPLAY=:77 "$C" sh -c \
    'exec dbus-run-session -- infinitary --no-sandbox --user-data-dir=/state/profile >desktop.log 2>&1'
}
gui
xdo() { podman exec -e DISPLAY=:77 "$C" xdotool "$@"; }
shot() {
  podman exec -e DISPLAY=:77 "$C" scrot -o /state/view.png
  podman cp "$C":/state/view.png ./pilot-view.png
}
```

Inspect `shot` between actions. In the tested 1280×900 layout: select **Open anyway** on the Chromium sandbox warning (`xdo mousemove 772 516 click 1`), then **Turn off** on the telemetry notice, the Settings gear, and **Integrations**. `axi api inf:app:first-run --json` must refuse while **Infinitary command** is off. Click its switch once and repeat: require `gateOpen:false`, and `bridge probe` must report release `0.8.20-alpha.208`, protocol `16.0.0`. No login or pairing. The stock `--no-sandbox` option was needed under these container constraints; use it only inside this disposable outer sandbox.

Quit the desktop app. The window close button may only hide it: if the profile remains held, send `podman exec "$C" kill -TERM <pid>` to the confirmed desktop main PID (`podman exec "$C" ps -eo pid,args`), not to a renderer or a host process. Start the same profile windowless:

```sh
run() {
  podman exec -d "$C" sh -c \
    'exec env -u DISPLAY infinitary --no-sandbox --user-data-dir=/state/profile run >windowless.log 2>&1'
}
pid() {
  podman exec "$C" infinitary --no-sandbox --user-data-dir=/state/profile status --json | jq -er .run.pid
}
stop() { podman exec "$C" kill -TERM "$(pid)"; }
run
podman exec "$C" grep -F 'running here with no window' /state/windowless.log
bridge probe
```

Wait for the current startup log before probing. `INFINITARY_DATA` is for AXI; `--user-data-dir` selects the app profile. Do not use the development-only environment overrides or a stale status marker.

## Ask, restart, and answer

```sh
bridge send quick-1 'PILOT207 quick question: what is 2 + 2?' --drop-ack
bridge status quick-1
bridge send quick-1 'PILOT207 quick question: what is 2 + 2?'
axi card list --json  # Show the Pilot 207 quick answer card: Four.
repo_id=$(axi api inf:repos:setup \
  '{"kind":"adopt","path":"/state/project","name":"Offline Pilot 207","key":"P207"}' --json | jq -er .value.repo.id)
ask="PILOT207 project proof repo=$repo_id"
axi say "$ask" --project P207 --json
axi task list --project P207 --json
axi card list --json
```

Poll reads, not sends. Require `reply-observed` with `ackRecorded:false`, then `already-attempted` for the repeat. The quick answer lives in a native note, not necessarily in the transcript's final line. Require one scratch task waiting and one matching **Pilot 207: choose the export format** card, including the witness and offered `csv`/`json` choices. The fake model emits this card only after seeing the project's actual `read` result. Logs give request stages, not tool-success proof.

Set `card` to the decision ID shown in the list and save `bridge card "$card"` plus the task list and model log. `stop`; require `bridge status quick-1` to fail while down. `run`; wait for its new ready log. Compare task/card IDs, version, choices, counts and model requests; do not resubmit `say`. Re-read the card and use its displayed version:

```sh
version=$(bridge card "$card" | jq -er .version)
bridge answer "$card" bogus/version json                       # must refuse
bridge answer "$card" "$version" json not-a-question=value    # must refuse
bridge answer "$card" "$version" json --drop-ack
bridge card-status "$card"
bridge answer "$card" "$version" json                         # must refuse replay
```

Observe `attempt.ackRecorded:false` and `cardIdObservation.ending.actionId:"json"` independently. `lifecycleCorrelation:unverified` is expected: the upstream past-card read names a reusable card ID, not its lifecycle. The adapter discarded a successful local result; this is not transport fault injection or a general exactly-once guarantee.

**Native continuation:** While the home is running, `gui` opens the same home in the Linux desktop. Accept the sandbox warning if shown. In the main composer (not a card thread), type `PILOT207 native continuation ` followed by `bridge status quick-1 | jq -r .nativeMarker`'s output, and submit once. Read `bridge status quick-1` again: require a distinct native round and **The earlier question was 2 + 2. Four.** The fixture only emits that answer if the tagged question is in the model's request history.

**In-flight shutdown:** After the first task closes, replace the fixture process (not the home) using `podman exec "$C" sh -ec 'kill -TERM "$(cat provider.pid)"'`, then `provider 45000` after it exits. Submit a new scratch task with `axi say "$ask" --project P207 --json`. As soon as `before-decision` appears in `/state/model.log`, `stop`. Require `cancelled-before-decision` (the read succeeded; the decision call was not sent). `run` on the same profile. Record the observed task state, whether it resumes, and any extra reads or cards. Restart the provider without the pause and observe without intervention first. If testing intervention separately, `axi task continue <task-key> --json` can be followed by `axi task steer <task-key> "$ask" --json` on this harmless scratch task only; a delayed restart delivery can still repeat the read after a manual steer. If multiple cards appear, record the duplicate; never bulk-answer them. The separate [Kubernetes trial](../README.md#kubernetes-pending-and-in-flight-trials) used a 120-second hold and observed automatic redelivery without either command.

At the end, stop the app and remove only the container you started (`podman stop "$C" && podman rm "$C"`). The image and sanitized evidence can be retained; do not publish runtime state.

## Observed with the pinned release

- Rootless, networkless Linux: a fresh window was needed once for the command switch, then the windowless home served the fixture and adapter. The pending decision survived app restart unchanged, with no new provider calls in that comparison.
- During work, shutdown cancelled the paused request. After restart the task was interrupted; Continue alone left it idle, and Steer made a decision. A later recheck found a **second** decision on that task: the public crewmate trace showed a delayed “Delivered again after a restart” wake, a repeated read, and a second successful emit. This run does not establish duplicate suppression.
- Rechecked the updated adapter (base `f8849fb`, different from the first tested adapter) on the stock home: probe and dropped-send correlation worked; it read back the same-home native continuation; bogus version and unknown question refused without consuming the attempt. A single explicitly selected scratch card was answered with a dropped ACK, refetched as `json` with lifecycle correlation unverified, and a second attempt was fenced. No user/account credentials. This adapter test was local; it did not test Kubernetes bridge recovery, the real inference proxy or a paired remote client.
- `node --test test/infinitary-provider.test.mjs` verifies the loopback transport, scripted tool chain, witness guard, continuation context and abort-before-decision behavior independently of the app.
