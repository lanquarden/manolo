# Manolo Helm chart

Minimal production packaging for Manolo on Roam: one authenticated gateway and
one private, single-writer stock Roam home per person. The chart is version
`0.2.0` and is intended to be installed as release `manolo` in namespace `ai`.

The chart renders no live route, no Envoy `SecurityPolicy`, no `HTTPRoute`, no
`Ingress` and no `Secret` objects. `home-ops` owns the internal gateway route
and Google OIDC `SecurityPolicy` for `manolo.lanquarden.com`, and operators
provision the Secrets out of band. No Secret contents belong in values or Git.

## Install/render contract

```sh
helm template manolo helm/manolo --namespace ai -f values.yaml
```

`helm/manolo/values.yaml` requires:

- `image.repository` and an immutable `image.digest` (`@sha256:<64 lowercase hex>`;
  a bare `sha256:<64 hex>` is also normalized to the `@sha256:...` form).
  The same image is used for the gateway and every home process.
- At least one entry in `homes`. An empty `homes` list fails closed at render
  time rather than creating an open or unrouted deployment.
- A bare HTTPS `origin` (default `https://manolo.lanquarden.com`) with no path
  or trailing slash.
- A `gatewaySecret` name (default `manolo-gateway`).

Example values with two homes:

```yaml
image:
  repository: ghcr.io/lanquarden/manolo
  digest: "@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

homes:
  - id: alice
    secret: manolo-alice
  - id: bob
    secret: manolo-bob
```

Each home `id` must be a Kubernetes DNS label and must not be `gateway`
(reserved for the shared gateway). Home IDs and Secret names must be unique.
Each home Secret must be separate from the gateway Secret and from other homes.

## Values

| Value | Default | Description |
| --- | --- | --- |
| `image.repository` | `""` (required) | Image repository without a tag or digest. |
| `image.digest` | `""` (required) | Locked `@sha256:<64 lowercase hex>` digest. |
| `image.pullPolicy` | `IfNotPresent` | `Always`, `IfNotPresent` or `Never`. |
| `imagePullSecrets` | `[]` | Optional pull-secret references for a private registry. |
| `origin` | `https://manolo.lanquarden.com` | Gateway public HTTPS origin (`MANOLO_ORIGIN`). |
| `gatewaySecret` | `manolo-gateway` | Existing Secret supplying the gateway's `client-id` and `homes.json`. |
| `homes` | `[]` (must be non-empty) | List of `{id, secret}`, optionally `storage` and `storageClassName` per home. |
| `storage.className` | `longhorn` | Default StorageClass for each home PVC. |
| `storage.size` | `10Gi` | Default requested size for each home PVC. |
| `resources.gateway` | requests `25m`/`64Mi`, limit `256Mi` | Gateway container resources. |
| `resources.home` | requests `50m`/`256Mi`, limit `1Gi` | Home container resources. |

All pods run as non-root UID/GID `10001`, drop all capabilities, have a
read-only root filesystem, `HOME=/home/roam`, an `emptyDir` at `/tmp`, and
`automountServiceAccountToken: false`. The shared image runs at
`workingDir: /opt/manolo` with `node gateway/server.mjs` for the gateway and
`node runtime/home.mjs` for each home.

## Secret contract (provisioned outside this chart)

### Gateway Secret: `values.gatewaySecret` (default `manolo-gateway`)

The gateway receives two required environment values from this Secret:

| Secret key | Environment variable | Purpose |
| --- | --- | --- |
| `client-id` | `GOOGLE_CLIENT_ID` | Google OIDC audience/client ID also used by the Envoy `SecurityPolicy`. |
| `homes.json` | `MANOLO_HOMES` | JSON home-routing configuration consumed by `gateway/server.mjs`. |

`homes.json` is an array of gateway home entries with the shape
`{"subject":"<google-subject>","upstream":"http://manolo-<id>:8080","secret":"<home-key>"}`.
`upstream` points at the matching `manolo-<id>` Service in namespace `ai`.
`secret` must be the same per-home key stored in that home's Secret key
`home-key` (at least 32 visible ASCII characters, unique per home). The chart
never creates or reads this Secret, and these values must stay out of Git.

### Per-home Secret: `homes[].secret`

Every home Deployment receives only its own key:

| Secret key | Environment variable | Purpose |
| --- | --- | --- |
| `home-key` | `MANOLO_HOME_KEY` | Per-home proxy credential shared with the gateway's `homes.json` entry. |

Use one independent Secret per home. Do not reuse the gateway Secret or copy
one home's key into another home.

## Rendered workloads

- **Gateway:** Deployment and Service `manolo-gateway`, port `8080`. Probes use
  `/healthz`. Environment: `HOME`, `MANOLO_ORIGIN`, `GOOGLE_CLIENT_ID` and
  `MANOLO_HOMES`.
- **Per home `id`:** Deployment and Service `manolo-<id>`, port `8080`, with
  `replicas: 1` and strategy `Recreate` so there is one writer. Probes use
  `/__roam_proxy/healthz` (liveness) and `/__roam_proxy/readyz` (readiness).
  Environment: `HOME=/home/roam` and `MANOLO_HOME_KEY` from that home's Secret.
- **Storage:** independent PVC `manolo-<id>-home` (`ReadWriteOnce`, Longhorn by
  default) mounted at `/home/roam` and annotated
  `helm.sh/resource-policy: keep`. Uninstalling the chart retains the PVC; back
  up or remove retained claims separately only after explicit review.
- **No fixture/demo mode:** the chart and image run only the production
  gateway/home commands.

## Network boundaries

The chart creates default-deny ingress and egress policies for the gateway and
all homes, with explicit exceptions:

- **Gateway ingress:** only pods in the `network` namespace labelled
  `gateway.envoyproxy.io/owning-gateway-name: envoy-internal` and
  `gateway.envoyproxy.io/owning-gateway-namespace: network` may reach
  `manolo-gateway:8080`. This matches the sibling `home-ops` Envoy Gateway
  selectors.
- **Gateway egress:** DNS to `kube-system`/`k8s-app: kube-dns` port 53,
  same-release home pods port `8080`, and external HTTPS (`443`) excluding
  private and cluster ranges. External HTTPS is needed for Google JWKS
  verification.
- **Home ingress:** only the same-release `manolo-gateway` pod port `8080`.
  Homes cannot connect to peer homes.
- **Home egress:** DNS, the shared model proxy in namespace `ai` labelled
  `app.kubernetes.io/name: model-proxy` on port `8317`, and external HTTPS
  (`443`) excluding private and cluster ranges. No other in-cluster service or
  home peer is reachable. The model-proxy's own ingress policy is owned by
  `home-ops` and must admit these home pods for model traffic.

`home-ops` must separately add the `HTTPRoute` for `manolo.lanquarden.com` to
`manolo-gateway:8080` and the Envoy OIDC `SecurityPolicy` that injects
`x-envoy-oidc-id-token`; neither exists in this chart.

## Offline render tests

Run from the repository root (or anywhere):

```sh
bash helm/test.sh
```

Dependencies: `bash`, `helm` (tested with Helm `4.3.0`; standard Helm 3/4
templating), `grep`, `awk`, and coreutils (`mktemp`, `dirname`, `cat`, `rm`).
The test is fully offline: no cluster, network, `yq`, `jq` or Python is
required. It renders two homes,
checks the workload, storage, secret-reference, security and NetworkPolicy
contracts, and checks that empty homes, missing/invalid image digests, invalid
origins, invalid/duplicate home IDs and missing/duplicate secrets are rejected.
