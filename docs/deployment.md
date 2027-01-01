# Deployment: personal homes in `ai`

The [chart](../helm/manolo/README.md) runs one gateway and one stock Pi Roam installation per person. The active Flux configuration is in `home-ops` at `kubernetes/apps/ai/manolo/`. Keep credentials and the encrypted routing roster out of this public repository. Do not mount archived claims or move historical conversations.

## Build and verify offline

From the Manolo checkout, after the [local setup](roam-results.md):

```sh
mise exec -- npm run check
podman build --target gateway -t localhost/manolo-gateway:check .
podman build --target home -t localhost/manolo-home:check .
CONTAINER_ENGINE=podman bash scripts/check-image.sh localhost/manolo-home:check localhost/manolo-gateway:check
CONTAINER_ENGINE=podman mise exec -- bash scripts/check-reaper.sh localhost/manolo-home:check
CONTAINER_ENGINE=podman mise exec -- bash scripts/check-release.sh localhost/manolo-home:check
mise exec -- bash scripts/check-provider.sh localhost/manolo-home:check
mise exec -- helm package helm/manolo --destination .check
```

The [smoke test](../scripts/check-image.sh) starts both entry points without a network, using read-only filesystems, temporary writable mounts and a disposable key. It checks private owner sign-in and the gateway health probe. The [Helm tests](../helm/test.sh) exercise two homes and rejection paths, not a live API server. They check resource labels against the version in `helm/manolo/Chart.yaml`; a version bump needs no test fixture edit.

For an independent [upgrade startup check](../scripts/check-upgrade-startup.sh), build the old and candidate home targets locally from separate reviewed checkouts with distinct tags. Run `bash scripts/check-upgrade-startup.sh localhost/manolo-home:old localhost/manolo-home:check` with rootless Podman. The trial uses two distinct local image IDs, no network or automatic restarts, and a fresh disposable volume. It stops the old home before starting the candidate, checks a retained marker and requires ten more successful one-second readiness samples before clean shutdown. This tests startup, not long-term stability, signed capability updates or model availability.

The [PID 1 check](../scripts/check-reaper.sh) verifies both chart modes inherit the image command, then runs the real home without `--init` against a disposable volume. It checks adopted children, signal handling, failure status and state across replacements. Use chart 0.6.1 and the matching home image together. Compare rendered pod templates before approval: moving from 0.5.1 also picks up 0.6.0's optional admin Secret references, including a **gateway restart** even without a gateway image change. Stop for separate review if the gateway template changes. A shared Dockerfile change selects home, gateway and WhatsApp image publication on main, not deployment.

The [release smoke test](../scripts/check-release.sh) pulls a pinned Distribution image and uses only a disposable local registry, signing keys and home. See [signed capability updates](capabilities.md) for the separate release process. The chart defaults to disabled; the first home follows canary.

After review, [CI](../.github/workflows/ci.yaml) publishes commit-tagged Linux amd64 images on `main` for changed runtime inputs. The [gateway file list](../scripts/gateway-files.txt) is both the exact image smoke-test allowlist and the gateway-specific publication filter. Keep it sorted. Editing the list also selects the gateway so deletions are covered. Use workflow dispatch `images=both` for initial publication or `gateway` or `home` individually. Dispatch `publishChart` for a **new** chart version in `oci://ghcr.io/lanquarden/manolo-roam-charts/manolo`. Verify each pushed digest against the reviewed commit before updating `home-ops`. A local image ID is not a registry digest. Supply pull credentials for private packages. Change only `images.gateway.digest` for a gateway rollout; a home image change replaces the single writer for each personal PVC.

### What the required CI check proves

The required `check` job accepts both independent [validation lanes](../.github/workflows/_validation.yaml): host tests and offline runtime image tests. Both check out the exact Actions integration SHA. The host job fetches full Git history because the personal DM and feedback upgrade tests load fixtures from pinned historical commits; the image job needs only the integration snapshot. The host job caches npm downloads, not installed dependencies or test results; each lockfile still gets a clean install. The image job keeps all builds and image smoke tests together. Publication still builds the selected images separately from the reviewed main commit.

Pull requests and manual dispatches always run both lanes. On a protected `main` single-commit squash push, CI can reuse a successful first PR attempt from this repository only if GitHub's [run data and Git objects](../scripts/ci-integration.mjs) bind it to the same integration: the synthetic merge's parents match the previous `main` and merged PR head in order, and its tree equals the pushed commit's tree. The caller, local reusable workflow, reuse policy and suite-selection files must be unchanged from the previous main commit. The same attempt must contain the exact expected jobs and successful required steps. The decision job runs policy from the previous protected main commit with read-only access. It never uses PR artifacts, caches, or reported pass results as proof. Missing, stale or ambiguous evidence, including a verifier step error, the first adoption push or a policy change, runs both lanes instead. CI rechecks the run listing, run and attempt, PR association and protected tip before accepting evidence. A failed or cancelled evidence job is different from a verifier step miss: it cannot authorize reuse, and `check` cannot authorize publication even if both validation lanes pass.

