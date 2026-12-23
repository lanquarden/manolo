# Manolo Helm chart

Minimal production packaging for Manolo on Roam: one authenticated gateway and
one private, single-writer stock Roam home per person. The chart is version
`0.3.0` and is intended to be installed as release `manolo` in namespace `ai`.

The chart renders no live route, no Envoy `SecurityPolicy`, no `HTTPRoute`, no
`Ingress` and no `Secret` objects. `home-ops` owns the internal gateway route
and Google OIDC `SecurityPolicy` for `manolo.lanquarden.com`, and operators
provision the Secrets out of band. No Secret contents belong in values or Git.

## Install/render contract

```sh
helm template manolo helm/manolo --namespace ai -f values.yaml
```

`helm/manolo/values.yaml` requires:

- `images.gateway` and `images.home`, each with a `repository` and an immutable
  `digest` (`@sha256:<64 lowercase hex>`; a bare `sha256:<64 hex>` is normalized
  to the `@sha256:...` form). Defaults are
  `ghcr.io/lanquarden/manolo-gateway` and `ghcr.io/lanquarden/manolo-home`.
  Each component is validated independently.
- At least one entry in `homes`. An empty `homes` list fails closed at render
  time rather than creating an open or unrouted deployment.
- A bare HTTPS `origin` (default `https://manolo.lanquarden.com`) with no path
  or trailing slash.
- A `gatewaySecret` name (default `manolo-gateway`).

Example values with two homes and capability updates enabled:

```yaml
images:
  gateway:
    repository: ghcr.io/lanquarden/manolo-gateway
    digest: "@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    pullPolicy: IfNotPresent
  home:
    repository: ghcr.io/lanquarden/manolo-home
    digest: "@sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
    pullPolicy: IfNotPresent

updates:
  enabled: true
  repository: ghcr.io/lanquarden/manolo-capabilities
  publicKeysSecret: manolo-release-keys
  registrySecret: "" # Optional Secret with username and password
  intervalSeconds: 300

homes:
  - id: alice
    secret: manolo-alice
    updates:
      channel: stable
      grants:
        manolo.home: [checkpoints]
        manolo-updates: [update-request]
  - id: bob
    secret: manolo-bob
    updates:
      channel: pinned
      digest: sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
```

Each home `id` must be a Kubernetes DNS label and must not be `gateway`
(reserved for the shared gateway). Home IDs and Secret names must be unique.
Each home Secret must be separate from the gateway Secret and from other homes.

## Values

| Value | Default | Description |
| --- | --- | --- |
| `images.gateway.repository` | `ghcr.io/lanquarden/manolo-gateway` | Gateway image repository without a tag or digest. |
| `images.gateway.digest` | `""` (required) | Locked `@sha256:<64 lowercase hex>` gateway digest. |
| `images.gateway.pullPolicy` | `IfNotPresent` | `Always`, `IfNotPresent` or `Never`. |
| `images.home.repository` | `ghcr.io/lanquarden/manolo-home` | Home image repository without a tag or digest. |
| `images.home.digest` | `""` (required) | Locked `@sha256:<64 lowercase hex>` home digest. |
| `images.home.pullPolicy` | `IfNotPresent` | `Always`, `IfNotPresent` or `Never`. |
| `imagePullSecrets` | `[]` | Optional pull-secret references for private registries. |
| `origin` | `https://manolo.lanquarden.com` | Gateway public HTTPS origin (`MANOLO_ORIGIN`). |
| `gatewaySecret` | `manolo-gateway` | Existing Secret supplying the gateway's `client-id` and `homes.json`. |
| `updates.enabled` | `false` | Enable capability updates on home pods only. |
| `updates.repository` | `ghcr.io/lanquarden/manolo-capabilities` | Capability release repository (`MANOLO_UPDATE_REPOSITORY`). |
| `updates.publicKeysSecret` | `manolo-release-keys` | Existing Secret with public keys `canary.pem` and `stable.pem`. |
| `updates.registrySecret` | `""` | Optional existing Secret with `username` and `password`; empty disables credential mounting. |
| `updates.intervalSeconds` | `300` | Update check interval, 30–86400 whole seconds. |
| `homes` | `[]` (must be non-empty) | List of `{id, secret}`, optionally `storage`, `storageClassName` and `updates` per home. |
| `homes[].updates.channel` | `stable` | `stable`, `canary` or `pinned`. |
| `homes[].updates.digest` | omitted | `sha256:<64 lowercase hex>`; required only for `pinned` and rejected on other channels. |
| `homes[].updates.grants` | `manolo.home: [checkpoints]`, `manolo-updates: [update-request]` | Capability grants object for the home. |
| `storage.className` | `longhorn` | Default StorageClass for each home PVC. |
| `storage.size` | `10Gi` | Default requested size for each home PVC. |
| `resources.gateway` | requests `25m`/`64Mi`, limit `256Mi` | Gateway container resources. |
| `resources.home` | requests `50m`/`256Mi`, limit `1Gi` | Home container resources. |

