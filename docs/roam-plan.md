# Remaining work

Pi Roam is the chosen foundation. These are follow-up acceptance criteria, **not** capabilities enabled by installing the chart. The original feasibility discussion is in [#222](https://github.com/lanquarden/manolo/issues/222); [#223](https://github.com/lanquarden/manolo/pull/223) established the [trial evidence](roam-results.md).

1. **Before admitting real users:** complete the [deployment checks](deployment.md). Test two distinct Google subjects, logout and account switching, revoked access, WebSocket expiry, private volume replacement, cold restore and actual network isolation. Confirm backups and the operator responsible for each credential.
2. **Before unattended assignments:** interrupt a live assignment and a waiting decision during a replacement. Reattach to the exact recorded work or stop with an explicit reason. A stale lease is not evidence that the worker died. Do not replay a prompt. Recheck authorization before resuming; cancellation stops progression, not external effects already committed.
3. **Before enabling collaboration:** give each home a revocable household identity. Keep calendars, personal memory and engineering credentials private. Replace fake bookings with an opt-in adapter that rechecks availability, requires a separate approval and reconciles ambiguous outcomes with an idempotency key.
4. **Before granting additional tools:** isolate execution, scope repository and machine credentials, and verify denial from an unauthorized home. Bind reviews to exact commit and base. Publishing, merging and deployment require distinct authority. A plugin update needs a pinned artifact, canary and rollback.
5. **Before claiming spend controls or savings:** meter every enabled provider route, reject work over budget before dispatch and reconcile interrupted calls. Compare equivalent live workloads with user consent. Synthetic token counts are not bills.

Moving historical data, revoking an old installation or changing a person's owner permissions requires a separate operator decision.
