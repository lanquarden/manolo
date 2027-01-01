# Trials and evidence

[PR #223](https://github.com/lanquarden/manolo/pull/223) demonstrated two independent Pi Roam installations with synthetic users. It did **not** deploy them. The [current architecture](roam-architecture.md) adds an authenticated entry point to personal installations. The trial plugins remain disposable fixtures.

For Today, Coding and task orchestration, use the [one-command branch replay and coverage matrix](orchestration.md).

The [external status broker](../assistant/broker/README.md) is disabled by default. Offline tests install its nested lockfile and exercise the separate approval origin with disposable keys, not live 1Password access. Workload isolation, shutdown and rotation are external prerequisites. Home Ops #1012 remains separate.

## Run locally

Use Linux x86-64, a merged `/usr` layout like Arch's, unprivileged nested user namespaces, bubblewrap, Git, OpenSSH including `sshd`, OpenSSL, and [mise](https://mise.jdx.dev/). Use only disposable data and test identities. Install the system libraries required by Chrome Headless Shell (including `libnspr4.so`); mise supplies the browser, not its shared libraries. `--include=dev` keeps the pinned test Node binary and Playwright installed even when npm defaults to production.

Use a private checkout and temporary directory. If Roam refuses a world-writable parent, move the checkout under your home and run `export TMPDIR="$(mktemp -d "$HOME/manolo-test.XXXXXXXX")"` before testing. Remove that disposable directory afterwards. Do not relax Roam's ownership checks.

```sh
mise install
mise exec -- npm ci --include=dev --ignore-scripts
mise exec -- npm ci --prefix assistant/broker/external --ignore-scripts
mise exec -- npm run check                 # docs, sign-in, clipboard browser, capabilities, Helm and all nine journeys
mise exec -- npm run check -- --ci         # same, but only controls and question from the journeys
mise exec -- npm run roam -- family engineering  # run selected journeys
mise exec -- npm run demo                  # optional: Wayland and /usr/lib/chromium/chromium
```

The [test runner](../trial.mjs) records outcomes and synthetic usage in `.check/roam/latest.json`. Missing usage is unknown, not free. Some journeys require a sandbox layout that hosted CI runners do not provide. CI also builds and tests both [runtime images](../Dockerfile) and a [local OCI release](capabilities.md). Podman, kind, Memini and real cluster checks are separate.

**Interactive demo:** open Household in both windows. Add Milk in one, then check it off in the other. Enter `2031-02-01, 2031-02-08, 2031-02-15` on the desktop and share availability in each window. Choose the only common date, February 8, then approve the **fake** booking separately. Closing the windows discards these homes.

## Sign-in and packaging

- [Gateway tests](../gateway/server.test.mjs) exercise signed synthetic identities, routing, rejection, logout and WebSockets. The [gateway test interface](../gateway/README.md) accepts local signing keys in process; the deployment uses Google's JWKS.
- [Private home tests](../runtime/home.test.mjs) start the stock server and verify keyed HTTP and WebSocket admission, one-time owner redemption, separate sessions and shutdown.
- [Browser test](../test/entrypoint.test.mjs) runs Chromium over a local TLS listener against two stock installations. It substitutes signed fixtures for Google and Envoy. It checks denial, the visible composer and Chord connection, reload, account switching, cross-home refusal and native session revocation. No real model is called.
- [Sanitized latency telemetry fixture](initiative-latency.md) — isolated offline >180s tool/provider samples with controlled clock, bounds and explicit queue/delivery gaps; no live wiring or proxy/stdio inference.
- [Today and task clipboard browser test](../assistant/clipboard.browser.mjs) verifies native paste, vision gating and retry in stock Roam, plus separate task guidance delivery. A loopback model endpoint checks the actual image bytes; the owner's transcript reopens those images after reload. It does not go through the live gateway or a live provider.
- [Manolo card selection browser test](../assistant/reports.browser.mjs) checks synthetic plaintext on the native clipboard after dragging through Today reports, expanded replies, task tiles and Home card text, as well as keyboard controls and touch-emulated scrolling. [Physical-device checks](../assistant/report-cards.md#native-selection-and-copy) are separate.
- [Manolo task form browser test](../assistant/task-form.browser.mjs) checks reserved and shared destinations, retargeting and reload of an existing card, delayed model responses, empty-model recovery, explicit model choice and no preapproval dispatch against a disposable Roam home.
- [Helm checks](../helm/test.sh) render the workload offline. They cannot establish DNS, OIDC callbacks, cluster networking, persistent storage or a working provider. Follow the [deployment guide](deployment.md) for those checks.

## What the nine journeys cover

| Command | Evidence and limits |
| --- | --- |
| `controls` | [Assistant usage accounting](../assistant/usage.spec.mjs) via `assistant/*.spec.mjs`, [Assistant orchestration and scripted task dispatch](../assistant/README.md), [Home checkpoint](../home/work.spec.mjs), household, [cost](../cost/interface.md), [memory](../memory/README.md) and updater tests. Fake inputs and process-exit controls, not adoption of a lost worker. |
| `pilot` | [Original two-home list](../pilots/roam/README.md): independent sign-ins, catch-up, service restart and a revoked queued edit. Retained as a regression fixture. |
| `family` | [Home](../home/ui.md) and [Household plugin](../household/plugin/README.md) show cross-device list changes, bounded sharing of free dates and one reconciled fake receipt after a lost reply. Not live calendar access. |
| `question` | [Pi AI client](../cost/question.mjs) answers a simple question through a metered synthetic provider. Not an installation-wide cap or cost comparison. |
| `engineering` | [Stock Coding over SSH](../engineering/interface.md): observe a failing test, steer work, close Chromium and reconnect from a phone-sized context. [Home](../home/interface.md) parks an idle verified answer, survives restart and records one decision. Uses a scripted provider and a disposable SSH target. |
| `review` | [Review](../review/interface.md) checks an exact Git snapshot in a separate sandbox. Mechanical rules and a local draft, not semantic review or a GitHub write. |
| `workstation` | [Non-Git Project](../workstation/README.md): mobile edit, matching hashes, Stop, outage and reconnect. Not a real workstation or independent cluster job. |
| `identity` | [Invited non-owner](../identity/interface.md) can edit a granted list but not inspect private machines, files, sessions or plugin control. This is a separate role trial, not the default owner mapping. |
| `updates` | [Updater](../updates/interface.md) canaries a pinned [shopping fixture](../updates/fixture/shopping/README.md) with a [known history](../updates/fixture/shopping/CHANGELOG.md). Rejects changed artifacts and rolls back a runtime regression. No arbitrary production upgrade. |

## Separate infrastructure evidence

The [Podman and kind instructions](../ops/interface.md) exercise a different, locked-down trial image. The [kind record](../cluster/evidence.md) covers same-PVC replacement, cold copies of household and personal data to fresh storage and reattachment of the original claim. An outstanding weekend request and the list survived. No active assignment was running. Loopback refusal was **not** NetworkPolicy enforcement. The [Memini adapter](../memory/README.md) tested explicit reads, writes and revocation against disposable data, not automatic ingestion.

The old offline comparison in [#223](https://github.com/lanquarden/manolo/blob/a944e72/docs/roam-results.md) used different workloads and did not establish cost or productivity parity. Its implementation is retired. See [remaining work](roam-plan.md) for the open gates.
