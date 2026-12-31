# Manolo Helm chart

Minimal production packaging for Manolo on Roam: one authenticated gateway and
one private, single-writer stock Roam home per person. The chart is version
`0.6.1` and is intended to be installed as release `manolo` in namespace `ai`.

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
    modelProxy:
      secret: manolo-alice-model
      models:
        - opencode-go/deepseek-v4.1-flash
        - gpt-6.3-astra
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
| `homes` | `[]` (must be non-empty) | List of `{id, secret}`, optionally `ownerName`, `gitIdentity`, `storage`, `storageClassName`, `updates` and `modelProxy` per home. |
| `homes[].ownerName` | omitted | Optional 1 to 200 character trimmed owner display name without control characters, seeded at startup only while the owner has Pi's default machine-derived name. |
| `homes[].modelProxy` | omitted | Optional `{secret, models}` for a per-home in-cluster OpenAI-compatible model proxy. |
| `homes[].modelProxy.secret` | omitted | Existing Secret with key `api-key`, mounted read-only at `/etc/manolo-model/api-key`. Required when `modelProxy` is set. |
| `homes[].modelProxy.models` | omitted | Non-empty ordered list of unique model IDs; the first is the default session model. Required when `modelProxy` is set. |
| `homes[].updates.channel` | `stable` | `stable`, `canary` or `pinned`. |
| `homes[].updates.digest` | omitted | `sha256:<64 lowercase hex>`; required only for `pinned` and rejected on other channels. |
| `homes[].updates.grants` | `manolo.home: [checkpoints]`, `manolo-updates: [update-request]` | Capability grants object for the home. |
| `storage.className` | `longhorn` | Default StorageClass for each home PVC. |
| `storage.size` | `10Gi` | Default requested size for each home PVC. |
| `resources.gateway` | requests `25m`/`64Mi`, limit `256Mi` | Gateway container resources. |
| `resources.home` | requests `200m`/`1Gi`, limit `4Gi` | Home resources. A 1 GiB limit caused an OOM kill during initial startup in `ai`. |

All pods run as non-root UID/GID `10001`, drop all capabilities, have a
read-only root filesystem, `HOME=/home/roam`, an `emptyDir` at `/tmp`, and
`automountServiceAccountToken: false`. The gateway image runs at
`workingDir: /opt/manolo` with `node gateway/server.mjs`; each home image runs
its image defaults (`/usr/bin/tini -- node runtime/home.mjs`). Do not override
`command` or `args`: Tini must be PID 1 to reap adopted descendants. It forwards
signals only to the home supervisor, which retains responsibility for Roam
shutdown and exit status. Older home images still start via their original CMD
but do not reap orphans; older charts bypass the new entrypoint.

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

## Git identity and personal tools

Set `gitIdentity: {name: Alice Example, email: alice@example.test}` on an individual
`homes[]` entry to supply both author and committer via `GIT_AUTHOR_NAME`,
`GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME` and `GIT_COMMITTER_EMAIL`. Omit it to
leave attribution to that home. The launcher passes only those four Git variables
to Roam, not a token or arbitrary Git configuration. Names and addresses are
visible in commits and the Deployment. They do not authenticate GitHub access.

