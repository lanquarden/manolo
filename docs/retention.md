# Offline retention inventory (#78)

**Keep everything.** This is an owner review aid, not capacity relief. Both modes return the same JSON: retained relative labels, reasons, regular-file counts and logical bytes, plus an empty removal plan and zero authorized reclaim. `--prune` always fails. There is no timer, reflection hook, service, network request, Git lookup or production integration.

## Run only on a disposable copy

Use Linux with Python 3.15+ (`os.statx`, mount IDs and `O_NOATIME`). Use an isolated, trusted local filesystem without automounts. The caller must attest that the source is a private, stopped, immutable-for-the-run **copy**, not a home, live volume or credentials directory. Never point this at a real installation. Use an ordinary directory named `manolo-retention-snapshot` inside a private staging directory, not a mount point. Do not rename live data to satisfy this guard. The tool has no way to prove provenance, detect all concurrent changes or stop writers. The flag is a precondition, not a lock.

```sh
python3 -I -B tools/retention.py --report --stopped-snapshot /absolute/staging/manolo-retention-snapshot
python3 -I -B tools/retention.py --dry-run --stopped-snapshot /absolute/staging/manolo-retention-snapshot
```

There is no default root. Use a normalized absolute path without symlinks, `.` or `..`. The [inventory](../tools/retention.py) enumerates directories and requests metadata only; it never opens regular files, databases, Git refs or credentials. Directory handles use no-follow and no-atime; use an owner account, not elevated privileges. It checks mount identity including same-device bind mounts at the snapshot boundary and below. Missing permissions, unavailable metadata, unknown layout, links, special files, detectable directory changes and exceeded limits fail with a nonzero exit and no partial report. Do not drop unknown entries to manufacture a complete report.

At most 100,000 entries, 48 levels below the root and 4,096 report rows. Totals sum apparent file length per path, including ignored and hidden files. Hard links count per name; sparse files, compression, directory blocks and shared extents make this different from allocated space or PVC utilization. Container rows count only files attributed directly to that label, not subtotals. Keep reports private. Task labels are directory hints only; no Task identity or terminal state is authenticated.

## Policy by layout

The issue describes **legacy** Task scratch storage. Its cleanup semantics are not an API of this checkout. Only these top-level names and immediate cache/Task layouts are classified; arbitrary descendants inside classified trees are counted as opaque retained data, never printed or assumed recoverable.

| Relative label | What removal could lose; decision |
| --- | --- |
| `task-workspaces`, `task-worktrees` | Preserve all work, including ignored, untracked, failed, in-flight, detached and unpushed state. Immediate child directories must be 1–12 ASCII digits optionally prefixed `task-`. Other IDs or sidecar layouts need review; never guess a mapping. |
| `task-repos`, `base-manolo` | Keep mirrors, objects, local branches and checkout changes. A shared object store can be the only copy. |
| `rollout-backups` | Keep rollback material until independent restore and retention review. |
| `harness.sqlite` and `-wal`, `-shm`, `-journal` | Count metadata separately, retain together; never checkpoint, truncate or open a ledger. |
| `.npm/_cacache`, `.cache/mise` | Possible regeneration candidates only. Preserve even these until ownership, offline dependencies and rebuildability are established. Unrecognized cache siblings and scratch review directories fail closed. |
| `.local`, `.config`, `chrome`, `chromedeps`, `manolo` | Keep runtime, browser, configuration, stock stores, project, installs and private state. No blanket cache rule. |

Stock [homes](../helm/manolo/templates/homes.yaml) mount `/home/roam`. [Startup](../runtime/home.mjs) uses `manolo/project/state`, stock XDG data such as `.local/share/pi` and [managed installs](../updates/install.mjs) under `.config/pi` and `manolo/install`. Those trees are protected aggregates, not legacy Task directories. This is not a general scanner for every possible stock home layout.

No age threshold, branch name, pushed or merged marker establishes safety. Even a verified remote commit does not recover ignored files. Before considering a different policy, require independent current ownership and terminal-state proof, exclusion of active writers, exact recoverability of all local content, tested restore, an owner-reviewed loss report and separate explicit authorization. This tool cannot supply that evidence. Deletion and scheduling remain out of scope.

Run `python3 -B tools/retention_test.py -v` for [synthetic tests](../tools/retention_test.py). Mount-ID mismatch is simulated, not a privileged mount trial.
