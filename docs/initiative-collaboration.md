# Scoped collaboration: disposable two-Lead trial

This standalone trial tests one owner-authorized `vpn.read` with a synthetic observation. It is not a channel, an enabled capability, a real diagnostic or a production plugin. Run from a trusted checkout after the [trial prerequisites](orchestration.md):

```sh
(
  umask 077
  export XDG_RUNTIME_DIR="$(mktemp -d)"
  trap 'rm -rf "$XDG_RUNTIME_DIR"' EXIT
  mise exec -- node --import @earendil-works/pi-roam/v1/testing/register assistant/initiative-collaboration.test.mjs
)
```

The standalone process replaces status, DM and Discord configuration with disposable directories and disables status. It uses a real Pi Roam test server, synthetic owner and scripted providers. The switch-to-missing-main case can log a stock reporter warning for conversation 2. No accounts, external transports, live model or VPN credentials are required.

## Boundary and replay

1. The hosting test calls `installScopedFixture(dir)` on **one unpacked disposable** managed component before starting test servers. It owns isolation of the surrounding synthetic channel configuration. Construct one `createScopedPair({server, dir, workspace, by, client, home, observation})` per private test home. `home` is the trusted initiative facade, not an identifier. Bind its verification hooks to that same pair and fail closed until ready. The standalone test stubs only this facade.
2. Only a **fresh** reservation after an authenticated acknowledgment can call `afterAck(refs)` (`run`). The caller owns that one-shot decision. The pair accepts exactly the seven opaque origin keys and checks `readWork` for `vpn.read`. It never receives DM or web history, never impersonates a worker, and never claims delivery. A server-authored fixed submission starts ordinary Lead A. Two new private grids have a disposable manual A→B grant, no automatic wake, and one operator each. The sealed DM and existing web agents are neither endpoint.
3. Only the exact A worker can consume the one no-argument delegation; the actual native `GridBridge.delegate` must match the pinned binding, server-derived request and operation. B gets one no-argument synthetic observation. Test-only hooks on the unpacked copy block other tool calls, including code execution. Worker admission, active invocation nonce, sole input and private ACLs are checked independently of model text. The registry is volatile and scoped by server data directory and session. The worker role file contains fixture IDs and tool names, not authority. These protections are test seams, not a sandbox for hostile plugin code.
4. `awaitOutcome(refs)` polls `reconcile(refs)` for a **fresh** recorded code. Readback requires the native accepted trace with exactly its root, pinned mains, current grant, strict queue receipts and successful corresponding calls within sole-input receipt bounds. Verification re-reads both sessions without invoking `readWork` recursively. Only `vpn.ok`, `vpn.down` or `vpn.unknown` may leave as a value; native IDs stay behind `linkTask` and `recordOutcome`. B's final prose intentionally contradicts the observation. `verifyTask` and `verifyOutcome` never authorize via prose, markers or caller-supplied receipts alone.
5. A duplicate or uncertain send must **not** create a fresh pair or trigger another run. Read back existing evidence or stop. The test reopens the native server before publishing; the harness retains the pair's pins. This is not recovery of a lost test controller. Call `beforeClose()` on teardown. An owner web continuation uses the hosting initiative's ACL-checked `projectWork`; it does not dispatch, relay or create another inbox. The standalone negative web session proves non-inheritance, not the combined transport or owner projection.

## In-flight denials

The test pauses B **after** the initial invocation proof. Three separate cases enqueue a foreign steer, revoke initiative work, or replace the manual grant with the same endpoints and a different generation. Both scoped tools require a live nonce and repeat the worker proof. One worker transaction checks the empty inbox, sole placed submission, exact request receipt, first entry and expected plugin author. After the worker lookup the server rechecks current work, the pinned grant and live owner before release. The denial cases require zero observations, no diagnostic code in B's transcript, no outcome and no replay. These are point-in-time checks, not a distributed transaction between the worker, grant store and hosting initiative. A later revocation cannot recall a value already released; readback and publication must still revalidate.

## Participation budget

[The policy test](../assistant/initiative-collaboration.test.mjs) exercises [one-event selection](../assistant/initiative-collaboration-policy.mjs) on trusted, current server metadata. A stale event, non-root, self message, notice, unauthorized participant or quiet unmentioned group cannot start a turn. Disabled and listen-only participants never speak. Ordered, bounded candidates can yield at most one responder, one optional selection using address flags alone, and no authority to approve work. Private material is not selection input and is withheld from groups. The separate private diagnostic has a hard one-dependency limit: one A→B dispatch, one B observation, no reverse or recursive edge, and one result. These are fixture limits, not new managed defaults.
