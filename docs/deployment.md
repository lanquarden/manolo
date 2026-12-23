# Deployment: personal homes in `ai`

The [chart](../helm/manolo/README.md) runs one gateway and one stock Pi Roam installation per person. The active Flux configuration is in `home-ops` at `kubernetes/apps/ai/manolo/`. Keep credentials and the encrypted routing roster out of this public repository. Do not mount archived claims or move historical conversations.

## Build and verify offline

From the Manolo checkout, after the [local setup](roam-results.md):

```sh
mise exec -- npm run check
podman build --target gateway -t localhost/manolo-gateway:check .
podman build --target home -t localhost/manolo-home:check .
CONTAINER_ENGINE=podman bash scripts/check-image.sh localhost/manolo-home:check localhost/manolo-gateway:check
CONTAINER_ENGINE=podman mise exec -- bash scripts/check-release.sh localhost/manolo-home:check
mise exec -- bash scripts/check-provider.sh localhost/manolo-home:check
mise exec -- helm package helm/manolo --destination .check
```

The [smoke test](../scripts/check-image.sh) starts both entry points without a network, using read-only filesystems, temporary writable mounts and a disposable key. It checks private owner sign-in and the gateway health probe. The [Helm tests](../helm/test.sh) exercise two homes and rejection paths, not a live API server.

The [release smoke test](../scripts/check-release.sh) pulls a pinned Distribution image and uses only a disposable local registry, signing keys and home. See [signed capability updates](capabilities.md) for the separate release process. The chart defaults to disabled; the first home follows canary.

After review, [CI](../.github/workflows/ci.yaml) publishes commit-tagged Linux amd64 images on `main` for changed runtime inputs. Use workflow dispatch `images=both` for initial publication or `gateway` or `home` individually. Dispatch `publishChart` for a **new** chart version in `oci://ghcr.io/lanquarden/manolo-roam-charts/manolo`. Verify each pushed digest against the reviewed commit before updating `home-ops`. A local image ID is not a registry digest. Supply pull credentials for private packages. Change only `images.gateway.digest` for a gateway rollout; a home image change replaces the single writer for each personal PVC.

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
