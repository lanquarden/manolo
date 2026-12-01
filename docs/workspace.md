# Use the web workspace

## Sign in

Open the relay URL. The `/login` page signs you in to the worker assigned to
your account. Signing out revokes the session; a relay restart signs everyone
out. Basic Auth remains available for scripts. Use HTTPS for shared access.

The relay uses an in-memory `HttpOnly`, `SameSite=Strict` session cookie with
`Secure` enabled by default. It throttles failed sign-in attempts per address
after ten failures in ten minutes.

### Gateway sign-in

Set Helm `webProxyAuthHeader` (or `MANOLO_PROXY_AUTH_HEADER`) to the identity
header your authenticating gateway sets, for example `x-auth-request-user`.
The header must name a configured owner; duplicate headers are refused. This
bypasses the sign-in form. Enable it only when the gateway strips any
client-supplied copy, sets the verified identity, and is the only way to reach
the relay.

## Chat

- **Queued** means the worker hasn't accepted the turn yet; **Running** means
  it has. The workspace retries a pending submission after reload. Worker
  restart on the same volume preserves admitted turns.
- While the agent runs, chat shows streamed text, a collapsed reasoning block,
  tool status and output, and model retry notices. Live snapshots are bounded,
  redacted, and not stored. Completed turns keep bounded tool details (including
  edit patches and images) in expandable cards.
- Reload to see the latest 30 web turns. Messaging transcripts stay separate.
  Finished replies render Markdown and [Mermaid diagrams](https://github.com/obsidianmd/pele).
  Raw HTML isn't interpreted, and remote images appear as text and links.
  Change the palette from the sidebar: dark, Solarized Light, or Solarized Dark.

For longer work, see [Work sessions](work-sessions.md) and [Tasks](tasks/README.md#use-tasks).
Telegram and Discord receive reply text, not the live view or tool transcript.

## Dashboard

Open **Dashboard** to edit or preview a draft. The agent can also save a draft
with `write_dashboard_draft`. Drafts and published revisions live in the
agent's pod. Publishing and rollback require owner approval for the selected
revision; the relay signs that approval and validates the content before
serving it. Only plain-text headings and notes are rendered, not generated
HTML, scripts, actions, or URLs.

Use the **MCP servers** card to manage [MCP configuration](worker-tools.md#mcp-servers).
If an agent has [Chromium enabled](worker-tools.md#shared-chromium), open
**Browser** to watch or use its shared window.

## Capabilities

Open **Capabilities** to inspect the agent's instructions, installed tools
and their extensions, work Blueprints, `AGENTS.md` files, and discovered skills.
Use [Global context](global-context.md) to edit the pod-wide `AGENTS.md` and
skills for this agent; changes apply to the next new private turn.
