# Deploy Manolo on Kubernetes

The [Helm chart](../deploy/helm/manolo) defaults to a relay and two workers,
`primary` and `canary`. Each uses one replica, a separate PVC, and the
`Recreate` strategy. The chart renders ingress policies, but does not publish
images, create credentials, or add an HTTPRoute. Worker HTTP is reachable from
the relay, and web ingress is closed by default. These policies are not an
egress sandbox.

## Prepare a canary

1. **Pin images.** Use a published digest from the
   [Image job](../.github/workflows/ci.yaml) or build and push the supplied
   [Dockerfile](../Dockerfile) to your registry. Confirm the registry digest
   before setting `relayImage`, `agents.primary.image`, and
   `agents.canary.image` in your values override. The same image supplies both
   entrypoints; you can update the canary independently.
2. **Choose workers.** Set `agents.<id>.fixture: true` for a credentialless
   smoke test. The chart disables relay-write tools for a fixture worker. For a
   real worker, configure its provider and catalog model. See
   [worker-runtime.mjs](../src/worker-runtime.mjs) for API-key provider names
   and environment variables; Pi CLI credentials are not reused. Use a fresh
   canary volume when testing a different base provider/model.
3. **Provision Secrets in a dedicated namespace.** Use the names in
   [values.yaml](../deploy/helm/manolo/values.yaml). The relay Secret carries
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
5. **Render and review.** Start without messaging routes. Render the chart
   before applying it or registering it in Flux:

   ```sh
   helm template manolo deploy/helm/manolo --namespace manolo -f manolo-values.yaml
   ```

## Verify the canary

Port-forward the relay from a trusted workstation:

```sh
kubectl -n manolo port-forward svc/manolo-relay 8080:8080
```

Open `http://localhost:8080` and sign in as the canary owner. Send a chat
message, restart the canary pod, and verify the conversation is still there. If testing the sample
`primary → canary` Inbox edge with real workers, send a note from primary and
confirm it appears for the canary owner. Then follow the
[messaging guide](messaging.md) to add a dedicated Telegram bot and test allowed
and denied senders before adding more accounts.

For shared access, serve the UI over HTTPS. To use an authenticating gateway,
read [gateway sign-in](workspace.md#gateway-sign-in) before allowing its
namespace or pods in `webIngressFrom`. Keep `relayDemoCredentials` off and
leave secure cookies enabled. Plan backups, recovery, and retention before
migrating users; worker PVCs hold conversations, credentials, and Task state.

## Updates

- **Workspace UI only:** [preview and apply signed workspace builds](workspace-updates.md).
- **Development worker code:** [stage and activate an in-place update](worker-updates.md).
- **Legacy dashboard migration:** update workers before the relay, then reload
  the browser. Pause dashboard edits during the mixed-version rollout. Legacy
  relay dashboard rows are not migrated; verify a draft, publish, and rollback
  through the owner UI afterward. Keep the relay PVC for messaging.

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
[workloads.yaml](../deploy/helm/manolo/templates/workloads.yaml) for sizing.
