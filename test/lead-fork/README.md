# Local Lead projection on the fork worker

**Synthetic witness only. Do not install or activate it.** This fixture tests the
projection blob from Manolo `565017f94188d210b7c5da113d68b1ba543dc92d`
inside the Pi fork `a5f694019ac4df830fc6727d5ceb085eb32c3666` custom worker.
It does not load the Manolo provider guard, global fence, or byte-patched worker.
The real fork source worker receives the exact test entry via `ServerOptions.worker`.
The ordinary provider remains available to explicitly stock sessions.

## Reproduction on Beast

From the Manolo candidate, with both reviewed Git objects present locally, set
`PI_FORK` to the local fork repository. Use a short private directory; do not
build in the existing fork checkout. Run one scope at a time.

```sh
export GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1
mise exec -- npm ci --offline --ignore-scripts
mise exec -- npm --prefix bridge ci --offline --ignore-scripts
p=$(mktemp -d /tmp/mp.XXXXXX)
git -C "$PI_FORK" archive a5f694019ac4df830fc6727d5ceb085eb32c3666 | tar -xf - -C "$p"
# Copy the existing generated public model-data fixture only; no hydration or network.
cp -a "$PI_FORK/packages/ai/src/providers/data" "$p/packages/ai/src/providers/"
(cd "$p" && mise exec -- npm ci --offline --ignore-scripts && mise exec -- npm run build:offline)
for scope in unit MD 'Home Ops' 'Personal Brand'; do
  mise exec -- node test/lead-fork/run.mjs "$PI_FORK" "$p" "$scope" || break
done
# Remove the disposable source build when review no longer needs it.
```

The launcher checks the local Git commit IDs and projection blob, verifies the
fork's tracked Roam/package source bytes against the exact tree, and pins the
public catalog manifest (the build validates its data). Generated binaries and
installed dependencies are products of the local offline lock/build commands;
the launcher is not a binary attestation. Do not use a prebuilt shared worker.
Each run writes only a new short private fixture with an isolated home, no live
credentials, and a loopback receiver. Two injected hook errors are expected.

## What the boundary proves

- Startup selects stock, required or no worker by exact session from a trusted
  fixture catalog, before loading plugins. Only known stock IDs can run
  stock. Target roster/access loss cannot change a target to stock on restart.
  The same-grid sibling's alternate provider still answers after roster loss.
- `RequestPolicy.prepare` accepts the current main run and fixed faux model only.
  Both the resolved model's provider and the current agent selection must match
  the trusted provider. A matching selection alone cannot authorize an alternate
  resolution. It rejects hook changes by comparing final messages with the
  native cutoff view. Native entry metadata provides pin ownership. The exact
  imported 50/10 projection retains owner input, system text, tool pairs and
  delayed returns. Its retired assistant output remains in native history. One
  delayed Kurowire return crosses a failed hook and reappears on the next
  request and after a worker/server restart, without replay or reassignment.
- The scoped, synthetic run-end journal is written by the fixture driver after
  observing committed notes. The separate cursor stores IDs only. Missing
  cursor/evidence or cross-scope or stale evidence deny. Policy admission
  refuses evidence over 96 completions or cursor lists over 256 IDs. The driver
  journal itself does not have a growth cap; the policy does not truncate or
  repair it. The 13th
  pressure input overflows. A short follow-up stays denied until the fixture
  pairs the designated direct submission's pre-start overflow witness with its
  terminal run receipt. An unsettled witness is insufficient. The refused
  original remains in native history. An unmarked oversized pin still blocks
  later short prompts. This witness stands in for trusted fresh intake and
  completion; it is not a general classifier of refusals or permission to
  recover a previously dispatched/uncertain run.
- The transport snapshots bytes and model, rechecks authority and recovery at
  cursor commit and synchronous dispatch, and starts only the pinned loopback
  request from the approved immutable string. No provider payload hook,
  redirects, or internal retries. Pre-send mismatches and replay send nothing.
  Any failure after starting fetch is uncertain, not a no-dispatch witness.
- The real fork refuses manual compaction, stock provider loading/factories,
  and an unsolicited completion on the required worker's model registry. A
  second provider choice fails for target and succeeds for stock. Unit probes
  reject deferred options; no persisted deferred job or real cache timer was
  resumed. Unit probes count a synchronous start and verify mutations and
  stale authority cannot initiate one.

The fixture is a trusted, single-writer, cooperating test. It does not derive
live owner/operator authority, prove enrollment or rollback protection,
recover missing notes, or test a restart mid-delegation or mid-dispatch. It
does not cover arbitrary plugin code, sockets, side processes, corrupt or
coordinated filesystem rollback, system-wide egress, another request route,
or live/provider billing. No CI or release-path files are touched.
