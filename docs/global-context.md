# Global context

Open **Capabilities → Global context** while signed in to the agent you want to change. Edit `AGENTS.md` for shared guidance, or add `.agents/skills/<name>/SKILL.md` and any supporting text files. **Save changes** publishes the bundle; **Restore previous revision** swaps back to the previous saved bundle. A stale editor cannot overwrite another save. Review shared guidance and scripts before importing or uploading them.

## Import workstation skills

Run the exporter locally from the Manolo checkout:

```sh
node tools/export-global-context.mjs > /tmp/manolo-global-context.json
```

In the editor, paste the JSON into **Import JSON**, import into the draft, review, and save. Include `--agents-md FILE` only if you want to share that guidance with the selected agent. The exporter allowlists portable skills and their supporting files; workstation-only skills are not exported. Scripts are saved as text, not made executable; invoke them with the appropriate interpreter. The exported `statechart` launcher uses `sh` and needs Java/TLC (installed by mise on first use if not already present).

## When edits apply

- New private turns use the active revision. If the current conversation is still busy on an old revision, wait for it to finish before sending the next turn. Retries and in-flight turns keep their existing revision and file paths.
- Worker rules and the selected Blueprint take precedence over `AGENTS.md`. The skill inventory takes workspace and repository entries first when names collide. A skill with `disable-model-invocation: true` is only offered when the owner begins a private turn with `/skill:<name>`. Global skill files are offered only with a `read` tool.
- A [Task Blueprint](tasks/blueprints.md) can opt in with `"globalContext": true`. New Tasks pin the active revision (or no context before the first save). Shared rooms never receive this bundle.

The worker stores context in `$MANOLO_DATA_DIR/global`, beside its other state. A save publishes one complete revision atomically. Each bundle allows up to 128 text files, 64 KiB per file, and 256 KiB total; `AGENTS.md` is limited to 4,000 characters. Up to 128 revisions are retained to keep durable pins valid; when full, the editor refuses new revisions rather than silently evicting one. Back up this directory with the rest of the worker data. Edit through the owner UI or API, not by modifying revision files in place.

This is per-agent data, not GitOps configuration. The relay authenticates and routes the request but stores nothing. An agent's own shell and volume are inside the same trust boundary: the owner editor is not a sandbox against that agent's shell.
