# Offline Auditor reports in Today

This rehearsal builds the managed Kurowire artifact, copies it into disposable storage, and inserts a test-only Today panel. It is not shipped and does not change the existing [Session investigations](../../assistant/kurowire/auditor.md), audit receipts, notices, feature defaults or grants. No real investigation runs. The only topics and evidence are fixed synthetic fixtures.

1. A signed-in owner explicitly requests one topic. The server persists the home, requesting person and sign-in, and exact canonical report **before** dispatch. A duplicate request for the same topic and sign-in does not start another worker, including when a prior attempt is uncertain or revoked.
2. A real pinned Roam test harness starts a fresh native topic conversation with no tools or location. The fresh worker receives only one synthetic report. The driver checks the original input and exact native answer, then the issuer compares all report fields, including the random report ID. An acknowledgment alone reveals no report. A worker cannot select an issuer or authorize access.
3. **Retrieve report** is a separate read by the original signed-in owner. Each operation checks the current owner and sign-in in this same private test home. Evidence is rechecked against the retrieved report and returns fixed metadata only. Opaque references are not authority and are not rendered as text. Revocation prevents new reads, not recall of copies already disclosed. Views are refreshed on demand, not subscribed to changes in other tabs.

After an orderly test-server restart, the original Roam sign-in, stored issuer identity and expected/acknowledged report are required for retrieval. Reopening an existing SQLite file neither invents an issuer nor restores a grant. This fixture assumes trusted private store integrity, a single writer, and a fixture-specific home configuration reused on restart. It does not recover an interrupted worker or replay any request; a pending row remains pending for inspection. It does not establish process-crash recovery, authorization continuity across unobserved out-of-band role transitions, host tamper resistance, or independent OS isolation from the supervisor. There is no standing approval, approval inheritance, production picker or integration with actual investigation grants.

## Run with disposable inputs

```sh
mise exec -- npm ci --ignore-scripts
mise exec -- node --test test/auditor-report/ledger.test.mjs
mise exec -- node test/auditor-report/trial.mjs
```

Set `CHROMIUM_BIN` to a local Chromium executable if `chrome-headless-shell` is unavailable. The trial starts in a short fresh temporary home with faux models and loopback browser traffic only. It exercises request, pending state, exact worker acknowledgment, restart and retrieval, evidence, denial and revocation without changing any existing home. No capability, image or chart publication path is selected by these files.
