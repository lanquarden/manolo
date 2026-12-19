# Historical paired Linux runtime

This document describes a retired Pi-era deployment procedure. It is retained
for historical reference only; do not enable the relay route, enroll a host, or
start the paired service using these instructions. The companion source remains
available for offline reference and testing.

A paired runtime lets one Manolo agent run unattended shell commands with the **companion user's full OS permissions**. Pod tools stay in the pod. Pair only an owner-controlled host. Command output goes to the model and can persist in Manolo's transcript. Pairing is not a desktop sandbox.

**Which paths may reach the paired host is a deployment decision, made once and in config.** The runtime agent may be reached by `relayConfig.routes`: a direct route is one pinned transport identity whose turns this deployment already trusts with the worker's own shell, so a Manolo turn over that route can execute on the paired machine. It may **not** be reached by `relayConfig.rooms`, where many participants post and none is accountable for a turn. Device API submit is refused on the runtime agent, and a runtime agent cannot host work sessions. Everything a permitted path admits can run on the host with the companion user's permissions, so keep the permitted set small, pinned and owner-controlled, and treat a hijacked account on a permitted path as shell access to that host.

## Historical relay configuration (not for use)

1. Use distinct random 32+ character credentials and set `relayDemoCredentials: false`. Confirm the paired agent serves no `relayConfig.rooms` and holds no Device API submit grant, and that no previously admitted untrusted work is still running. A direct route on the agent is allowed on purpose: any turn it admits can execute on the paired host. Verify the owner interface is reachable only via your private HTTPS route.
2. Set `runtimeAgent` to the paired agent's ID and `runtimeIngressFrom` to the private ingress gateway's NetworkPolicy peers. Route only `devices.manolo.lanquarden.com` (TLS certificate for that exact name) to the `manolo-runtimes` ClusterIP, port 8084. Allow at least 8 seconds for its long poll. Do not route the worker, internal relay API, or owner interface from this hostname. The existing `manolo.lanquarden.com` web interface is unchanged. This listener is separate from the JWT-based [Device API](DEVICE.md).
3. Open **Dashboard → Paired runtimes** in the authenticated owner UI. Generate the single-use code (expires in ten minutes). The relay stores a hash of the companion's durable key in its existing SQLite PVC; restarting the relay does not require re-pairing.

## Historical pairing procedure (not for use)

Run the following from the deployed Manolo source revision as the account whose OS permissions the agent should use. Use Node 24. Run the service only after enrollment succeeds.

```sh
install -D -m 0600 src/runtime-companion.mjs "$HOME/.local/lib/manolo/runtime-companion.mjs"
node "$HOME/.local/lib/manolo/runtime-companion.mjs" pair https://devices.manolo.lanquarden.com beast
```

Paste the code at the hidden prompt. The companion stores its credential at `~/.local/state/manolo-runtime/pairing.json` (0600). Never copy this file between machines or share it in a transcript. To start at boot, create `~/.local/share/systemd/user/manolo-runtime.service` from [`archived systemd unit`](../archive/pi/systemd/manolo-runtime.service) and replace `/usr/bin/node` with the absolute path from `command -v node`. Enable the unit with `systemctl --user daemon-reload && systemctl --user enable --now manolo-runtime`. Check `loginctl show-user "$USER" -p Linger`; a user manager needs lingering enabled to start before login. Keep the unit's stop action available even if Manolo is unreachable: `systemctl --user stop manolo-runtime`.

A command runs with `HOME` and a filtered environment: `PATH`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TERM`, `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS`. The last two come from the user unit, so `systemctl --user`, `notify-send` and other session tools find the bus; run the service under the user manager rather than from a login shell to get them. Nothing else is inherited - no agent socket, no provider token, no launcher hook - and a `systemctl --user` or notification call does not widen that: filtering is not isolation, so every job still has the companion user's filesystem access.

## Historical verification procedure

- Refresh **Paired runtimes**; Beast should be online. In Manolo chat, ask it to use `bash` and `runtime_exec` to run `hostname` in the pod and on Beast. Inspect the two tool cards; the remote one identifies Beast and shows the actual command output.
- Restart the companion; it should come back online with the same device ID and without a code. Stop it; the next turn should no longer be offered the remote tool when there are no other runtimes. Revoke Beast in the Dashboard to invalidate its credential and block new calls. Revocation does not undo commands that might already have started.
- The relay never enqueues work for an offline or busy device. A lost result after dispatch is an unknown outcome and is not automatically replayed. A command may outlive a lost connection until its deadline; stopping the local service also stops its remaining processes.

Run `node --test test/runtime-relay.test.mjs test/runtime-companion.test.mjs` for the local process-level checks. Windows, browser and desktop-session control are not part of this slice.
