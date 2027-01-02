# Signed capability updates

The first home in `ai` follows the signed canary channel. Once a home runs the updater-enabled image and has its mounts, changing a plugin or skill does not require a new container, Helm change or pod replacement. The gateway, Roam, updater and external services still need ordinary runtime releases. The [offline updater trial](../updates/interface.md) is a different fixture, not the production control plane.

## Experimental 1.12 runtime rehearsal

The publisher requires an explicit **`transitionFrom`** workflow input to move a channel from 1.11.0 to 1.12.0. Use the reviewed immutable release digest of that channel's current head, not an image or component digest. Use `workflow_dispatch` on `main`. An automatic push against a 1.11.0 head fails before writing any component or release tag. Only a missing channel manifest permits bootstrap without a predecessor; a timeout or denied read fails closed. The publisher checks the previous signature under the same channel key, exact digest, every member's 1.11.0 host, API 1 and storage 1, and increasing sequence. It signs that predecessor digest into the new 1.12.0 release. Stable needs its **own** predecessor plus the tested new `canaryDigest`. Keep one writer per channel: a registry tag update is not a compare-and-swap. The publisher rechecks the head before both release writes. A concurrent change or failure after staging begins may still leave unreferenced tags; never reuse a version for different bytes. The separate image job is not gated by capability publication.

This path only verifies publisher history. A home still refuses a signed 1.11.0 release on the new host even if only an unselected member is incompatible. Do not delete the channel or assume a previous-host rollback works. An operator-reviewed transition and recovery plan is required before publication or rollout.

