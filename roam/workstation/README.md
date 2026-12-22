# W1 · Workstation access and non-Git Projects

`bash roam/workstation/run.sh` runs the W1 proof in the outer bubblewrap sandbox with stock Roam 1.11.0
from `roam/node_modules`, a synthetic `pi.ssh.host` backed by a disposable local sshd, and a non-Git `/work`
folder of documents. No real credentials, workstation, pods or external network are used.

It reuses `machines()` and `login()` from `roam/engineering/sandbox.mjs` and the scripted provider from
`roam/engineering/provider.mjs`. The shared sandbox selects `/workstation/fixture` for this scenario.

## What it proves

- Desktop creates the stock SSH host and non-Git Project, then steers a workstation tool call.
- A fresh phone-sized session joins the same conversation, steers an actual bash tool edit of `/work/notes.md`,
  and inspects the edited document in stock Files. Input/output SHA-256 hashes match the workstation's `sha256sum`.
- A phone Stop ends a long-running workstation command: its process lock is released and no completion marker lands.
- Taking the workstation offline makes the next workstation tool fail visibly with the SSH error; the home shell
  has no fallback file or `/work` copy. A **This device synthetic liveness control** continues; this is **NOT proof of
  remote cluster engineering**. After sshd returns, workstation work resumes with the edited document intact.
