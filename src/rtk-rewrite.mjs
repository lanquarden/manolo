// Automatic RTK for shell commands.
//
// RTK has been in the image since 2026-11-30, but the agents never used it: of 15,025 bash calls in one pod's nine-day
// Task history, not one contained the word, and RTK's own savings history did not exist on that volume until it was
// probed by hand. The cause was reach rather than wording - explicit guidance only ever reached Task children and even
// there it was a suggestion. This extension applies RTK where it is worth applying, without the model having to remember.
//
// Why `rtk rewrite` rather than a rewrite table here: it is RTK's own answer to this (its Claude Code hook calls the same
// subcommand), so which commands have an equivalent, which constructs are left alone, and which are excluded by config
// stay RTK's business and follow its releases. The contract is deliberately easy to hold:
//   * 0 and 3 both print a rewrite. 3 means "the host has no allow rules covering it"; Manolo has no approval prompt, so
//     3 is as usable as 0.
//   * 1 prints nothing: no equivalent, or a construct RTK does not rewrite (`$(...)`, a file redirect), or a config
//     exclusion.
//   * 2 is a deny. Manolo's authority is its own, so this is treated exactly like 1: the command runs as written.
// Everything that is not a printed rewrite leaves the call untouched, and this hook never blocks, never throws and never
// waits longer than REWRITE_TIMEOUT_MS. A rewrite nobody can prove is not worth a refused command.
//
// Why the built-in tool task's `beforeTool` hook: it is the one place that sees a call before it runs, treats model-issued
// and nested (`codemode` script) calls alike, and can replace the arguments Pi records as the call's intent - so the
// transcript shows the command that actually ran. A wrapper on the `bash` tool would cover only the model's own calls and
// would have to be threaded through the coding-tools extension; a rewrite inside the execution environment would be
// invisible to the record. The existing timeout wrapper on that same tool is left as it is: it works, and this composes
// with it rather than replacing it.
//
// Three shells, one rule ("does the machine that will run it have RTK?"), three ways to know:
//   * the pod itself - RTK is in the image, and a development image without it is probed once and then left alone;
//   * a workspace target (`MANOLO_REMOTE_ENVS`) - the `bash` tool runs on that machine, so `command -v rtk` is asked of it
//     once per target per process and the answer is kept;
//   * a paired runtime (`runtime_exec`) - the companion on that machine reports the version it found on every poll, and
//     `src/worker-device.mjs` keeps the latest per device.
// The rewrite itself is always computed here, with this pod's RTK: it is a pure text transform, so the pod needs no round
// trip to ask a machine what it would do.
import { spawn } from 'node:child_process';
import { defineExtension, hook, ToolTask } from '@earendil-works/pi-durable';
import { WorkspaceTarget } from './remote-env.mjs';

export const RTK_REWRITE_EXTENSION = 'manolo-rtk-rewrite';

// The one prompt text every shell-capable session gets: chat runs here, Task children through `src/task-tools.mjs`. Both
// need the same two facts - the shell rewrites itself, and there is a way to ask for the exact bytes - or the model will
// either keep prefixing `rtk` or misread compacted output as a broken command.
export const SHELL_GUIDANCE = 'Shell commands are rewritten to their RTK equivalents where RTK has one (for example `git status`, `rg`, `ls`, `cat` or `kubectl`), so write the plain command rather than prefixing `rtk` yourself, and expect compacted output. When you need byte-exact output - a patch, a checksum, a diff you will apply - run the command verbatim by escaping its name with a backslash (`\\git diff`).';

// A rewrite runs before the command it rewrites, so it is bounded hard: a slow or wedged RTK costs a skipped rewrite and
// never a delayed shell. A normal invocation is a few milliseconds.
export const REWRITE_TIMEOUT_MS = 2_000;
// Longer than this is a script rather than one of the verbose commands RTK is for, and not worth an exec of its own.
const MAX_COMMAND = 32_000;
const REWRITE_EXITS = new Set([0, 3]);

/**
 * Run `rtk <args>` and report its exit code and stdout. A missing binary, a spawn failure and a timeout are all
 * `exitCode: null`: the caller treats every one of them as "no rewrite".
 */
function runRtk(args, { timeoutMs = REWRITE_TIMEOUT_MS } = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn('rtk', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve({ exitCode: null, stdout: '' });
      return;
    }
    let stdout = '';
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ exitCode: null, stdout: '' });
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', text => {
      // A rewrite is at most the command back, so anything larger is RTK explaining itself; keep the bound, not the text.
      if (stdout.length <= MAX_COMMAND * 2 && typeof text === 'string') stdout += text;
    });
    child.once('error', () => finish({ exitCode: null, stdout: '' }));
    child.once('close', code => finish({ exitCode: typeof code === 'number' ? code : null, stdout }));
  });
}

