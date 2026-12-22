# Operations trials

Use rootless Podman after `npm --prefix roam ci --ignore-scripts`. Neither command publishes an image or targets a live cluster. The image contains stock Roam and the proxy, not the Home or Household plugin code. The Node 22 Bookworm base supplies the userspace; the pinned Linux Node 26 binary replaces its runtime.

## Non-root policy and browser

```sh
podman build --ignorefile roam/ops/containerignore -f roam/ops/Containerfile.offline -t localhost/roam-pilot:local .
roam/node_modules/node-linux-x64/bin/node roam/ops/proof.mjs
```

The proof uses two local pods. It checks UID 10001, root-owned [device policy](pi.json), no arbitrary plugin sources, loopback-only Roam, interactive owner sign-in and authenticated WebSocket traffic. It replaces one stock server on the same personal volume while the peer stays connected. This is the locked-down **stock** baseline; the Kubernetes trial below stages additional plugins separately.

The [proxy](proxy.mjs) normalizes Host and same-origin Origin for the loopback upstream, removes forwarding headers, and rewrites CSP origins. It does not authenticate a user. Keep it private. Do not copy a bootstrap URL into a ticket or build log.

## Disposable Kubernetes only

The [kind trial](../cluster/trial.mjs) is the Kubernetes packaging for this experiment. Run in a new rootless Podman kind cluster with its own kubeconfig, not with a production context. On hosts that require delegated cgroups, run the session inside `systemd-run --user --scope -p Delegate=yes bash`. Use a separate shell for these variables.

```sh
set -euo pipefail
umask 077
export KIND_EXPERIMENTAL_PROVIDER=podman
export CLUSTER="manolo222-$(date +%s)"
export KUBECONFIG="$(mktemp -d)/config"
kind create cluster --name "$CLUSTER" --kubeconfig "$KUBECONFIG" --wait 120s
podman tag localhost/roam-pilot:local localhost/manolo222-i1:trial
podman save localhost/manolo222-i1:trial | podman exec -i "$CLUSTER-control-plane" ctr -n k8s.io images import -
roam/node_modules/node-linux-x64/bin/node roam/cluster/trial.mjs --disposable-kind "$CLUSTER"
kind delete cluster --name "$CLUSTER"
```

If interrupted, remove only that disposable cluster with the last command. The script refuses contexts other than the named local single-node kind instance. It uses a fresh namespace, per-home random grants, private PVCs, no service account token, a ClusterIP household service and loopback home proxies. Read [the observed restore result and limits](../cluster/evidence.md) before interpreting a pass. This is not a GitOps installation, authenticated public route, network-policy test or backup protocol for live work.