Publication selection still compares the actual push endpoints, regardless of validation reuse. The [classifier](../scripts/ci-changes.mjs) handles deletions and both sides of renames; it does not select what gets tested. A failed gate does not publish. See the [CI policy tests](../scripts/ci.test.mjs) for synthetic coverage; before relying on reuse, verify the expected run, attempt, local workflow reference, jobs and named steps against a real PR run using the new workflow.

## Operator handoff

To obtain the Google `sub` without copying a token, open `https://manolo.lanquarden.com/__manolo/identity` after the OIDC route is ready. This endpoint verifies the Google token and returns only the caller's own subject, even before enrollment. It cannot issue a home session. Confirm the person's identity privately before adding the subject; keep it out of public issues and Git.

1. Follow `kubernetes/apps/ai/manolo/README.md` for the live Secret sources, image pins and HelmRelease. Review every merge as a deployment. Verify the chart and image digests before activating any new installation.
2. The first rollout uses the existing Google OAuth web client registered for `https://manolo.lanquarden.com/oauth2/callback`. Prefer a dedicated client for new installations. Configure the same client ID for Envoy and the Manolo gateway. Only Envoy needs the Google client secret. Require HTTPS, preserve Host, Origin, native Authorization and WebSocket subprotocols, and forward the raw Google ID token as `x-envoy-oidc-id-token`. Keep tokens, query strings, cookies and subprotocols out of logs. Envoy handles `/oauth2/logout`.
3. For each person choose a stable, opaque home ID and a fresh random home key (e.g. 32 random bytes encoded as hex). Follow the [Secret contract](../helm/manolo/README.md#secret-contract-provisioned-outside-this-chart). Use the verified Google `sub` as a string, not an email address. Check the Service and key match that person's home and no one else's. No entry means no access. Each admitted person is the **owner** of that home.
4. Check the hostname is free on `envoy-internal`, DNS and certificate cover it, the Gateway permits routes from `ai`, and the CNI enforces the rendered NetworkPolicies. Confirm the storage class, backup plan and capacity. Retain one writer per PVC. For automatic model setup, configure each home's `modelProxy` with its own inference Secret and ordered model IDs. Optionally set `homes[].ownerName` (for example `Pepijn`) to seed the owner's Pi display name; it is applied only while Pi still has its default machine-derived name, so a later owner rename is preserved. The [provider check](../scripts/check-provider.sh) verifies a stock session uses the first model and the projected key against a mock endpoint. For the optional [Jev classifier](capabilities.md#jev-classifier), grant the separate capability instead of listing it as a chat model. Owners can still add providers. The chart leaves agent egress unrestricted, including LAN and internet access. Destination controls still apply: the shared model proxy must admit these pods and requires per-user credentials.
5. Render both Kustomizations from `home-ops` with `kustomize build kubernetes/apps/ai` and `kustomize build kubernetes/apps/ai/manolo/app`. Render the **published** chart with the reviewed HelmRelease values. Unsuspend only by an approved GitOps change. Never point a raw Roam Service at the ingress.

## GitHub and extra tools

Set the [per-home Git identity](../helm/manolo/README.md#git-identity-and-personal-tools) in private deployment values. In that home's **private terminal**, not a model prompt, run:

```sh
gh auth login --hostname github.com --git-protocol https --web
gh api user --jq .login
```

Approve only the dedicated agent account and check the returned login before running `gh auth setup-git --hostname github.com`. Verify repository access separately before the first push. Never paste device codes or tokens into chat. On a headless pod without a keyring, `gh` stores credentials in the home PVC under `~/.config/gh`. Code running as that owner can use them. Do not copy an operator login, use a registry pull secret or expose signing credentials. Revoke the grant at GitHub when retiring the account.

For example, `mise use -g jq@1.8.1` installs a tool into this home only. Configuration, tools and shims under `~/.config/mise` and `~/.local/share/mise` survive pod replacement. Shims follow system tools on `PATH`; use `mise exec -- <command>` to override an existing binary in a trusted project. Review tool sources and project configuration before trusting them.

## Acceptance and rollback

- Verify ExternalSecret sync, the digest actually running, healthy Deployment replicas and bound claims, HTTPRoute acceptance and SecurityPolicy status. Verify gateway access to Google JWKS, home-to-home denial and no direct home access except from the gateway.
- Using separate browser profiles, verify denial for an unlisted account. For two listed people verify Google → personal composer without pairing, the Owner role, different private data, native sign-out, session renewal beyond one hour and reconnect after a home replacement. Test a private prompt only with authorized provider credentials. See the [single-origin limits](roam-architecture.md#what-full-access-means).
- Routing keys and allowlists are environment variables. After changing a Secret, restart all affected workloads through the approved rollout. To revoke access, remove the subject, restart **all** gateway replicas and verify open sockets close. Revoke independent provider or workstation grants separately. A browser already displaying data cannot unsee it.
- If identity separation fails, withdraw the route first and terminate active gateway connections. Suspending Flux does not remove existing resources. Restore reviewed image and chart digests only if compatible with stored state. For incompatible changes stop the writer, restore into a fresh claim, verify the owner and contents privately, then reopen traffic. Do not remove the original volume or assume an interrupted action is safe to repeat.

## Family overview

Bookmark `/__manolo/admin` on the existing Google-protected origin, or select **Administration** in the Manolo app (0.8.1+). The link is a presentation hint, not authorization. The default origin always signs each person into their assigned home. The dashboard is read-only. Optional **Open as admin** links open a distinct, privileged context in another tab, never an iframe.

Disabled by default. After independent private verification, set the optional `admin-subject` key in the gateway Secret to **one** enrolled platform administrator's Google `sub` (exact string, no newline). Never use email, a display name or a Roam owner role. Optionally add a unique, non-sensitive `label` to each `homes.json` entry (1–40 ASCII letters, digits, spaces, `_` or `-`, starting alphanumeric); otherwise cards follow roster order. Remove the key and restart all gateway replicas to revoke. Do not mix identities in a browser profile; the existing single-origin limitations apply.

Requires the updated gateway and chart 0.6.0 (or equivalent environment mapping), normal OIDC header sanitization and existing gateway-to-home network access. No Kubernetes API access, extra route, volume mount or provider key. Older homes still support listener readiness; roll out the reviewed home image separately for version and updater metadata. Test the admin and a regular account in separate profiles after an approved rollout. A 403 for an enrolled non-admin is expected.

- Health is the private proxy's TCP readiness check, not model availability. A failed probe is distinct from a reported not-ready listener.
- The keyed home metrics route reports stock Roam version and, when available, known managed component versions and last update success/failure from the in-memory updater receipt. This is home-reported, not attested. Disabled updates, unknown components, timeouts and incompatible responses can leave fields unavailable. No raw diagnostics, transcripts or owner session is requested.
- Usage and errors count ordinary proxied HTTP responses and 5xx responses since this gateway process started. Not aggregated across replicas; not prompt, token, WebSocket or cost accounting. No private model records are consulted.

## Optional co-owner launch

**This gives full native Pi ownership, not read-only support.** Owners can access private data, files, tools and credentials, change permissions and install code. Enable only on individually approved homes whose owners trust the administrator. It grants no cluster RBAC. No live membership, routing or Secret changes are made by this chart alone.

1. Configure the [overview](#family-overview). For each consenting target (not the administrator's personal home), add a unique, opaque `adminId` to its gateway roster entry, e.g. `garden`. Use 2–32 lowercase DNS label characters starting with a letter, ending alphanumeric. Never reuse IDs. The gateway derives `https://garden.admin.manolo.lanquarden.com/` from that ID and the existing public origin, not from a redirect parameter.
2. Separately provision DNS, TLS, explicit HTTPRoute and Envoy OIDC coverage **to the same gateway** for each exact hostname, including callback registration and logout. The chart serves only the normal host by default. Require the same audience and header sanitization, host-only cookies, WebSocket upgrades and no direct home ingress. Use a dedicated browser profile; never share parent-domain authentication cookies. Test host and origin checks before enabling links. Do not frame the private Service.
3. Set the target home's optional Secret `admin-binding` to the lowercase hex output of `adminBinding(targetEntry, verifiedAdminSubject)` from `gateway/server.mjs` in trusted private provisioning. This is HMAC-SHA256 keyed by that home's printable key over UTF-8 `JSON.stringify(['manolo-admin-v1', targetEntry.subject, verifiedAdminSubject, targetEntry.adminId])`. Keep inputs and output out of source, logs and command lines. Changing the subject, key or ID requires reenrollment. Restart affected workloads after Secret changes. Include `manolo.admin: [co-owner-sign-in]` in the target's [explicit signed grant set](capabilities.md), retaining all other intended grants. The bridge requires the new home runtime too.
4. First **Open as admin** on the overview creates a roleless native person and refuses sign-in. The resident owner must independently verify the new person in People against the enrollment (initial name `Manolo admin ` plus the first 12 binding characters; verify the new row and ID privately, not a display name alone, stop on ambiguity), then explicitly choose **Make owner**. Retry in the new tab. Verify the distinct person and `[Admin]` tab title, that `/` on the normal host still opens the caller's own home, and that an ordinary person cannot access either admin page. Missing bridge, wrong binding or missing ownership never falls back to machine-owner login.
5. Revoke in both layers: remove the destination from admin routing and restart every gateway replica to end tunnels, remove the additional owner flag in Pi and remove that person to end their native sign-ins and residual roles. Withdraw the binding and capability. Merely demoting removes owner powers but need not end a native sign-in. Merely signing out of one origin does not clear others. Test revocation on existing sockets and fresh visits; rotate any independent credentials as needed.
