# Lead enrollment and withdrawal — disposable server proof

[Module](../assistant/kurowire/managed/lead-enrollment.ts) · [negative probes](../test/lead-window/enrollment.test.mjs) · [native readback](../test/lead-window/enrollment-native.mjs). Companion to the [rolling experiment](lead-window.md); not packaged, not an installed authorization service. No history is changed.

~~~sh
mise exec -- node --unhandled-rejections=strict --test test/lead-window/enrollment.test.mjs
mise exec -- node test/lead-window/enrollment-native.mjs run
~~~

The native proof runs stock Roam 1.12 with Kurowire 0.18 in an empty temporary home. A test-only server facet admits a signed-in owner through admitOwner. It checks the request principal against that connection, not a person named by the request. The only RPC argument is the expected generation. A different signed-in person and a fabricated owner object fail. No user or agent receives new grants. The server reads OwnerAccess, SessionAccess, Gives, project and session privacy, current grid membership and operator flag, root main and ConversationChoice. The private project alone is insufficient. The fixture explicitly makes its newly created session private. The Lead label has no authority.

Test-only installation policy pins a synthetic home, machine owner, scope, project, grid, session, provider, model and loopback endpoint. The server derives IDs from creation receipts and checks native state; the endpoint, scope assignment and policy revision come from the trusted fixture, not from authentication. The native run exercises MD, two synchronous counter starts (not network requests), operator demotion, explicit generation renewal, reopen, session privacy loss and withdrawal. The independent unit probes exercise MD, Home Ops and Personal Brand and all route fields. Only one session per scope per catalog is accepted. Neither test represents a real installation.

## Host contract

- Provision once with initializeEnrollment(options) in a private directory. Use openEnrollment(options) on restart, never automatically initialize on a read failure. The separate immutable catalog lists exact targets and explicit stock IDs. Invalid or missing catalogs abort construction. Unknown sessions fail closed. Only positive stock IDs bypass target inventory failures.
- Supply synchronous trusted owner(principal), live(session) and now() callbacks. The first returns the current authenticated owner ID or null. The second returns exactly the binding plus home, owner, main, operator, member, private and a non-reused revision, or null. Read current authoritative references, not worker settings. Coordinate all changes with dispatch. Never put this authority in model tools.
- The owner calls inventory(principal), enroll(principal, session, expectedGeneration, expiresMs) or withdraw(principal, session, expectedGeneration). Start at generation zero. Each write increments generation. Expiry is absolute, at most one hour ahead. Inventory shows recorded state, not dispatch permission; an expired active row still denies. Withdrawal remains possible after losing the operator role. It leaves a tombstone: no downgrade to stock. Restore by checking live authority and explicitly enrolling the same binding with the next generation. Do not retry a prompt on recovery.

~~~js
const d = authority.prepare(runtime.session, runtime.conversation);
if (d.kind === 'stock') return stockStart();
if (d.kind !== 'target') throw Error('Lead unavailable');
// Other host checks and request preparation precede this final boundary.
return authority.dispatch(d.permit, actualRoute, () => startNow());
~~~

Pass the actual exact route including conversation '1'. Never derive its fields from the permit. A target permit is opaque, instance-local, consumed even on a failed check and valid for less than five seconds. Each retry needs fresh preparation. The synchronous start callback must initiate the effect immediately, not queue a later start. The SQLite writer lock covers the final authorization and start, not network completion. A throw after start is uncertain, not evidence that nothing happened. A catalog-wide inventory stamp invalidates even unrelated target permits on a change; stock does not depend on it.

## Trust limits and rollback

The adjacent private .seal file witnesses the inventory digest. A missing file, single-file rollback or torn update denies target admission. Stop for reconciliation; never regenerate a witness from suspect state. This is not tamper-proof storage: restoring the database **and** witness together can revive withdrawn authority. A replaced stock catalog can reclassify a target. A rewound clock or a reused live revision after a role change can make stale authority appear current. The deployment would need an independently protected immutable classification, non-rollback storage, trusted monotonic time and an authoritative revision advanced on every relevant change, including removal and restoration. The fixture explicitly advances the revision; it does not implement a distributed revocation fence or prove that native subscriptions always see the latest commit. SQLite does not lock those external sources. No all-provider guarantee or rollout approval follows.