The home image includes pinned `gh` and `mise` binaries. See the
[operator guide](../../docs/deployment.md#github-and-extra-tools) for the private
login and installing tools on the home PVC. Neither binary is added to the gateway.

## Owner display name (optional)

Set `ownerName: Pepijn` on an individual `homes[]` entry to seed that home's
owner display name in Pi. The launcher passes it as `MANOLO_OWNER_NAME` and,
when Roam is ready, uses the owner's own `Person.renamePerson` through a
serialized native session if the current name still equals stock Roam's
default for the container OS user (`Roam`). It never overwrites a name the
owner later chose in their profile, and changing the value rolls only that
home's Deployment pod template. It is a display name, not an authentication
identity or secret, and omitting it keeps stock Roam's default. The runtime
rejects empty, untrimmed, control-character or over-200-character values
before starting Roam.

## Per-home model proxy (optional)

When `homes[].modelProxy` is set, the chart projects `/etc/pi` and mounts the
home's model proxy Secret without changing the home command or adding
environment variables:

- a per-home ConfigMap `manolo-<id>-pi`, mounted as two read-only files
  `/etc/pi/models.json` and `/etc/pi/pi.json`. Do not mount the ConfigMap root
  over `/etc/pi`: kubelet can give that root mode `2777`, which Roam rejects.
- a read-only Secret volume at `/etc/manolo-model` projecting only key `api-key`
  from `homes[].modelProxy.secret`

`models.json` declares one stock Pi Roam compatible provider named
`manolo-model-proxy` at the in-cluster endpoint
`http://model-proxy.ai.svc.cluster.local:8317/v1`, with
`api: openai-completions`, `apiKey: "!cat /etc/manolo-model/api-key"` and the
configured `models` in order. Exact matches in the [model catalog](templates/_models.tpl)
include the display name, context window, maximum output, text/image input and
reasoning levels. Other IDs remain `{ "id": "<id>" }` and use Pi defaults.
Refresh the catalog and render tests together from [models.dev](https://models.dev/api.json):
use the indicated provider's `limit.context` (not `limit.input`), `limit.output`,
`modalities.input` and reasoning options. Rendering never contacts models.dev.
For GPT-6.3 Astra, GPT-6.2 Sol and GPT-6 Luna, use the standard pricing
threshold (`cost.tiers[].tier.size`, 272,000 tokens) as Pi's context window
instead of the full 1,050,000. Keep the 128,000 output limit. The price tier
is based on input tokens; Pi's context window covers input and output together.

Costs estimate standard API usage in USD per million tokens, not subscription
charges. Copy `cost` from OpenAI, OpenCode Go (DeepSeek) and Z.ai (GLM),
including cache rates (zero for unlisted cache writes) and OpenAI's higher
rates for requests above 272,000 input tokens. This does not change routing,
billing or enforce a proxy-side cap.

The key is resolved
per request by Pi Roam from the read-only file and is never placed in an
environment variable, values or logs.

`pi.json` contains only the session-defaults seed model: the first configured
model ID, with provider key
`{ "thing": "pi.providers.compatible:manolo-model-proxy" }` and thinking
`medium` (`high` for DeepSeek V4.1 Flash and GLM-5.4, which lack `medium`). It contains no `plugins`, `deny` or `allow` restrictions, so owners
remain free to make and configure other providers, including built-ins and
additional compatible endpoints. This is not the restrictive legacy
`ops/pi.json` trial policy.

Changing `homes[].modelProxy.models` changes the config checksum and rolls
only that home because `subPath` files do not update in place. This does not
affect the separately projected live capability policy or model API key.
Changing `homes[].modelProxy.secret` changes that home's pod template only.
Omitting `modelProxy` renders no `/etc/pi` or `/etc/manolo-model` mounts, no
`models.json` or `pi.json`, and no model proxy Secret reference.

## Secret contract (provisioned outside this chart)

### Gateway Secret: `values.gatewaySecret` (default `manolo-gateway`)

The gateway receives two required environment values from this Secret:

| Secret key | Environment variable | Purpose |
| --- | --- | --- |
| `client-id` | `GOOGLE_CLIENT_ID` | Google OIDC audience/client ID also used by the Envoy `SecurityPolicy`. |
| `homes.json` | `MANOLO_HOMES` | JSON home-routing configuration consumed by `gateway/server.mjs`. |
| `admin-subject` | `MANOLO_ADMIN_SUBJECT` | Optional single enrolled Google subject for the [read-only overview](../../docs/deployment.md#family-overview). Omit to disable. |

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
| `admin-binding` | `MANOLO_ADMIN_BINDING` | Optional per-home binding for [co-owner launch](../../docs/deployment.md#optional-co-owner-launch). Never a Google token or owner link. |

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

### Model proxy Secret: `homes[].modelProxy.secret` (optional)

When a home sets `modelProxy`, provision this independent Secret in namespace
`ai` out of band. It must contain:

| Secret key | Purpose |
| --- | --- |
| `api-key` | Per-home inference credential resolved by Pi Roam from `/etc/manolo-model/api-key`. |

Use one independent model proxy Secret per home. Do not reuse the gateway
Secret, a home Secret, another home's Secret or another home's model proxy
Secret. The chart never creates or reads this Secret.

## Rendered workloads

- **Gateway:** Deployment and Service `manolo-gateway`, port `8080`, using
  `images.gateway`. Probes use `/healthz`. Environment: `HOME`,
  `MANOLO_ORIGIN`, `GOOGLE_CLIENT_ID` and `MANOLO_HOMES`.
- **Per home `id`:** Deployment and Service `manolo-<id>`, port `8080`, using
  `images.home`, with `replicas: 1` and strategy `Recreate` so there is one
  writer. Probes use `/__roam_proxy/healthz` (liveness) and
  `/__roam_proxy/readyz` (readiness). Environment: `HOME=/home/roam`,
  `MANOLO_HOME_KEY` from that home's Secret, and the update variables when
  `updates.enabled` is true. When `modelProxy` is set, it also mounts
  `manolo-<id>-pi` at `/etc/pi` and the model proxy Secret at
  `/etc/manolo-model` read-only.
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
configuration, invalid update settings and invalid modelProxy settings. It
also checks per-home `models.json` and unrestricted-owner default `pi.json`,
read-only `/etc/pi` files and `/etc/manolo-model` mounts, home-only model list
changes, Secret-name pod-template changes and Secret isolation rejections.

## Offline provider check

With the built home image, prove the rendered config in stock Pi Roam offline:

```sh
podman build --target home -t localhost/manolo-home:check .
bash scripts/check-provider.sh localhost/manolo-home:check
```

Dependencies: `podman`, `helm` and coreutils. The script uses rootless Podman
with `--network none`, mounts the chart-rendered `/etc/pi/models.json`,
`/etc/pi/pi.json` and a disposable `/etc/manolo-model/api-key`, and runs a
local mock HTTP endpoint at `127.0.0.1:8317` via `--add-host` for
`model-proxy.ai.svc.cluster.local`. It checks that owners remain unrestricted,
the compatible provider and all configured models load, the first model is the
session default, and a new session calls the mock with `Authorization: Bearer`
from the mounted `api-key`. It does not build images, pull anything, call a real
model endpoint or touch a cluster.