/**
 * The command RTK would run for `command`, or `undefined` when it has no rewrite to offer. A command that comes back
 * unchanged (RTK's answer for something already in RTK form) is not a rewrite either. `run` is injected so a test can pin
 * the exit-code contract without a shell.
 */
export async function rewriteCommand(command, { run = runRtk, timeoutMs = REWRITE_TIMEOUT_MS } = {}) {
  if (typeof command !== 'string' || !command.trim() || command.length > MAX_COMMAND) return undefined;
  const result = await run(['rewrite', command], { timeoutMs });
  if (!result || !REWRITE_EXITS.has(result.exitCode)) return undefined;
  const rewritten = String(result.stdout ?? '').trim();
  return rewritten === '' || rewritten === command.trim() ? undefined : rewritten;
}

/**
 * The `beforeTool` handler, with every outbound dependency injected. It answers one question per call - may this command
 * be rewritten at all? - and then asks RTK. All probes are asynchronous and cached by the caller; nothing here throws.
 */
export function rtkRewriter({
  rewrite = command => rewriteCommand(command),
  podHasRtk = async () => false,
  chosenTarget = async () => undefined,
  targetHasRtk = async () => false,
  deviceRtk = () => undefined,
} = {}) {
  async function machineHasRtk(call, api, context) {
    if (call.name !== 'bash' && call.name !== 'runtime_exec') return false;
    // The rewrite is computed here, so a pod without RTK can rewrite nothing.
    if (!(await podHasRtk())) return false;
    if (call.name === 'runtime_exec') {
      const target = call.arguments?.target;
      return typeof target === 'string' && Boolean(deviceRtk(target));
    }
    const target = await chosenTarget(api, context);
    return target === undefined ? true : targetHasRtk(target, api, context);
  }

  return async function beforeTool(call, api, context) {
    try {
      const command = call.arguments?.command;
      if (typeof command !== 'string' || !command.trim() || command.length > MAX_COMMAND) return undefined;
      if (!(await machineHasRtk(call, api, context))) return undefined;
      const rewritten = await rewrite(command);
      if (rewritten === undefined) return undefined;
      return { arguments: { ...call.arguments, command: rewritten } };
    } catch {
      // A hook that throws blocks the call. No rewrite is worth refusing a shell command for.
      return undefined;
    }
  };
}

/**
 * Installs the rewrite for every conversation this worker runs - chat, Task children and `codemode` scripts - without
 * writing any conversation's agent document. `deviceRtk(name)` is read at call time, so the device surface may be created
 * after this installs; a `runtime_exec` call cannot arrive before it exists.
 */
export function installRtkRewrite(registry, { deviceRtk = () => undefined, remoteTargets, run = runRtk } = {}) {
  // `undefined` until asked. A development image without RTK is asked once and then left alone, so a missing binary costs
  // one failed spawn per process rather than one per command.
  let localRtk;
  const podHasRtk = () => {
    localRtk ??= run(['--version']).then(result => result.exitCode === 0);
    return localRtk;
  };
  // The conversation's chosen machine, if it chose one this worker is configured for. The `bash` tool runs in that
  // machine's environment when it does (`settings.env` in `src/worker.mjs`), and in the pod otherwise.
  const chosenTarget = async (api, context) => {
    if (!remoteTargets || remoteTargets.names().length === 0) return undefined;
    try {
      const name = (await api.snapshot(WorkspaceTarget, api.conversationId, context))?.name;
      return typeof name === 'string' && remoteTargets.has(name) ? name : undefined;
    } catch {
      return undefined;
    }
  };
  // Asked once per target and kept: a machine's tooling does not change under a pod, and the answer only decides whether
  // commands are rewritten. A probe that failed is not kept, so the next conversation over the same target asks again.
  const targetRtk = new Map();
  const targetHasRtk = (name, api, context) => {
    let checked = targetRtk.get(name);
    if (checked === undefined) {
      checked = (async () => {
        try {
          const result = await remoteTargets.envFor(name, api.conversationId).exec('command -v rtk', undefined, context);
          return Boolean(result?.ok && result.value?.exitCode === 0);
        } catch {
          targetRtk.delete(name);
          return false;
        }
      })();
      targetRtk.set(name, checked);
    }
    return checked;
  };

  const rewriteHook = hook(ToolTask, {
    beforeTool: rtkRewriter({ podHasRtk, chosenTarget, targetHasRtk, deviceRtk, rewrite: command => rewriteCommand(command, { run }) }),
  });
  const extension = defineExtension({ name: RTK_REWRITE_EXTENSION, hooks: [rewriteHook] });
  registry.install(extension);
  return extension;
}
