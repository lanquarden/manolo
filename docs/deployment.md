# Deploy stock Infinitary on Kubernetes

The primary deployment target is one fresh, private stock Infinitary home.
It replaces the legacy Kubernetes relay and Pi workers, not their data or
features. This runbook describes what to deploy and verify; it is not evidence
that the home is live or that the legacy workloads have been retired.

## Maintainer runbook

1. **Review the GitOps change.** The workload belongs in `home-ops` at
   `kubernetes/apps/infinitary-home`, not in the Manolo Helm chart. Use the
   original stock [v0.8.20-alpha.208 release](https://github.com/infinitary-labs/infinitary-apps/releases/tag/v0.8.20-alpha.208)
   (source commit `5f54890380fffedef297b62dfbb40e4afe1584d1`). Verify the
   release artifact checksum and pin the image digest. Run one stock home
   with [`infinitary run`](https://github.com/infinitary-labs/infinitary-apps/blob/5f54890380fffedef297b62dfbb40e4afe1584d1/docs/run.md)
   and fresh persistent state under a dedicated, unprivileged identity.
   Review the rendered resources: **unrestricted outbound network access** for
   this workload, **no public ingress**, and only a private path for paired
   devices. Unrestricted outbound access is not a grant to use credentials or
   perform external actions.
2. **Configure inference per device.** In native **Settings → Intelligence**,
   give the home and workstation their own dedicated CLIProxyAPI
   [Custom API connections](https://github.com/infinitary-labs/infinitary-apps/blob/5f54890380fffedef297b62dfbb40e4afe1584d1/docs/custom-api.md)
   with scoped identities. Use only the privileges each needs and provision
   credentials privately; do not share connections or copy old Manolo
   credentials or profiles. Verify each connection from the device that
   uses it and have the operator approve its exact endpoint wherever prompted.
   Select the home's First mate and place the workstation's model in an
   active role. A control-only device need not run inference.
3. **Pair control and work separately.** Use a pinned native controller over
   the private device path. Enroll a separate trusted native workstation for
   work and verify project placement there. Its worker runs as the host user
   with access to that user's files, credentials, and network; it has no host
   shell isolation. Use native interfaces first for control, tasks, cards and
   approvals. If browser automation is needed, use isolated Chromium only as
   a fallback; its isolation does not confine the host shell.
4. **Keep authority explicit.** Review the device, project, and effect before
   approving work in the native UI; grant approvals per device as needed.
   Pairing, a chat message, or access to a browser is not approval. The user
   controls `gh` authentication on each device that needs GitHub, selects the
   scoped account, and approves any change of identity or permissions. See
   [GitHub CLI sign-in for the stock home](#github-cli-sign-in-for-the-stock-home).
   Do not migrate channels or schedules automatically; add either only as a
   separate, explicitly reviewed change.
5. **Verify before declaring cutover.** On an approved rollout, record the
   reconciled revision and image digest, private-only connectivity, and a
   native reply. Run harmless work on the intended workstation and see the
   exact pending decision on the controller. Check that the home retains
   state and the same enrolled devices reconnect after replacement. Treat
   delivery as **at least once**: interrupted work can run again. Make effects
   idempotent where possible and reconcile external state before retrying an
   uncertain action; a missing reply does not prove nothing happened.
6. **Verify legacy retirement separately.** Review and reconcile the GitOps
   removal of the old relay and Pi worker deployments. Verify the old
   workloads and routes are absent; do not infer this from repository
   edits or from a healthy stock home. Data retention or removal is a
   separate operator decision. Keep source and the
   [offline Pi demo](local-development.md) as reference.

The [device trials](../pilots/infinitary/devices.md) show how pairing, worker
placement and reconnect were observed on temporary pilot paths. They do not
verify the GitOps workload or its device path. The retired Pi chart and paired
systemd unit are preserved under [`archive/pi`](../archive/pi); they are not deployment instructions.

## GitHub CLI sign-in for the stock home

Only the trusted operator should run this from a private interactive terminal,
after verifying the Kubernetes context and the intended home. Use a dedicated
GitHub account isolated from the owner's personal login, with access limited
to the intended repositories. An agent must not run this for the owner.

```sh
kubectl -n infinitary-home exec -it deploy/manolo-pepijn -c stock -- gh auth login --hostname github.com --web --git-protocol https
```

Complete the device-code flow in the operator's own trusted browser as that
dedicated account. Never paste device codes or tokens into chat, tickets, or
logs. This assumes the stock container sets `HOME=/state` on its persistent
volume. If no credential store is available, GitHub CLI can persist its token
in plaintext under `$HOME/.config/gh`. Treat that directory, the volume and any
backups as credential-bearing, and keep access restricted.

`gh auth login` does not itself connect Infinitary to GitHub. In native
**Settings → Integrations**, explicitly choose
[GitHub CLI's sign-in](https://github.com/infinitary-labs/infinitary-apps/blob/5f54890380fffedef297b62dfbb40e4afe1584d1/docs/forge.md#github-clis-sign-in)
and verify the account shown before using it. A paired workstation uses its own
sign-in; do not copy credentials between devices. Sign-in is not approval for
a push, merge, or deployment.

## Archived Pi deployment reference

The sections below describe the historical Pi deployment and its old canary
procedure. They are not steps for the stock rollout and must not be used to
recreate the retired stack in GitOps. The chart and paired systemd unit are
preserved under [`archive/pi`](../archive/pi); the offline demo and runtime
sources remain available separately.

The archived [Helm chart](../archive/pi/helm/manolo) is retained for offline
inspection. It defaults to a relay and two workers, `primary` and `canary`.
Each uses one replica, a separate PVC, and the `Recreate` strategy. The chart
renders ingress policies, but does not publish images, create credentials, or
add an HTTPRoute. Worker HTTP is reachable from the relay, and web ingress is
closed by default. These policies are not an egress sandbox.

## Historical canary procedures (offline reference only)

The following instructions are retained only to explain the archived deployment.
Do not apply or register this chart, provision its credentials, or follow its
canary procedure. The render command is for offline inspection only.

1. **Use image fixtures for rendering.** This historical procedure used
   digests from an explicitly dispatched [Image job](../.github/workflows/ci.yaml);
   that job is retired. `helm template` below uses syntactically valid fixture
   references, not pullable images or registry claims. The same image field is
   used for both entrypoints, and each worker has its own fixture value.
2. **Choose workers.** Set `agents.<id>.fixture: true` for a credentialless
   smoke test. The chart disables relay-write tools for a fixture worker. For a
   real worker, configure its provider and catalog model. See
   [worker-runtime.mjs](../src/worker-runtime.mjs) for API-key provider names
   and environment variables; Pi CLI credentials are not reused. Use a fresh
   canary volume when testing a different base provider/model.
3. **Provision Secrets in a dedicated namespace.** Use the names in
   [values.yaml](../archive/pi/helm/manolo/values.yaml). The relay Secret carries
   `MANOLO_PRIMARY_TOKEN`, `MANOLO_CANARY_TOKEN`,
   `MANOLO_OWNER_PASSWORD`, and `MANOLO_TESTER_PASSWORD` for the default
   values. Use independent random values of at least 32 characters. Each
   worker Secret gets only its matching token as `MANOLO_AGENT_TOKEN` and
   its provider credentials (for example `OPENAI_API_KEY`).
4. **Configure admission signing.** Add an Ed25519 **private JWK** to the
   relay Secret as `MANOLO_ADMISSION_PRIVATE_KEY`. Set `admissionKid` and put
   the matching **public JWK only** under that ID in `admissionPublicKeys`.
   [The demo](../scripts/demo.mjs) shows how the key pair is generated. Keep
   the private key out of Helm values and worker Secrets. Set
   `agents.<id>.owners` to the principals that worker may serve.
5. **Render for offline review.** `helm template` renders manifests from the
   chart and fixture values; it does not build, tag, or publish a container
   image. Do not apply the rendered output or register the chart in Flux:

   ```sh
   helm template manolo archive/pi/helm/manolo --namespace manolo \\
     --set-string relayImage=example.invalid/manolo@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \\
     --set-string agents.primary.image=example.invalid/manolo@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \\
     --set-string agents.canary.image=example.invalid/manolo@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \\
     --set agents.primary.fixture=true \\
     --set agents.canary.fixture=true \\
     --set-string admissionKid=fixture \\
     --set-json admissionPublicKeys='{"fixture":{"kty":"OKP","crv":"Ed25519","x":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}}'
   ```

   For local container packaging, build separately from a clean checkout:

   ```sh
   docker build --build-arg MANOLO_BUILD_REVISION="$(git rev-parse HEAD)" -t manolo:local .
   ```

   The locally tagged image is for local packaging checks only; it is not the
   immutable registry digest expected by these historical chart values.

### Historical canary verification (not for use)

The retired procedure used a trusted workstation to port-forward the relay,
then signed in as the canary owner, sent a chat message and restarted the
canary pod to check persistence. The sample `primary → canary` Inbox edge,
Telegram setup, HTTPS gateway, credential and cookie settings, and backup,
recovery, and retention guidance below are retained as historical context;
they are not instructions to recreate or operate the retired stack.

## Historical updates and migration notes

- **Workspace UI only:** [preview and apply signed workspace builds](workspace-updates.md).
- **Development worker code:** [stage and activate an in-place update](worker-updates.md).
- **Legacy dashboard migration:** update workers before the relay, then reload
  the browser. Pause dashboard edits during the mixed-version rollout. Legacy
  relay dashboard rows are not migrated; verify a draft, publish, and rollback
  through the owner UI afterward. Keep the relay PVC for messaging.

These procedures describe the retired deployment and are historical reference
only, not instructions for the stock Infinitary home or for recreating the Pi
stack.

## Debugging inside a pod

The [image](../Dockerfile) includes `git`, `curl`, `wget`, `jq`, `yq`,
`rg`, `mise`, and [RTK](https://github.com/rtk-ai/rtk). Shell commands are
rewritten to their RTK equivalents automatically ([rtk-rewrite.mjs](../src/rtk-rewrite.mjs),
which asks `rtk rewrite`), so the agent writes the plain command rather than
prefixing `rtk`. That applies wherever RTK is available: the pod itself, a
configured workspace target, and a paired runtime whose companion reports RTK
on its poll. Output is compacted as a result; a command that needs byte-exact
output is run verbatim by escaping the binary (`\git diff`). A machine without
RTK, a construct `rtk rewrite` does not handle (`$(...)`, a file redirect), and
an RTK deny rule all leave the command exactly as the agent wrote it.

`/app` is read-only. Keep persistent files under `/data`, including the
agent workspace at `/data/workspace`. `/home/node` and `/tmp` are writable but
ephemeral; installing something under home won't survive a new pod. For a
one-off tool, prefer `mise x <tool>@<version> -- <command>`.

The worker defaults to a 1 GiB memory limit and a 256 MiB `/tmp` volume. An
optional [Chromium sidecar](worker-tools.md#shared-chromium) has a separate
2 GiB limit and profile PVC. See
[workloads.yaml](../archive/pi/helm/manolo/templates/workloads.yaml) for sizing.
