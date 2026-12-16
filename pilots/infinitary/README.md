# Infinitary Phase 1: runtime pilot

**Draft decision record for [Manolo #207](https://github.com/lanquarden/manolo/issues/207). Keep the current runtime.** The pilot tests a stock Infinitary home (the instance that owns the first mate and its record). It ships nothing in Manolo and does not authorize cutover, a fork, changes to live deployments or routes, or access to personal accounts, volumes or real credentials. Use only a disposable home, synthetic inputs, a scratch project and private pilot networking. Do not expose the home publicly.

## Release and checks

Use [Infinitary v0.8.20-alpha.208](https://github.com/infinitary-labs/infinitary-apps/releases/tag/v0.8.20-alpha.208), commit `5f54890380fffedef297b62dfbb40e4afe1584d1`, not the moving downloads page or the nearby source revision linked in the issue. `git rev-parse HEAD` in the upstream checkout matched the GitHub tag ref. `gh release view v0.8.20-alpha.208 -R infinitary-labs/infinitary-apps --json assets` advertised the Linux amd64 `.deb` digest below; `sha256sum` on the downloaded bytes matched it. Reproduce in a disposable download directory using public release assets:

```bash
repo=infinitary-labs/infinitary-apps
tag=v0.8.20-alpha.208
asset=infinitary-0.8.20-alpha.208-linux-amd64.deb
gh api "repos/$repo/git/ref/tags/$tag" --jq .object.sha
gh release download "$tag" -R "$repo" -p "$asset"
printf '%s  %s\n' 7a3f3082dbc96fdfaad25173a700bef338536b0908671ea649de966592e62f74 "$asset" | sha256sum -c -
```

| #207 check | Observed | Still required |
| --- | --- | --- |
| 1. Unattended Kubernetes home | **Partial:** networkless Linux containers booted windowless and reached readiness after both clean and forced replacement on the same idle state. | Actual disposable pod and volume; interrupt work and restart with a decision pending. Compare the work, decision and side effects before and after each restart. |
| 2. Existing inference proxy | **Blocked:** stock configuration path verified in source, no request to the existing proxy. | An approved isolated route and test-only proxy access, both outside this run. Prove a quick answer, delegated task, served models and restart persistence. |
| 3. Native desktop and phone | **Not run:** distribution and prerequisites checked for Windows, Linux, Android and iPhone. | [Pair, reconnect and revoke](devices.md#check-3-pair-restart-revoke) on real disposable clients. Report each platform separately. |
| 4. Paired workstation executes | **Not run:** a windowless Linux home is not a paired workstation. | [Place work, disconnect and rejoin](devices.md#check-4-place-work-disconnect-rejoin) with a separate worker, controller and scratch origin. |
| 5. Manolo conversation and card bridge | **Partial:** five [adapter fixture tests](bridge.md#what-the-boundary-proves-and-does-not-prove) passed; stock-home AXI refusal observed with the command off. | Run the [bridge procedure](bridge.md#run) on a disposable serving home with a native client; exercise the lost acknowledgement and reconnect without replaying the action. |

## Start and restart

The [pinned `run` guide](https://github.com/infinitary-labs/infinitary-apps/blob/5f54890380fffedef297b62dfbb40e4afe1584d1/docs/run.md) describes the same Electron app running without a window. Linux needs Git and Xvfb; it does not need a logged-in desktop for core startup. Use one process and an unprivileged user with a writable persistent home. Install the verified `.deb` in a disposable Debian-family environment (e.g. `apt install ./infinitary-0.8.20-alpha.208-linux-amd64.deb` in a disposable Ubuntu guest), never on a personal host. Keep dependencies in the image; keep the disposable state outside the image. `run --settings` supplies program paths, not model credentials.

1. In the isolated runtime, as the pilot user, write `printf '%s\n' '{"path":["/usr/bin","/bin"]}' > "$HOME/boot-settings.json"`. With no desktop `DISPLAY`, start `infinitary run --settings "$HOME/boot-settings.json"`. Read the current process's startup log and run `infinitary status --json` from the same user and PID namespace; require `running:true` and Linux `environment.display:"own"`. This shows startup, not serving readiness. Do not use a persisted marker or a different pod's status as a readiness probe.
2. Send SIGTERM to the supervised process; require exit 0. Start a fresh container/pod against the same pilot state and require a new startup log and live in-container status. In a separate trial, force termination and check what the new run actually recovers. Never infer that work resumed from process status.
3. Once a synthetic provider and scratch project are available, repeat while a bounded task is underway and again while an identifiable decision is pending. Preserve the task/card IDs, card version, pre/post status and a harmless scratch effect count. Record whether the same work continues, waits for input, repeats an effect or needs a person. Keep normal shutdown and forced termination results separate.

**Local evidence only.** A rootless Debian container used the unmodified `.deb` payload and launcher. Bare startup failed the Chromium sandbox check (exit 133); with `--no-sandbox` **before** the verb, the networkless container reached windowless startup. `bash verify.sh localhost/pilot207-axi` observed three idle boots with `status --json` reporting `running:true`, `display:own`: initial boot, replacement after SIGTERM (exit 0), and replacement after SIGKILL (exit 137). All three used the same mounted state and database inode. After SIGKILL, a separate one-shot container's PID 1 falsely satisfied the old marker; a current-run startup log and in-container status, not that probe, verified replacement. The sandbox override was offline only. These observations do not test Kubernetes, volume integrity, serving readiness or recovery of work or decisions.

**Operator setup.** The stock `infinitary-axi --help` returned `NO_CHANNEL` with no home. With a fresh home running, `--help` and `task list --json` both exited 1 with `REFUSED`: **Infinitary command** was off by default. A disposable GUI reached app-ready, but no one enabled the switch or verified a successful stock AXI call in that run. Use the supported GUI setting once in the same disposable profile; do not bypass it. For the private Kubernetes procedure, operators can consult `pilots/infinitary-207/README.md` in their home-ops checkout.

## Proxy runbook (not executed against the existing proxy)

[Custom API setup and checks](https://github.com/infinitary-labs/infinitary-apps/blob/5f54890380fffedef297b62dfbb40e4afe1584d1/docs/custom-api.md#setup-models-and-selection) is a stock path. Manolo also uses Chat Completions for proxy models. A separate disposable namespace does not automatically have proxy access. Stop here for the existing proxy: approved private reach and scoped test-only access have not been established; borrowing a key or changing a live policy, rollout or deployment is out of scope. Use a disposable synthetic endpoint with no key or a fake value to exercise the steps locally; label those results fixture-only.

1. In the pilot profile open **Settings → Intelligence → Add account → Custom API**. Use the approved private base URL (include `/v1` for the proxy) and **Chat Completions**, not Responses or Messages. Prefer HTTPS; any plain-HTTP approval is for the isolated fixture only. This setup needs a person using the window or a supported controlling desktop; windowless core startup does not configure a serving model.
2. **Fetch from server** or add the model by exact ID. Enter independently verified positive context and output limits if discovery omits them; never guess. **Save** approves the destination and checks synthetic text and tool-call replay. Record check failure separately from route or discovery failure. Select the checked model for the **first mate**, and place it separately for **crew** on the Models board; a checked but unselected model cannot establish either path.
3. Ask a small direct question. Then register a disposable local Git project and delegate a bounded file edit or check, with no push. Keep the reply, Task result and local file/check evidence. [Usage](https://github.com/infinitary-labs/infinitary-apps/blob/5f54890380fffedef297b62dfbb40e4afe1584d1/docs/usage.md) identifies the connection and **requested** model; confirm the **served** model separately with operator-approved, redacted proxy-side evidence. Aggregate counters alone cannot attribute a request amid concurrent traffic.
4. Restart only the home against its original state. Check that the connection, first-mate model and crew placement remain; repeat both runs and compare requested and served models. If a person has to recheck or reselect, record it as intervention. Never include a key, credential file or enrollment link in results.

## Bridge

The [bridge runbook](bridge.md) exercises the stock captain command alongside one disposable home, under the same account and on loopback. It does not create a Manolo route or narrow the captain's authority. Under wire contract `16.0.0`, `inf:converse` returns only `{ok:true}`. The adapter journals attempts and searches a bounded set of native rounds for tagged text and origin; it never resends an uncertain attempt. Neither transport replay nor event deduplication establishes turn delivery, and a missing match is not proof of non-delivery.

The adapter checks the displayed offer and lifecycle before pressing, then sends both with the action. Only certain upstream decision kinds enforce that binding atomically. The pinned `inf:cards:past` read-back has no lifecycle ID or offer ID: it can show an ending but cannot attribute it to the offered version or prove this attempt caused it. A button acknowledgement is not an effect receipt.

`node --test test/infinitary-bridge.test.mjs` passed five tests against AXI JSON fixtures and a real disk journal, including lost acknowledgement, bounded read-back, ambiguous matches and refusal to replay uncertain sends or card actions. This does not verify a reply from the stock home, continuation in a native client, or a stock card action.

## Adoption gate

[#97](https://github.com/lanquarden/manolo/issues/97) remains the comparison baseline, not a feature-parity checklist. A stock home could replace execution machinery; it does not by itself replace Manolo's identity links, audience checks, or distinction between a shared item and access to a private trace. Before adoption, identify what happens to three guarantees: (1) recovery reconciles an exact execution/submission and does not blindly repeat effects, (2) only an authorized answer to an exact offer counts, with evidence that can settle retries, and (3) verified outputs and exact commit/base reviews gate deterministic progression without a model call. The [Board migration gates](../../docs/board-migration.md) and [primitives catalog](../../primitives/README.md) describe their current owners. A captain command, a version check or a successful demo alone is not evidence that these guarantees transfer.

Close the gate only with reproducible commands, versions, observations, blockers and manual steps for all five checks. Recommend stock Infinitary if the required behavior is demonstrated; investigate a narrow upstream change or embedded Node host if a specific missing contract can be isolated; otherwise retain the current runtime. Today the evidence supports retaining it—not starting a permanent fork or migrating users.
