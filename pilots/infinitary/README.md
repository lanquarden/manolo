# Infinitary Phase 1: runtime pilot

**Phase 1 evidence for [Manolo #207](https://github.com/lanquarden/manolo/issues/207). Keep the current runtime for now.** The pilot tests a stock Infinitary home (the instance that owns the first mate and its record). It ships nothing in Manolo and does not authorize cutover, a fork, changes to live deployments or routes, or access to personal accounts, volumes or real credentials. Use only a disposable home, synthetic inputs, a scratch project and private pilot networking. Do not expose the home publicly.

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
| 1. Unattended Kubernetes home | **Partial:** an isolated idle pod booted and was gracefully replaced on the same claim. In separate local app trials, a pending decision survived restart; an interrupted task produced two decision cards after a manual steer and a delayed restart delivery. | Test Kubernetes replacement during work and with a pending decision. Forced replacement in those states remains untested. |
| 2. Existing inference proxy | **Blocked:** stock home answered a quick question and delegated scratch work via a loopback model fixture, not the existing proxy. | Approved private reach and test-only proxy access. Verify real proxy compatibility, served models and configuration after restart. |
| 3. Native desktop and phone | **Partial:** [stock Linux controller](devices.md#check-3-pair-restart-revoke) paired, reconnected after a same-address container restart and was revoked. | Windows, Android and iPhone client flows; Kubernetes route and reconnect after address change. |
| 4. Paired workstation executes | **Local pass:** a [manually started Linux helper](devices.md#check-4-place-work-disconnect-rejoin) read the scratch repo on the paired workstation. The home answered during a brief route cut and a separate helper stop. Restarting the helper restored work reach with the same pending decision. | Kubernetes and actual proxy; mid-turn loss and recovery at the application level (the short cut never cleared `inReach`), and helper crash recovery. |
| 5. Manolo conversation and card bridge | **Partial:** stock home with synthetic inference exercised a message, discarded adapter results, local restart/read-back, same-home desktop continuation and a harmless decision. | Actual wire-level acknowledgement loss, remote-client continuation and reconnect, and Manolo integration. |

## Start and restart

The [pinned `run` guide](https://github.com/infinitary-labs/infinitary-apps/blob/5f54890380fffedef297b62dfbb40e4afe1584d1/docs/run.md) describes the same Electron app running without a window. Linux needs Git and Xvfb; it does not need a logged-in desktop for core startup. Use one process and an unprivileged user with a writable persistent home. Install the verified `.deb` in a disposable Debian-family environment (e.g. `apt install ./infinitary-0.8.20-alpha.208-linux-amd64.deb` in a disposable Ubuntu guest), never on a personal host. Keep dependencies in the image; keep the disposable state outside the image. `run --settings` supplies program paths, not model credentials.

1. In the isolated runtime, as the pilot user, write `printf '%s\n' '{"path":["/usr/bin","/bin"]}' > "$HOME/boot-settings.json"`. With no desktop `DISPLAY`, start `infinitary run --settings "$HOME/boot-settings.json"`. Read the current process's startup log and run `infinitary status --json` from the same user and PID namespace; require `running:true` and Linux `environment.display:"own"`. This shows startup, not serving readiness. Do not use a persisted marker or a different pod's status as a readiness probe.
2. Send SIGTERM to the supervised process; require exit 0. Start a fresh container/pod against the same pilot state and require a new startup log and live in-container status. In a separate trial, force termination and check what the new run actually recovers. Never infer that work resumed from process status.
3. Once a synthetic provider and scratch project are available, repeat while a bounded task is underway and again while an identifiable decision is pending. Preserve the task/card IDs, card version, pre/post status and a harmless scratch effect count. Record whether the same work continues, waits for input, repeats an effect or needs a person. Keep normal shutdown and forced termination results separate.

**Local idle replacement.** A rootless Debian container used the unmodified `.deb` payload and launcher. Bare startup failed the Chromium sandbox check (exit 133); with `--no-sandbox` **before** the verb, the networkless container reached windowless startup. `bash verify.sh localhost/pilot207-axi` observed three idle boots with `status --json` reporting `running:true`, `display:own`: initial boot, replacement after SIGTERM (exit 0), and replacement after SIGKILL (exit 137). All three used the same mounted state and database inode. After SIGKILL, a separate one-shot container's PID 1 falsely satisfied the old marker; a current-run startup log and in-container status, not that probe, verified replacement. The sandbox override was offline only. This was an idle process and state-reuse check, not a volume integrity test.

**Isolated Kubernetes idle replacement (2026-12-16 UTC).** The operator runbook's `start`, `validate`, `restart` and `teardown` checks passed. The pinned package checksum matched and the first pod reported windowless startup with its own Xvfb at `17:42:55.666`. The replacement reported ready at `17:44:04.527`; its retained stop record showed exit 0 for the first run. The pod UID changed, the PVC UID did not, and a synthetic sentinel persisted. A TCP probe to the Kubernetes API timed out in each tested run; that is one isolation check, not comprehensive network validation. Teardown verified the disposable namespace, PV and backing volume were gone. No work, pending decision, inference, pairing or bridge was tested in Kubernetes.

**Operator setup.** With no home, AXI returned `NO_CHANNEL`. On a fresh running home, it returned `REFUSED` because **Infinitary command** is off by default. In the [offline stock-release run](offline/README.md), an operator enabled it once in the disposable GUI; `bridge probe` then reported the pinned release and protocol and worked again after switching the same profile to `run` without a desktop. No account sign-in was used. For the private Kubernetes procedure, operators can consult `pilots/infinitary-207/README.md` in their home-ops checkout.

**Local restart with work.** After TERM and same-profile app restart, the waiting task and its decision card were unchanged, with no new model requests. In a separate trial, TERM cancelled an in-flight request after the repo read. Task `P207-3` showed `interrupted` immediately after restart; `task continue` left it idle at that point.

The crewmate trace for `P207-3` on 2026-12-16 UTC shows:

| UTC | Observed |
| --- | --- |
| `17:33:50.891` | First read of `PILOT207.txt` before shutdown. |
| `17:34:37.148` → `17:34:37.188` | Manual steer; repeated read at `17:34:37.158`, then `emit_card`. One decision was visible in the immediate snapshot. |
| `17:35:56.667` → `17:35:56.703` | “Delivered again after a restart,” with a warning to check prior work; another read at `17:35:56.674`, then `emit_card`. Later recheck confirmed two decision cards. |

The scripted provider ignored the warning. This shows a duplicate card in this fixture, not that every provider duplicates or that an external write repeated. Because the steer preceded delayed replay, the trial does not establish that manual intervention was required or what replay alone would have done. Neither local work trial replaced a pod or used a forced kill.

## Proxy runbook (not executed against the existing proxy)

The [offline run](offline/README.md) used the stock app's app-scoped Pi provider path with scripted loopback responses. The first mate produced the native note “Four.” and the crewmate read the scratch repo and emitted a decision. A fixture quoting bug required correcting the command and steering the same task once. This verifies the home’s local model/tool plumbing. A [separate paired-workstation trial](devices.md#check-4-place-work-disconnect-rejoin) also checked the worker’s Custom API against its own loopback fixture. Neither trial verifies the existing proxy, production routing or model quality.

[Custom API setup and checks](https://github.com/infinitary-labs/infinitary-apps/blob/5f54890380fffedef297b62dfbb40e4afe1584d1/docs/custom-api.md#setup-models-and-selection) is a stock path. Manolo also uses Chat Completions for proxy models. A separate disposable namespace does not automatically have proxy access. Stop here for the existing proxy: approved private reach and scoped test-only access have not been established; borrowing a key or changing a live policy, rollout or deployment is out of scope. Use a disposable synthetic endpoint with no key or a fake value to exercise the steps locally; label those results fixture-only.

1. In the pilot profile open **Settings → Intelligence → Add account → Custom API**. Use the approved private base URL (include `/v1` for the proxy) and **Chat Completions**, not Responses or Messages. Prefer HTTPS; any plain-HTTP approval is for the isolated fixture only. This setup needs a person using the window or a supported controlling desktop; windowless core startup does not configure a serving model.
2. **Fetch from server** or add the model by exact ID. Enter independently verified positive context and output limits if discovery omits them; never guess. **Save** approves the destination and checks synthetic text and tool-call replay. Record check failure separately from route or discovery failure. Select the checked model for the **first mate**, and place it separately for **crew** on the Models board; a checked but unselected model cannot establish either path.
3. Ask a small direct question. Then register a disposable local Git project and delegate a bounded file edit or check, with no push. Keep the reply, Task result and local file/check evidence. [Usage](https://github.com/infinitary-labs/infinitary-apps/blob/5f54890380fffedef297b62dfbb40e4afe1584d1/docs/usage.md) identifies the connection and **requested** model; confirm the **served** model separately with operator-approved, redacted proxy-side evidence. Aggregate counters alone cannot attribute a request amid concurrent traffic.
4. Restart only the home against its original state. Check that the connection, first-mate model and crew placement remain; repeat both runs and compare requested and served models. If a person has to recheck or reselect, record it as intervention. Never include a key, credential file or enrollment link in results.

## Bridge

The [bridge runbook](bridge.md) exercises the stock captain command alongside one disposable home, under the same account and on loopback. It does not create a Manolo route or narrow the captain's authority. Under wire contract `16.0.0`, `inf:converse` returns only `{ok:true}`. The adapter journals attempts and searches a bounded set of native rounds for tagged text and origin; it never resends an uncertain attempt. Neither transport replay nor event deduplication establishes turn delivery, and a missing match is not proof of non-delivery.

The adapter checks the displayed offer and lifecycle before pressing, then sends both with the action. Only certain upstream decision kinds enforce that binding atomically. The pinned `inf:cards:past` read-back has no lifecycle ID or offer ID: it can show an ending but cannot attribute it to the offered version or prove this attempt caused it. A button acknowledgement is not an effect receipt.

The offline stock run found one marked native round after discarding the send result; status failed while the home was down and found the same round after restart. A repeat with the same ID was fenced. The same-home Linux desktop continued the exchange once the synthetic fixture was adjusted to emit a reply card; the first attempt produced a generic round and a “may have missed” notice. No paired desktop continued that conversation.

The stock run also rejected a bogus version before pressing, then sent the shown version and discarded the result. Read-back showed the expected choice under that card ID, and the task finished. The adapter fenced another press. As the updated runbook makes explicit, the card-ID observation is separate from the journaled attempt; lifecycle correlation is unverified. Discarding a local result is not a wire failure or proof of exactly-once behavior. Separate `node --test test/infinitary-bridge.test.mjs` fixture coverage checks ambiguity, validation and retry fencing against AXI JSON and a disk journal, not the stock app.

## Adoption gate

[#97](https://github.com/lanquarden/manolo/issues/97) remains the comparison baseline, not a feature-parity checklist. A stock home could replace execution machinery; it does not by itself replace Manolo's identity links, audience checks, or distinction between a shared item and access to a private trace. Before adoption, identify what happens to three guarantees: (1) recovery reconciles an exact execution/submission and does not blindly repeat effects, (2) only an authorized answer to an exact offer counts, with evidence that can settle retries, and (3) verified outputs and exact commit/base reviews gate deterministic progression without a model call. The [Board migration gates](../../docs/board-migration.md) and [primitives catalog](../../primitives/README.md) describe their current owners. A captain command, a version check or a successful demo alone is not evidence that these guarantees transfer.

Close the gate only with reproducible commands, versions, observations, blockers and manual steps for all five checks. Recommend stock Infinitary if the required behavior is demonstrated; investigate a narrow upstream change or embedded Node host if a specific missing contract can be isolated; otherwise retain the current runtime. Today the evidence supports retaining it—not starting a permanent fork or migrating users.
