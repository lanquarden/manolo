# Two private Roam homes, one shopping list

[Pilot 1 of #222](https://github.com/lanquarden/manolo/issues/222) · [Documentation index](../../docs/README.md)

**Local feasibility result: the shared list works without a Roam fork or an agent turn.** This does not change the
[Infinitary deployment target](../../docs/deployment.md). It is not a Kubernetes or multi-tenant security test.

## Reproduce

Use a non-root account on Linux x86-64 with unprivileged nested user namespaces, `bwrap`, a merged `/usr` layout like
Arch's, and the repository's [mise tools](../../docs/local-development.md). Install the pilot dependencies separately:
the root project uses Node 24, while the sandbox runs the pinned Linux Node 26.15.1 binary and npm Roam 1.11.0.
Only dependency installation needs the network. The host npm may warn about the higher runtime engine requirement.

```bash
mise exec -- npm --prefix pilots/roam ci --ignore-scripts --no-audit --no-fund
mise exec -- node --test test/roam-household.test.mjs
mise exec -- bash pilots/roam/run.sh
```

The service tests run in the normal repo suite. Run the separate browser proof explicitly: it requires the extra
dependencies and sandbox. Expect four passing tests and five `PASS` lines. It exits after the proof and discards
all data. Do not substitute live accounts or routes, or remove sandboxing to make a failing run pass.

## What ran

```text
Chromium desktop context → Alice's Roam server → owner-only shopping method ─┐
                                                                          ├─ household HTTP service → SQLite
Chromium phone viewport  → Bob's Roam server   → owner-only shopping method ─┘
```

- [run.sh](run.sh) creates an offline network namespace. [proof.mjs](proof.mjs) starts two unmodified foreground
  servers with separate writable homes, PID and mount namespaces, and fresh owner sign-ins. UID 0 inside each nested
  namespace maps to the unprivileged invoking user. Both servers share sandbox loopback, not a filesystem of personal
  data. An owner signed into either origin sees **Signed out** on the other.
- The [Roam app](plugin/web.tsx) opens at `/?app=manolo.household.shopping`. Its [server facet](plugin/server.ts)
  admits the local owner and presents that installation's random fixture credential. The browser does not choose a
  member. The [household service](household.mjs) checks membership itself. Only the list crosses the boundary;
  no agent-to-agent prompt, shared chat, shared Roam store or model provider is involved.
- Alice added Milk, Bob checked it on a 390×844 viewport, and Alice saw it checked without a reload. Bob's browser
  and server stopped. Alice added Rice. The service closed, Alice saw a reconnect notice, and a new service opened
  the same SQLite file. Bob returned with a fresh browser, saw Rice and checked-off Milk, and added Tea. Alice saw Tea.
  After revocation, Bob's prepared write and subsequent read returned 403, his open view cleared, and Alice's list
  did not change. Both servers reported no workers at the final check. No real model credentials or egress were
  available; this is not metering evidence for agent-driven tasks.
- [Service tests](../../test/roam-household.test.mjs) race writes on one revision (one accepted, one conflict),
  retry after refreshing, verify exact replay after restart, refuse changed requests under the same ID, and revoke
  between admission and commit. Revocation persists on reopen. These are HTTP tests, not simultaneous human clicks.

## What to take into planning

1. **Share an object, not access to another home.** Roam's app and owner-only method were enough. One owner per
   synthetic installation is a pilot assumption, not an authorization design for children, guests or privileged work.
2. **The service owns conflicts.** List state, revision and delivery identity commit together. One global revision
   is easy to reason about but makes unrelated edits compete. An exact replay returns current state; an uncertain
   browser write is not automatically repeated. No durable offline write queue or change stream was built.
3. **Snapshot polling buys simplicity, not instant erasure.** Every mounted view polls at 500 ms after each response.
   Reopening fetches the latest snapshot. Revocation blocks new access, not copies already seen; an unreachable
   service cannot notify the UI. Measure load before adopting this cadence or moving to invalidation events.
4. **Do not overstate isolation.** The proof checks mount visibility of synthetic chat, file, memory and tool markers,
   and their absence from shared snapshots and visible UI. It does not exercise real chat or memory APIs, shell
   isolation, a malicious plugin, cluster policies, pod replacement or disaster recovery. Server plugins are trusted.
   The service restart is a clean HTTP/SQLite close and reopen, not a crash. This is a browser viewport, not a phone.
5. **Memory correction to the original study:** current [Memini key allowlists](https://github.com/eleboucher/memini/blob/d2508aa0b06dd4b62f1f34c71218a4b2d1a7b5d0/docs/api-keys.md#limiting-a-key-to-namespaces)
   can restrict reads and writes by namespace prefix. A home/default alone does not restrict access, nor does an empty
   allowlist. Verify scoped keys on the intended version before choosing a storage topology. Memini, Projects and
   model tiers are deliberately out of this pilot.