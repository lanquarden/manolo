# I1 memory subgate: explicit save/recall adapter

**Local feasibility pass; integration remains disabled by default.** This does not close the I1 cluster gate and does
not change the [Infinitary deployment target](../../docs/deployment.md). The design is in
[Roam architecture](../../docs/roam-architecture.md) and [Roam plan](../../docs/roam-plan.md).

## What ran

- Pinned Memini commit `d2508aa0b06dd4b62f1f34c71218a4b2d1a7b5d0` (`v0.7.48-20-gd2508aa0`), built from a fresh
  temporary clone and run as a disposable loopback process.
- Fresh temporary SQLite database, config/cache/data directories, random admin key, random loopback port,
  `MEMINI_KEY_NAMESPACES_STRICT=true`, no embeddings endpoint and no LLM endpoint. No live `MEMINI_*` variables or
  credentials were inherited, and `../memini` was not modified.
- Node 26.15.1 via `roam/node_modules/node-linux-x64/bin/node`.

```bash
# Adapter unit checks (no server, no network): 5 passed.
roam/node_modules/node-linux-x64/bin/node --test roam/memory/adapter.test.mjs

# Full gate: builds pinned Memini into a temporary directory, then runs 8 PASS checks.
bash roam/memory/run.sh

# Or use an already-built binary at the pinned commit.
roam/node_modules/node-linux-x64/bin/node roam/memory/gate.mjs --memini-bin /path/to/memini
```

## Adapter API

[`adapter.mjs`](adapter.mjs) exposes one home's key, not a service. It offers explicit save and recall only; there is
no capture, automatic ingestion, briefing, answer, history or delete surface.

```js
import { createMemoryAdapter, validateEnrollment, validateEnrollmentSet, verifyEnrollment } from './adapter.mjs';

const aliceEnrollment = validateEnrollment({
  enabled: true,                         // default false; disabled adapters make no requests
  baseUrl: 'http://127.0.0.1:18080',     // plain origin; plaintext HTTP only for loopback
  apiKey: '...',                         // non-admin, writable key secret
  home: 'home/a',
  defaultNamespace: 'home/a',
  namespaces: ['home/a'],                // non-empty literal allowlist roots, disjoint from other homes
  strictInheritance: true,               // requires MEMINI_KEY_NAMESPACES_STRICT=true on the server
});
const bobEnrollment = validateEnrollment({
  ...aliceEnrollment, apiKey: '...', home: 'home/b', defaultNamespace: 'home/b', namespaces: ['home/b'],
});
validateEnrollmentSet([aliceEnrollment, bobEnrollment]);
await verifyEnrollment(aliceEnrollment); // GET /v1/self: authenticated, non-admin, writable, matching scope

const memory = createMemoryAdapter(aliceEnrollment);
await memory.save('home/a', 'synthetic marker', { tier: 'semantic' });
await memory.save('home/a', 'personal marker', { tier: 'semantic', visibility: 'personal' });
const { results } = await memory.recall('home/a', 'synthetic marker', { limit: 5, scope: 'full' });
```

- `validateEnrollment` rejects missing/empty allowlists, wildcards, admin or read-only keys, home/default outside the
  allowlist, non-strict inheritance, malformed credentials/namespaces and non-loopback plaintext HTTP.
- `validateEnrollmentSet` rejects overlapping allowlist roots between homes.
- `verifyEnrollment` additionally refuses a key the server reports as admin, read-only, unrestricted, or bound to a
  different home/default/allowlist.
- `createMemoryAdapter` validates locally, defaults to disabled, refuses calls outside the enrollment allowlist before
  any request, and filters recall results to the allowlist as defense in depth. Errors never quote the secret or
  response body.

## Gate evidence

The gate creates synthetic homes `home/a` and `home/b` with disjoint allowlists and records:

- **Safe enrollment:** unsafe local configs and overlapping homes rejected; server rejects admin+allowlist, default
  outside allowlist and wildcard creation; remote identity check rejects admin and unrestricted keys.
- **Cross-device same home:** two adapter instances using the same home enrollment save and recall the same project
  and `visibility: "personal"` markers.
- **Strict inheritance:** admin read set for `home/a` contains ancestor `home` and link `shared/lib`; the restricted
  key's read set contains only `home/a`; parent and link markers never appear in recall; direct read/write of `home`
  and `shared/lib` and explicit `namespaces: ["home"]` return 403.
- **Disjoint homes:** Bob's recall and list never contain Alice markers; Alice and Bob cannot read each other's ids;
  cross-home header, explicit namespace and write requests return 403; adapter calls outside the allowlist fail
  locally with `MemoryPolicyError`.
- **Briefing:** the gate calls `GET /v1/namespaces/briefing` directly for both keys. Each home's facts include its
  own markers, the full response excludes peer, parent and linked markers, and requesting the peer home returns 403.
  This is a server check, not an adapter feature.
- **Revocation:** deleting `home-a` makes the old key's recall, save and identity check return 401; Bob remains
  usable; a fresh key with the same enrollment still reads the stored markers; the revoked write is absent.

## Limits and choices

- Memini's own key validation does not check `home` against the allowlist; this adapter's enrollment requires it,
  and the remote check compares the server identity. The bound home still remains a special read/write leg inside
  Memini; strict inheritance only removes parent and link legs outside the allowlist.
- The gate is keyword-only (no embedding or LLM endpoint) and uses one local process, not Kubernetes, a proxy,
  separate pods/PVCs, restoration or the household store. The strict-off positive control was replaced by asserting
  the unrestricted admin read set actually contains the parent and link legs.
- **Residual administrator visibility:** the env admin key can still read every namespace and manage keys. The
  activity feed for an allowed namespace shows titles of memories served there, including inherited legs permitted by
  the server; strict inheritance removes parent/link legs outside the allowlist. A local pass is not a cluster
  isolation or operations result, so keep the integration disabled until the cluster I1 gate passes.