The standalone pair uses stock Kurowire 0.18.0. Collecting its sources plus the managed extensions as before yields 535 files, over the 512-file limit. The **experimental** `manolo.kurowire` 0.16.5 candidate bundles private dialog and sheet code before signing (507 files); it is not the previous signed selection. Shared contexts and CSS stay separate. Each catalog version changes because `requiresRoam` is signed. The [scoped audit trials](../assistant/kurowire/auditor.md) remain disabled by default. Metadata, aggregate and excerpt helpers are packaged together in the existing audit module. The 0.16.4 candidate also adds four files for the default-off [proactive Lead inbox trial](../assistant/kurowire/lead-inbox.md). The 0.16.5 candidate keeps the same file budget and adds [optional exact-ticket status inspection](../assistant/kurowire/README.md#delegated-status-notices-since-managed-030) on already enabled routes. Investigations still require separate owner consent. No change to capability grants, release verification or release API/storage versions. Existing receipt table definitions are unchanged; see [receipt compatibility and retention](../assistant/kurowire/auditor.md#receipt-compatibility-and-retention) before changing versions.

**Before replacing an image**, inventory each home's installed selection and updater mode. Keep any disabled home with retained 1.11 components on the compatible 1.11 runtime. Do not start this candidate there: it would exit before discovery and leave that home unavailable. If an image change affects multiple homes together, hold it for the group until each has a reviewed path. A separate approved operation on the compatible host can remove managed capabilities or enable the updater; this candidate does neither automatically. Disabled startup checks matching local hashes, descriptors and host compatibility only, not signer authentication. It does not read keys, contact the registry or launch the updater. No managed selection means no transition.

Enabled startup checks retained managed files against the receipt and verifies the cached signed release with mounted keys and current grants. For the host transition, keep the same channel and exact component selection, and ensure the new signed combination is available first. A stale pin, unavailable registry, changed grants, incompatible release or mismatched files can prevent startup; address these separately before rollout. Before stock discovery the installer journals the previous selection and stages only verified compatible artifacts. Loaded versions, files and plugin probes must pass before committing the new receipt and serving the proxy. The journal protects managed code, **not application data** written during discovery. Operator backups and quiescence remain necessary. This does not isolate a home owner from their own files or unmanaged plugins.

Reproduce in a clean checkout with `.check/base` absent, after the [trial setup](roam-results.md):

```sh
mkdir -p .check/base
git archive 6c6471b1a7f68e41ad39796e0c68a8d909a05379 | tar -x -C .check/base
mise exec -- npm ci --prefix .check/base --ignore-scripts
mise exec -- node --test updates/controller.test.mjs
mise exec -- node scripts/check-grid-retention.mjs
mise exec -- node scripts/check-runtime-upgrade.mjs
```

The grid rehearsal reopens synthetic owner/project/grid settings with the next stock or managed pair. The runtime rehearsal installs real baseline selections with temporary signing keys and loopback OCI, restarts each home with updates disabled and enabled, checks old-channel refusal, then checks the same-channel forward transition, loaded versions, file hashes, plugin health and another restart. This is not a migration of a live repository or proof of arbitrary retained data compatibility.

## What ships together

Each OCI read has one 30-second budget, including authentication and redirects. If a validated manifest’s layer returns HTTP 404, the publisher and Home retry that immutable blob GET at the registry after 0.5 and 1.5 seconds, not the tag lookup or any write. Persistent missing layers fail verification; they never authorize tag reuse. A migration can require several reads, so this is not a startup deadline.

The [catalog and publisher](../updates/scripts/publish.mjs) build one OCI artifact per component. Change a plugin's `plugin.json` version, or a skill's catalog version, whenever its bytes or metadata change. Existing version tags may only be reused for identical content. The publisher reads back the artifacts and signs an ordered list of their immutable digests, versions, permissions, compatibility and source commit. A home follows **one signed combination**, not independent floating plugin tags.

| Component | Required grants | Purpose |
| --- | --- | --- |
| `manolo.home` | `checkpoints` | Home app and checkpoint actions. Starts unconfigured; project files live under `~/manolo/project`. |
| `manolo-updates` | `update-request` | [Agent instructions](../updates/skills/manolo-updates/SKILL.md) for branch tests, the local update CLI, CI publication and fleet verification. |
| `manolo.decisions` | `classify` | [Jev classifier](#jev-classifier), opt-in per home. |
| `manolo.household` | `household`, `calendar` | Opt-in trial only. Needs a separately running [Household service](../household/interface.md) and a private `~/manolo/household.json` membership. No service or membership is provisioned here. |
| `manolo.assistant` | `assistant` | [Manolo assistant](../assistant/README.md) app: conversations, reminders, task supervision, feedback and the Home tile beside Coding. Opt-in per home. |
| `manolo.kurowire` | `assistant`, `orchestration` | [Opt-in Kurowire edition](../assistant/kurowire/README.md) with one Today Orbit. Replaces, never accompanies, `manolo.assistant`. |
| `manolo.admin` | `co-owner-sign-in` | Optional [named co-owner sign-in](deployment.md#optional-co-owner-launch) on a target home. Does not grant ownership. |

Plugin artifacts can include UI, tools and workflow logic. Only plugin and skill formats are supported, not arbitrary package installers. The [verifier](../updates/release.mjs) requires an exact stock Roam version, API 1 and storage 1. Treat a host upgrade or migration as a managed rollout with backups and compatibility checks. A successful code rollback cannot undo a booking or migrate data back.

## Set up release authority

1. Protect `main` and review changes to the workflow, catalog, publisher and plugin code. Create separate Ed25519 pairs outside the cluster. In GitHub Environments `manolo-canary` and `manolo-stable` restrict deployments to `main` and store a **different** PKCS#8 PEM `MANOLO_SIGNING_KEY` secret in each. Require human reviewers for `manolo-stable`. Do not define a repository-wide signing secret. Give the workflow package access to `ghcr.io/lanquarden/manolo-capabilities`.
2. Set `MANOLO_CANARY_PUBLIC_KEY` to the canary SPKI PEM in the stable environment. Provision the two public PEMs as `canary.pem` and `stable.pem` in the `ai` Secret `manolo-release-keys`. Never mount a signing or publishing credential. Prefer anonymous pulls. If private, use a dedicated **pull-only** account limited to this package, with `username` and `password` in `updates.registrySecret`. Every home owner can read that mount.
3. Set repository variable `MANOLO_RELEASES_ENABLED=true` only when ready. Dispatch [Manolo CI](../.github/workflows/ci.yaml) on `main` with `release=canary` for the first release. Subsequent reviewed catalog, plugin or skill changes on `main` trigger canary publication after checks. Each channel uses the workflow run number as a monotonically increasing sequence. Keep one publishing workflow and retain numbered release tags and their artifacts for pins and recovery.
4. Exercise a disposable canary home. Record the **release digest** from the workflow summary and `manolo-update status`, not an image digest, plugin digest or tag. Test the actual changed behavior, including open browser sessions and existing data. To promote, dispatch `release=stable` with `canaryDigest=sha256:…` and review the exact digest before approval. Promotion verifies the canary signature and each artifact, then signs the same combination with the stable key. It never follows the moving canary tag or rebuilds those artifacts.
5. For key rotation, pause publication and use a newly provisioned capability repository for the new keys: the publisher verifies the existing head with its signing key and will refuse an in-place key switch. Update the reviewed workflow repository, retain increasing sequences, publish and test both channels, then coordinate the new public keys, repository and replacement pins in a managed rollout. Keep old material for recovery unless compromised. Cached releases signed with retired keys cannot be selected for rollback under new keys.

## Configure a home

See the [chart example and Secret mounts](../helm/manolo/README.md#capability-updates-home-pods-only). Enabling `updates.enabled` or changing the repository, interval or mount names changes the home pod template. After that, changing `homes[].updates` updates only the projected policy ConfigMap. Allow time for projection and the next poll (300 seconds by default). Each home can follow `canary`, `stable` (default), or `pinned` with an exact signed release digest from either channel.

Omitting `grants` selects Home and the update skill. An explicit mapping replaces those defaults. New components are opt-in. For example, adding the Manolo app beside them is `manolo.assistant: [assistant]`; it takes stock Home's one plugin tile slot, while Show me around remains under a new session's composer. Extra permissions for an enabled component or a missing component block the whole selection. Use `grants: {}` with a reachable, trusted release to remove managed components, verify removal and only then disable polling if desired. Neither disabling the updater nor withdrawing a grant instantly revokes running code.

These grants constrain **managed installations**, not execution inside a fully owned Roam home. The owner and their agent share the PVC, local socket and process trust boundary. A skill is guidance, not an access control. Owners can modify their own files. They have no signing credentials, other owners' volumes or ability through this interface to promote releases.

### Usage host prerequisite

The home image can prepare an explicitly reviewed `manolo.usage` component, but the current catalog does not publish it and no default or existing grant selects it. Host support alone downloads and installs nothing. A separate reviewed artifact, catalog and signed release must precede any policy change.

The only policy selector is exactly `manolo.usage: [usage-read-v1]`. Policy validation rejects raw scopes and extra permissions, and rejects selecting it alongside `manolo.assistant`. Only this controller translates the versioned selector to the signed capability `usage-read`; an older controller treats the selector as unsatisfied rather than treating it as `usage-read`. A policy without the selector keeps the existing selection, update and rollback behavior. The runtime passes `MANOLO_USAGE_CONTROLLER=1` to stock Roam as a compatibility marker, not as a grant; a retained Usage installation fails startup if the updater is disabled or does not pass the matching protocol. The plugin still owns its own marker check and data authorization.

After an approved signed release is available, use a pin to preflight without installing: `manolo-update usage-check` reports `add` or `remove` only when the active digest and installed bytes match the pinned candidate. Adding the selector while running uses the ordinary signed `apply`; policy and keys are rechecked after the health probe before committing. Removing a selector is never hot-applied: the running controller refuses `check`, `apply` and `rollback` while Usage remains installed without its grant. Stop the home, remove the selector while keeping the pin, and restart. Startup moves Usage out before plugin discovery, verifies retained files, health and the policy snapshot, and only then commits the smaller receipt; interrupted removal resumes forward without replaying the old plugin. After it commits, normal releases and rollback remain available. This host prerequisite neither schedules collection nor creates unattended authority.

## Jev classifier

`opencode-go/jev-1.16` is a classifier, **not a chat model**. Keep it out of `modelProxy.models`, including the default slot. In pinned Roam 1.12.0 the compatible provider has no typed catalog or classifier transport; `models.json` only describes chat models. [Decisions](../decisions/plugin/worker.ts) contributes a separate code-mode tool without replacing a provider or expanding its catalog. It does not appear in the stock model picker or `pi.model-tools` list. Its calls do not use Roam's chat usage accounting.

1. Configure the [per-home model proxy](../helm/manolo/README.md) with at least one chat model. Independently allow **only the intended home's key** to call Jev through `POST /v1/decisions` at the proxy. The proxy enforces authorization and billing limits; plugin selection alone is not a security boundary.
2. Wait until the home's selected signed release includes `manolo.decisions`. Earlier releases cannot satisfy its grant and would block the update. Add it to the home's `updates.grants`, keeping all other desired components. For the default selection plus Decisions:

   ```yaml
   grants:
     manolo.home: [checkpoints]
     manolo-updates: [update-request]
     manolo.decisions: [classify]
   ```

3. Verify `manolo-update status` and open a session with code mode and Use of the administrator's `manolo-model-proxy`. The worker checks this grant at call time, rereads `/etc/manolo-model/api-key` and sends only the supplied JSON state and questions to the fixed in-cluster endpoint. No redirects, retries or automatic replay. To revoke access, deny the model at the proxy and remove the component grant.

Example code-mode call (sends data for inference; use non-sensitive inputs):

```js
return await tools.manolo__decisions__classify({
  state: { subject: 'Meeting moved to Tuesday' },
  questions: {
    topic: { type: 'choice', instructions: 'Pick the topic', criteria: { calendar: 'Scheduling', other: 'Anything else' } },
    urgency: { type: 'score', instructions: 'Rate urgency', criteria: ['Low', 'Medium', 'High'] },
    changed: { type: 'bool', instructions: 'Schedule changed?', criteria: { true: 'Rescheduled', false: 'Unchanged' } }
  }
});
```

The result maps question IDs to a choice with probabilities and confidence, an expected zero-based level with confidence, or the probability of true. A refusal, incomplete response or provider failure rejects the call. Classification is advisory, never approval for an action. JSON objects only; no image input.

The [offline provider check](../scripts/check-provider.sh) loads the plugin in a disposable home and exercises the stock catalog and classifier together against a mock. Run `DECISIONS_ONLY=1 mise exec -- bash scripts/check-provider.sh localhost/manolo-home:check` to skip the unrelated shell and Git identity exercise. The updater health probe checks only the codec, without reading a key or calling a model.

## Operate and recover

Run in the personal home, not on a connected workstation:

```sh
manolo-update status     # current receipt, versions, previous release and last outcome
manolo-update check      # verify the configured candidate, without installing
manolo-update apply      # request an immediate update on this home only
manolo-update rollback   # restore the previous permitted local set, even offline
```

The CLI accepts no registry, channel, path or home argument. The [controller](../updates/controller.mjs) serializes requests on `~/manolo/updates/control.sock` and runs at startup and on a timer. It verifies signatures, channel sequence, OCI and file digests, and grants. Unselected artifacts are not downloaded. If the registry is down compatible installed files remain available on the same host when the local checks above pass. A pin allows an intentional older release without resetting the normal channel's watermark.

The [installer](../updates/install.mjs) stages under `~/manolo/install`, rejects unmanaged destination collisions, swaps managed trees, runs stock `apply` and checks installed bytes, loaded plugin versions and loopback functional probes. Home exercises the empty-project response; Household requires a successful authorized read. Skill files use stock home discovery; existing conversations need not refresh their prompt immediately. Probes do not certify every UI path or external side effect.

- A failed activation restores the prior trees and reapplies them. Automatic retries of the same failed selection stop; after investigating, request `apply` or publish a fix. If restoration itself fails, stop and investigate the home. A pending journal is restored before Roam starts on the next boot.
- Active release identity, files, previous set and channel watermarks share one atomic receipt at `~/manolo/install/state.json`. Protect and back up the entire PVC. Do not edit the journal by hand.
- Explicit rollback requires a previous selection signed for the current channel and permitted by current grants. It is unavailable when pinned. It quarantines the displaced digest and consumes the rollback slot. Publish a new signed release to resume normal advancement; to revert a whole channel, promote a known-good canary digest with a **newer** sequence.

Run the [offline checks](deployment.md#build-and-verify-offline) before handoff. The [controller test](../updates/controller.test.mjs) uses disposable keys, a real Roam process and Chromium; the [image test](../scripts/check-release.sh) uses a local Distribution registry. Neither exercises live GHCR permissions, GitHub Environment protections, kubelet projection or a production identity.
