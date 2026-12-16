# Stock Linux desktop-only pilot (#207)

Use two disposable peers: a stock **windowless home** with the loopback model fixture, and a separate stock **Linux desktop** on private Xvfb. No phone, personal profile, account, subscription, or background work helper is needed to check the control window. This does not test paired project execution, a live provider, Kubernetes, or any other desktop platform; see [native devices](../devices.md#check-4-place-work-disconnect-rejoin) for the separate helper trial.

## Start the kit

On Linux amd64 with Bash, `jq`, and local rootless Podman (Netavark), [build the pinned fixture image](README.md#build-and-isolate), stopping after `podman build`. Only dependency/image acquisition can need network access. Run from the repository root in a foreground terminal:

```sh
bash pilots/infinitary/offline/desktop.sh "p207-kit-$(date +%s)-$$" localhost/pilot207-fixture
```

Wait for `Ready` and copy the printed `home=…` and `desk=…` assignments to a second Bash terminal. Use only those IDs. Each invocation gets its own bridge, container filesystems and app data. The bridge has DNS disabled; the containers' resolver points at their own loopback, with no DNS service there. The launcher checks for no default routes, host profile/workspace mounts, published ports or proxy environment before releasing either app. The two addresses are pinned inside Podman's automatically assigned private `/24` so a stop/start keeps the same address. Do not join anything else to this bridge or connect the peers to another network. The stock `--no-sandbox` switch is only for these disposable unprivileged containers.

## Open and pair the actual desktop

On the second terminal, with the printed IDs set:

```sh
scratch=$(mktemp -d)
xdo() { podman --remote=false exec -e DISPLAY=:77 "$desk" xdotool "$@"; }
shot() { podman --remote=false exec -e DISPLAY=:77 "$desk" scrot - > "$scratch/desk.png"; }
shot
```

Open the PNG in a local viewer. `xdo mousemove X Y click 1` sends a click at the screenshot coordinates. Inspect a fresh image between actions. Accept **Open anyway** on the sandbox warning and turn telemetry off if prompted. On the desktop choose **One already running → Paste its link**. Capture the empty link form to locate and focus the text input; **stop taking screenshots before entering the link**.

Issue one stock computer invitation from the running home in a **private, unrecorded** local terminal with scrollback disabled and shell tracing off. Do not issue it through a coding agent, a logged pane, `tee`, or a tool that captures command output:

```sh
set +x
podman --remote=false exec "$home" env -u DISPLAY infinitary --no-sandbox --user-data-dir=/state/profile link
```

Read the link yourself. In that private Bash terminal, use the following to type it into the already-focused Xvfb field. Enter the link at the hidden prompt (not on the command line); avoid synced/shared clipboards. No script fetches or parses the invitation. Do not save an image of the filled field, the invitation, or a QR code.

```sh
IFS= read -rs -p 'Computer link (hidden): ' invite
printf '\n'
printf '%s' "$invite" | podman --remote=false exec -i -e DISPLAY=:77 "$desk" xdotool type --clearmodifiers --file -
unset invite
```

Click **Continue** (use the empty-form coordinates or keyboard; do not capture the filled form). Confirm the named disposable home, then **Control it from here**. Once the invitation is no longer visible, use `shot` again. Verify the app shows the named home and, where available, **Settings → Devices** shows the connected desktop. A subscription prompt or unavailable work helper is not proof of functional inference or worker reach; do not sign in or enable a background service to get past it. See [the prior Linux control trial](../devices.md#check-3-pair-restart-revoke) for expected stock behavior.

## Check reconnect, then clean up

Move the old readiness log out of the way, stop the home **only**, and leave the desktop UI open:

```sh
podman --remote=false exec "$home" mv /state/home.log /state/home.previous.log
podman --remote=false stop --time 12 "$home"
podman --remote=false inspect --format '{{.State.ExitCode}}' "$home"  # require 0
```

Check for **out of reach** in the desktop before starting the same home again. Do not regenerate an invitation.

```sh
podman --remote=false start "$home"
# Repeat until this succeeds against the new file, not the previous boot's log:
podman --remote=false exec "$home" grep -Fq 'running here with no window' /state/home.log
```

Wait for the desktop to catch up with the same home (allow up to a minute), and verify the Devices row again, if available. If it asks to pair again, record reconnect as failed; re-enrolling masks the test. The status marker alone is not startup evidence. Do not copy raw app logs, keys or profiles out of the containers.

Press **Enter** or **Ctrl-C** in the launcher terminal to remove the two containers and bridge. `podman container exists "$home"`, `podman container exists "$desk"`, and `podman network exists <this-prefix>-net` should each exit `1` (absent). If a launcher was killed without running its trap, inspect the exact printed IDs and network for the same `pilot207.invocation` label before removing them; never prune or force-remove a network. Delete the screenshot directory (`rm -rf -- "$scratch"`) and close the private terminal used to show the invitation. Retain the fixture image for reuse.

## Repeat the setup check without pairing

```sh
PILOT207_DESKTOP_IMAGE=localhost/pilot207-fixture node --test test/infinitary-desktop.test.mjs
```

This starts real peers, checks isolation and Xvfb output, rejects a conflicting re-launch, reboots the same unpaired home at the same address and verifies cleanup. It issues no invitation. Without the image variable, the real Podman test skips; it is not a CI dependency.
