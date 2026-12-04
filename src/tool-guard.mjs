// The worker-wide guard on tool dispatch for a machine-only run.
//
// A durable Task status update can start a run in an idle Conversation with no user behind it (the receiver in
// `src/worker.mjs` admits it with `whenBusy: 'steer'`). Such a run inherits whatever tool configuration the conversation's
// previous owner run left stored - coding, browser, MCP, runtime, code mode - so "answer with a status" could otherwise
// become an unattended coding or browsing session the owner never asked for. The authority fences in `work-sessions.mjs`,
// `task-tools.mjs` and `worker-runtime.mjs` already refuse those tools for a run with no real input, but a tool that does
// not consult that authority (an ordinary mutating tool, an MCP call, a nested call) would still execute. This hook closes
// that gap at dispatch: every tool call of a run whose placed inputs are *all* positively verified internal
// `manolo.task-update` steers is blocked, and the model can still compose a text status answer.
//
// The predicate is the shared verifier in `src/run-inputs.mjs`, not a `requestId` prefix test: placement, request id, entry,
// conversation and event id are read exactly as the authority resolver reads them. A genuine owner run, a Task execution,
// a mixed owner-and-update run, and any run with an input this verifier cannot place or match are left exactly as they are.
// The guard only refuses; it never grants authority, and it changes no conversation's agent document or tool selection.
//
// `beforeTool` is the Pi Durable hook of the built-in tool task, and it covers model-issued and nested calls
// (`ToolHookCall.parent`). A hook is resolved from the *selected* extensions of the conversation, so the worker installs
// this extension in the registry before `Harness.open()` and leaves it in the worker's default selection: it is selected
// for every conversation the worker runs, including Task-owned children, without an AgentDoc write.
import { defineExtension, hook, LiveDoc, ToolTask } from '@earendil-works/pi-durable';
import { machineUpdateOnlyRun } from './run-inputs.mjs';

export const TOOL_GUARD_NAME = 'manolo-machine-run-guard';
const BLOCK_REASON = 'This run carries only Manolo Task status updates, not a message from the owner, so no tool call runs. '
  + 'Answer with a short status based on the updates already in this conversation.';

export function installToolGuard(registry) {
  // Late-bound, as the work-session and Task extensions are: the hook needs the harness's submission reads, and the
  // registry is built before `Harness.open()`. No run exists before that attach, so an unattached guard observes nothing;
  // the authority fences of the tools that have one still apply in that brief window.
  let harness;
  const guard = hook(ToolTask, {
    async beforeTool(_call, api, ctx) {
      if (!harness) return undefined;
      try {
        // `api.entry()` is the committed entry reader this hook already offers. Submissions are not documents, so they
        // come from the harness by the same identity a transaction read would use; without that read nothing is
        // machine-only.
        const inputs = (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run?.inputs;
        const reader = {
          entry: id => api.entry(id, ctx),
          submission: async id => {
            const submission = await harness.submission(id, ctx);
            return submission?.status(ctx);
          },
        };
        if (!(await machineUpdateOnlyRun(reader, api.conversationId, inputs))) return undefined;
      } catch {
        // A read that failed is not positive verification: this guard adds no refusal it cannot prove, and the authority
        // fences of the tools that have one still apply.
        return undefined;
      }
      return { block: BLOCK_REASON };
    },
  });
  const extension = defineExtension({ name: TOOL_GUARD_NAME, hooks: [guard] });
  registry.install(extension);
  return {
    extension,
    attach(openHarness) { harness = openHarness; },
  };
}
