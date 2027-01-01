# Interactive Inbox previews — owner decision (#51)

**Proposal only.** Keep [Today’s inert report cards](../assistant/report-cards.md) as the default. Screenshots and pre-rendered diagrams are cheap, reproducible evidence for layout and copy; they cannot demonstrate focus, navigation or changing form state. For those questions only, consider a disposable remote browser. Do not add a report iframe, evaluate Mermaid or HTML in the home, fetch report URLs or change Chat.

## Proposed boundary

1. A trusted host control, never report markup, offers **Open synthetic demo** for an owner-reviewed immutable bundle digest bound to this home, report and revision. Show the project, expiration and “demo only — never enter secrets”. Require explicit confirmation and fresh owner authorization; reading, sharing, refreshing or following a link cannot launch it. Reject changed or unavailable artifacts. No preview by default.
2. Trust the launcher, isolation platform and constrained viewer, not project code, dependencies or displayed content. Accept only a bounded static export with invented fixtures and local mock responses, for Manolo or another web app. No checkout, build hooks, live backend or credentials. Start a fresh sandboxed browser in a disposable microVM with a read-only bundle, ephemeral profile and CPU, memory and time limits. No shared mounts, agent workspace, host sockets, Manolo cookies, API or storage. No network interface or forwarding; only a guest-local fixture server. A separate origin alone would not block outbound traffic.
3. Outside the signed-in workspace, a trusted, visibly labelled viewer receives bounded pixel frames only and sends pointer and navigation events or preset synthetic values. No opener, arbitrary typing, clipboard, uploads, downloads, external navigation or generic tunnel. Authorize the viewer connection per owner and instance; never expose its credential to the guest. The demo cannot submit feedback or approve work.
4. Stop on close, disconnect, revocation, report replacement, two minutes idle or ten minutes absolute, whichever comes first. Fence the stream first. An independent lease reaper destroys orphaned guests, disks and profiles even after launcher restart. No resume. Retain only minimal lifecycle metadata, not frames or inputs. If isolation or cleanup cannot be established, deny launch and keep the static report.

## Verification plan before any rollout

Use two invented owners and a sealed lab with fake home, API, DNS and network sinks, never real services. Require independent observation outside the guest:

- Open a hostile report and reload it: zero launches, scripts or external requests. A valid explicit launch lets the owner tab through a mock form and change a synthetic result. Confirm the trusted stop control stays visible.
- Seed distinct dummy markers in each fake home, browser profile and workspace. Check guest storage and mount inventory, blocked API, WebSocket, DNS, metadata and private-address probes, and zero traffic at sinks. Verify the probes against an isolated positive-control sink so silence is meaningful.
- Reject swapped owner, digest, stale launch, second viewer and cross-instance access. Exercise resource limits, disconnect, revoke, advance both clocks and crash the launcher. Assert stream denial, no surviving guest or volume, and an empty next profile.

Owner review: is click-through worth operating a separate isolation service and accepting pixel-based deception risk? Until separately approved and independently verified, retain static evidence only.