All pods run as non-root UID/GID `10001`, drop all capabilities, have a
read-only root filesystem, `HOME=/home/roam`, an `emptyDir` at `/tmp`, and
`automountServiceAccountToken: false`. The gateway image runs at
`workingDir: /opt/manolo` with `node gateway/server.mjs`; each home image runs
`node runtime/home.mjs`.

Pod template labels omit `helm.sh/chart`. A chart-version bump, a gateway-only
digest change or a home-only digest change therefore does not mutate the
unrelated pod template.

## Capability updates (home pods only)

When `updates.enabled` is false (default), no update environment, mounts,
ConfigMaps or extra resources are rendered. When enabled, each home receives:

- `MANOLO_UPDATE_REPOSITORY` from `updates.repository`
- `MANOLO_UPDATE_INTERVAL` as a quoted seconds string from
  `updates.intervalSeconds`
- `MANOLO_UPDATE_POLICY=/etc/manolo-updates/policy.json`
- `MANOLO_UPDATE_KEYS=/etc/manolo-keys`
- a read-only Secret volume at `/etc/manolo-keys` projecting public keys
  `canary.pem` and `stable.pem` from `updates.publicKeysSecret`
- a per-home ConfigMap `manolo-<id>-updates` containing `policy.json`, mounted
  as the whole read-only folder `/etc/manolo-updates` without `subPath`
- when `updates.registrySecret` is non-empty, a read-only Secret volume at
  `/etc/manolo-registry` with files `username` and `password`, and
  `MANOLO_UPDATE_CREDENTIALS=/etc/manolo-registry`

The per-home `policy.json` is exact JSON with only `channel`, an optional
`digest` for pinned channels, and `grants`, for example:

```json
{"channel":"stable","grants":{"manolo-updates":["update-request"],"manolo.home":["checkpoints"]}}
```

Changing a home's channel, digest or grants updates only its ConfigMap; the
home Deployment and pod template stay unchanged because the whole folder is
mounted rather than a `subPath` file. The gateway never receives update
environment variables, volumes or ConfigMaps.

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

### Update public keys Secret: `updates.publicKeysSecret` (default `manolo-release-keys`)

Provision this Secret in namespace `ai` out of band before setting
`updates.enabled: true`. It must contain the update verification public keys:

| Secret key | Purpose |
| --- | --- |
| `canary.pem` | Public key for verifying canary capability release signatures. |
| `stable.pem` | Public key for verifying stable capability release signatures. |

Do not place private signing keys in Git, values or this Secret. The chart
projects only `canary.pem` and `stable.pem` into `/etc/manolo-keys`.

### Update registry credentials Secret: `updates.registrySecret` (optional)

When `updates.registrySecret` names an existing Secret in namespace `ai`, the
chart mounts only its `username` and `password` keys at `/etc/manolo-registry`
as read-only files and sets `MANOLO_UPDATE_CREDENTIALS=/etc/manolo-registry`.
Leave `registrySecret: ""` for anonymous registry access.

## Rendered workloads

- **Gateway:** Deployment and Service `manolo-gateway`, port `8080`, using
  `images.gateway`. Probes use `/healthz`. Environment: `HOME`,
  `MANOLO_ORIGIN`, `GOOGLE_CLIENT_ID` and `MANOLO_HOMES`.
- **Per home `id`:** Deployment and Service `manolo-<id>`, port `8080`, using
  `images.home`, with `replicas: 1` and strategy `Recreate` so there is one
  writer. Probes use `/__roam_proxy/healthz` (liveness) and
  `/__roam_proxy/readyz` (readiness). Environment: `HOME=/home/roam`,
  `MANOLO_HOME_KEY` from that home's Secret, and the update variables when
  `updates.enabled` is true.
- **Storage:** independent PVC `manolo-<id>-home` (`ReadWriteOnce`, Longhorn by
  default) mounted at `/home/roam` and annotated
  `helm.sh/resource-policy: keep`. Uninstalling the chart retains the PVC; back
  up or remove retained claims separately only after explicit review.
- **No fixture/demo mode:** the chart and images run only the production
  gateway/home commands.

## Network boundaries

The gateway has ingress and egress restrictions. Personal agent pods have an
ingress-only policy:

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
- **Home egress:** the chart places no restrictions on destinations, ports or
  protocols. Agents can initiate connections to the LAN, internet and cluster
  services, subject to other policies, firewalls and destination access controls.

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
required. It renders two homes, checks split immutable images, chart-label-free
pod templates, home-only update variables/mounts, exact per-home policy JSON,
registry credential mounting, unrestricted home egress, existing security
protections, real render comparisons proving gateway/home image independence
and channel/grant ConfigMap-only changes, and rejection of empty/invalid homes,
missing/invalid image digests, invalid origins, malformed pinned update
configuration and invalid update settings.
