# Personal assistant research tracker

**Initial pass:** 2026-12-24 UTC. **Refresh:** manual, only on request; no timer, feeds, or scheduled runs. **Status:** source comparison complete; recommendations are for review, not approved implementation or deployment.

- [Comparison and evidence](2026-12-24.md) — dated snapshot, including uncertainty.
- [Source register](sources-2026-12-24.md) — canonical identities and pinned evidence. Source IDs such as `C1` are local to this pass.
- [Decision log and prioritized ideas](decisions.md) — proposed dispositions, validation gates, and review triggers.

The question is not which assistant has the most features. It is which ideas work when **every family member owns one private Pi Roam installation**, while sharing cluster infrastructure with other homes. Separate the user experience, authorization, runtime isolation and operator recovery. The [Manolo design](../roam-architecture.md) and [operator guide](../deployment.md) are the comparison baseline, not a live-cluster observation.

## Pass history

| Checked (UTC) | Snapshot | Result |
| --- | --- | --- |
| 2026-12-24 | [Initial pass](2026-12-24.md) · [Sources](sources-2026-12-24.md) | Keep the private-home architecture. Favor clearer owner decisions and per-home operator recovery over another orchestrator, shared runtime or inbox tied to execution. |

## How to refresh

1. Start a new dated snapshot and source register from this pass. Record the UTC check date and current Manolo commit, Roam package version and which evidence is trial-only. Keep old snapshots and source IDs intact. Link the new pass here and name any areas deliberately not revisited.
2. Reconfirm repo identity and homepage links (particularly ambiguous names/forks). For GitHub, read `GET /repos/{owner}/{repo}`, then `GET /repos/{owner}/{repo}/commits/{default_branch}`. Record canonical URL, branch, full SHA and UTC committer date. Read the actual artifacts at that SHA; use `blob/<sha>/<path>` links. If comparing installable releases, separately record tag/version, artifact digest and compatibility; HEAD is not an install pin. For built-ins, use the docs shipped in the exact Roam package used by Manolo.
3. Compare against the previous pinned revision, especially changes in authorization, persistence/migration, supported hosts and plugin hooks. Cite evidence per claim. Mark it **documented**, **inference** or **unknown**; reserve **verified in trial** for a named, reproducible test and state its scope. Record broken links or contradictions, and mark carry-forwards with the last actually checked date. Don't treat issues, plans or a listing as shipped behavior.
4. Review the [decision log](decisions.md) against the new evidence. Append dated entries that supersede changed decisions; do not silently rewrite history. Record priority, next evidence needed and who would have to approve any trial. Re-run the local docs check (`mise exec -- node scripts/check-docs.mjs`) and report results, open gaps and whether any trials ran.

A refresh is read-only research. Do not install upstream projects, send messages, reconfigure homes or run live tests as part of it. Any separately approved test uses disposable identities/storage and fake integrations first. Keep receipts, transcripts, credentials and private deployment values out of the tracker.
