# Worker tools and integrations

## Shell and file tools

Workers offer `read`, `write`, `edit`, and `bash` by default. To turn them
off, set Helm `agents.<id>.codingTools: false` or `MANOLO_CODING_TOOLS=0`.
Relative paths start in `<MANOLO_DATA_DIR>/workspace` (`/data/workspace` in
the image), on the worker's own persistent volume. `read` resizes oversized
images for the model, converts BMP to PNG, and substitutes a placeholder for
text-only models.

The shell defaults to a 30-minute timeout. Set `MANOLO_BASH_TIMEOUT_SECONDS`
(1–86400) to override it. The shell gets `PATH`, `HOME`, `USER`, `SHELL`,
`TMPDIR`, `LANG`, `LC_ALL`, `TERM`, and approved names from
`MANOLO_BASH_ENV` (Helm `agents.<id>.bashEnv`). The worker token, provider
key, and variables referenced by MCP servers are excluded.

**This is not a sandbox.** A command has the runtime user's file permissions
and the pod's network access. The environment allowlist does not isolate
credentials from a shell that can read process state. Use trusted workers
and integrations. Enforce file and network boundaries outside the worker.

## Agent instructions and skills

Set non-secret instructions (up to 4,000 UTF-16 code units) with Helm
`agents.<id>.instructions` or `MANOLO_AGENT_INSTRUCTIONS`. A Helm change
rolls only that worker; new turns adopt the instructions without clearing
history. Pi Durable stores these instructions per conversation, so admitting
a fresh turn can also update instructions for queued work.

For private turns, the worker discovers skills under `.agents/skills` from
the workspace up to its Git root. Each skill needs a `SKILL.md` with `name`
and `description` frontmatter. The worker summarizes repo and pod skills in
a bounded section so the model can read the relevant skill when needed.
Use [Global context](global-context.md) to edit the pod-wide instructions
and skills without a restart. Room turns don't get the private skills list.

## Shared Chromium

Set `agents.<id>.browser.enabled: true` and pin a `jlesage/chromium` digest
in `agents.<id>.browser.image`. This adds a headed Chromium sidecar and
recreates that worker. It is not available on fixture workers.

The agent drives Chromium over loopback DevTools with `browser_open`,
`browser_snapshot`, `browser_click`, `browser_type`, `browser_key`,
`browser_screenshot`, and `browser_tabs`. Snapshot refs such as `e7` are
for the latest snapshot; screenshots appear as JPEGs in the transcript.
The signed-in owner can watch and interact in the same window using the
**Browser** tab. The relay proxies its own agent's desktop at `/desktop/`
without a separate public route. The chart sets `MANOLO_BROWSER_URLS` on
the relay and `MANOLO_BROWSER_CDP` on the worker.

The sidecar has its own 2 GiB limit and profile claim mounted at `/config`.
Treat that PVC like credentials: cookies, logins, and restored tabs survive
restarts.

## MCP servers

Each worker reads `mcp.json` from its data volume. Helm's
`agents.<id>.mcpServers` only seeds a fresh volume; edit the live file in
**Dashboard → MCP servers** or with the worker's file tools. Valid changes
apply without a restart. Invalid config leaves the prior set running; an
unreachable server only removes access to its own tools.

```json
{
  "mcpServers": {
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/data/workspace"] },
    "docs": { "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer ${MCP_DOCS_TOKEN}" } }
  }
}
```

- **Transport:** use `command`, `args`, `env`, and `cwd` for stdio, or
  `url` and `headers` for Streamable HTTP. `${NAME}` in `env` and
  `headers` resolves from the worker environment. Stdio servers don't
  inherit the worker's environment; referenced values are redacted from
  transcripts.
- **Exposure:** `direct` declares a tool to the model, `deferred` makes it
  searchable with `tool_search`, `codemode` makes it available only to
  scripts, and `hidden` hides it. `toolExposure` overrides per tool name
  or `prefix*`. Set `agents.<id>.codemode: true` to offer code mode even if
  no server requests it. Scripts can also call enabled file and shell tools.
- **OAuth:** set Helm `publicUrl` (`MANOLO_PUBLIC_URL`) to the relay's
  public origin. Sign in using the workspace's authorization link; the
  callback at `/mcp/oauth/callback` forwards to that owner's worker. Use
  `oauth: { clientId, clientSecret, scope }` for a pre-registered client.
  Otherwise registration is dynamic. Tokens persist in `mcp-auth.json`.
- **Results:** Manolo bounds text results and saves oversized output under
  `mcp/` in the workspace. Images appear in tool transcripts. Only tools
  with the server's `readOnlyHint` are treated as replay-safe.

## Workspace targets over SSH

A workspace target moves `read`, `write`, `edit`, and `bash` to another
machine while conversation state and model credentials stay in the pod.
The target persists for that conversation; a new conversation starts in the
pod. The agent can call `workspace_targets` to list targets and
`workspace_target {"name":"pod"}` to return to the container.

The transport is [pi-env](https://www.npmjs.com/package/@earendil-works/pi-env),
which deploys a SHA-256-verified daemon over SSH and checks the host key
against the worker's known-hosts file. The remote user's permissions are
the boundary. This is separate from [paired Linux runtimes](../pilots/RUNTIME.md),
where `runtime_exec` requests a single command on a paired machine.

```yaml
agents:
  primary:
    remoteEnvs:
      builder:
        kind: ssh
        host: builder
        user: build
        cwd: /home/build
        knownHostsFile: /data/ssh/known_hosts
        identityFile: /data/ssh/id_ed25519
```

Provision a dedicated SSH key for the target account. Put its private key
on the worker's own volume as the runtime user with owner-only permissions:

```sh
kubectl -n manolo exec -i manolo-primary-<pod> -- sh -c 'umask 077; mkdir -p /data/ssh && cat > /data/ssh/id_ed25519 && chmod 600 /data/ssh/id_ed25519' < ~/.ssh/manolo-builder
kubectl -n manolo exec manolo-primary-<pod> -- node src/remote-env.mjs list
kubectl -n manolo exec -it manolo-primary-<pod> -- node src/remote-env.mjs trust builder
```

Compare the displayed fingerprint with the host's key through a trusted
channel before accepting it. Unknown or changed keys are refused.
Only `cwd`, `knownHostsFile`, and `identityFile` can reference worker
environment variables. For local testing, `kind: local` runs the daemon over
a pipe without SSH.
