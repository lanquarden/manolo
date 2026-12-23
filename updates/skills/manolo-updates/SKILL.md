---
name: manolo-updates
description: Check or refresh the signed Manolo capabilities in this personal home when asked to update Manolo, try the latest channel release or check the installed version.
---

Run `manolo-update status` on **This device**, not on an SSH target. Report the channel, active digest, installed versions and last outcome.

Use `manolo-update check` to validate the configured release without applying it. When asked to install it, run `manolo-update apply` and verify the resulting digest with `manolo-update status`. These commands operate only on this home and its configured channel. A pin cannot be overridden. If rejected, report the reason and ask the operator to review the release or grants. Never alter the policy, release files or signing keys.
