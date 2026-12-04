// The Conversation context cut, applied where Pi builds the request.
//
// Pi Durable renders the system prompt and tool loadout, pins the transcript cutoff, then sends exactly those messages.
// Its own answer to a full context is a summarizing compaction, which this product does not do (GLOSSARY: Context cut).
// This module replaces it for a Conversation on a large-window model, with three pieces and no fork:
//
//   1. `ConversationContext`, a pod-local conversation document, marks the conversations this policy owns. The turn
//      admission writes it in the same commit as the turn (`src/worker.mjs`), so an opted-in conversation is opted in
//      before its first request and an ineligible one is unmarked again. Task-owned conversations copy their owner's
//      `pi.agent` document but never this one, so a Task execution is never marked - and `src/task-tools.mjs` already
//      clears any inherited compaction opt-out on every Task admission, which keeps `pi.agent` semantics as they were.
//   2. The `beforeRequest` hook of Pi's own generation task measures the messages it is about to send and, above the
//      high-water mark, replaces them for that attempt only. The replacement is Pi's own derived messages with the
//      oldest complete turns taken out (`src/conversation-context.mjs`). Nothing is written: the transcript, the raw
//      entries, the prompt and the tools stay exactly as Pi committed them, and no old turn is ever put back, because
//      every request is cut from the same durable history by the same monotone rule.
//   3. The `beforeCompact` hook declines a summarization for an opted-in conversation, so even a compaction Pi starts on
//      its own can never replace history with a synthetic turn.
//
// Why the request boundary and not a durable `head` marker: a head would make Pi's context derivation drop entries,
// which needs a durable write, and a hook cannot write. The only hook seam that can create a writing task is a round or
// run boundary (`afterTools`, `afterRun`), which cannot cover growth *inside* a run - the tool rounds that actually
// overflow a 500k window - so the request boundary would have to stay either way. A head also makes Pi rewrite the whole
// fixed prompt as a fresh baseline entry after every cut, and it would have to point into the middle of a round to be
// worth anything, which is exactly where a head orphans tool results and steers. The request seam cuts the rendered
// message list, where results are already ordered and every boundary can be checked directly, and it never touches
// committed history - so the owner's transcript, the Inbox preview, the owner-scoped turn lookup and the token ledger
// keep meaning what they meant.
//
// Scoping, deliberately:
//   - Only the model's own window decides eligibility (500k-1M inclusive, both marks as fractions of the usable input).
//     A conversation that switches to a smaller model is unmarked in that admission's commit, so Pi's ordinary behaviour
//     resumes; nothing global changes, and no other model's requests are touched.
//   - Pi's built-in compaction is disabled per conversation, not per model: `pi.agent` is the conversation's own
//     document, and the worker-wide `modelOverrides` are not used, so a Task on the same model keeps Pi's behaviour.
//   - A shared room is an ordinary Conversation in this respect. The cut is content-agnostic and can only forget, never
//     inject: the fixed room instructions survive in the system message, and losing old turns to a flood is strictly
//     weaker than letting a summarizer rewrite them. The room transcript stays in the turn store for its owner.
//   - A work-session child conversation is created and configured by `src/work-sessions.mjs`, never admitted through the
//     Conversation turn service, so it is never marked and keeps its existing (non-compacting) behaviour.
import { AgentDoc, CompactionTask, GenerationTask, LiveDoc, configure, defineDoc, defineExtension, hook } from '@earendil-works/pi-durable';
import { CONTEXT_RUN_PAGE, conversationContextBudget, planContextCut, readConversationContextConfig, runMessageCount, runStartIndex } from './conversation-context.mjs';

export const CONVERSATION_CONTEXT_EXTENSION = 'manolo-conversation-context';

/**
 * The conversations this policy owns. One flag, written by the turn admission that decides eligibility; its absence is
 * every conversation the worker did not opt in, including every Task execution.
 */
export const ConversationContext = defineDoc({
  kind: 'manolo.conversation-context',
  scope: 'conversation',
  version: 1,
  // Latest-only, like the pod's other conversation state: a fork starts from the initial value and Pi never rewinds
  // this policy with the agent.
  history: 'latest',
  fork: 'initial',
  initial: () => ({}),
  checkpointWhen: () => true,
});

// A run is bounded by its tool rounds; more entries than this in one run are left uncut rather than guessed at.
const PAGE = CONTEXT_RUN_PAGE;

/**
 * Install the extension in the worker's default selection. It carries no tool; every conversation the worker runs sees
 * the hooks, and only a marked one is affected.
 */
export function installConversationContext(registry, { config = readConversationContextConfig() } = {}) {
  const marked = async (api, context) => (await api.snapshot(ConversationContext, api.conversationId, context))?.cut === true;

  const extension = defineExtension({
    name: CONVERSATION_CONTEXT_EXTENSION,
    hooks: [
      hook(GenerationTask, {
        /**
         * A hook's ordinary throw is reported and the request is sent as Pi rendered it, so this stays total: every read
         * or count it cannot complete means "no cut", never a wrong cut and never a silent truncation of the run.
         */
        async beforeRequest({ messages }, api, context) {
          try {
            if (!(await marked(api, context))) return undefined;
            const model = pinnedModel(api, await api.snapshot(AgentDoc, api.conversationId, context));
            const budget = conversationContextBudget(model, config);
            if (!budget.eligible) return undefined;
            // The run in flight is never cut, so the boundary is where its own entries start; without proof of one,
            // nothing is.
            const live = await api.snapshot(LiveDoc, api.conversationId, context);
            const counted = await runMessageCount(live?.run?.first, (query, cursor) => api.entries(query, PAGE, cursor, context));
            const plan = planContextCut({ messages, protectedFrom: runStartIndex(messages, counted), budget });
            if (plan.kind === 'fit') return undefined;
            return { messages: plan.messages };
          }
          catch {
            // Fail closed: send what Pi rendered, so a request that no longer fits fails as an explicit provider
            // overflow instead of being cut on a decision this hook could not finish.
            return undefined;
          }
        },
      }),
      hook(CompactionTask, {
        // No summary for a conversation this policy owns. Declining is decided before any model request, so nothing is
        // spent on one and no synthetic turn is ever placed.
        async beforeCompact(_compaction, api, context) {
          try {
            return (await marked(api, context)) ? { kind: 'decline' } : undefined;
          }
          catch {
            return undefined;
          }
        },
      }),
    ],
  });
  registry.install(extension);

  // The marks follow a *resolved* model (`Models.getModel()`); a bare provider/model reference carries no window.
  const budgetFor = model => conversationContextBudget(model, config);

  return {
    extension,
    config,
    budget: budgetFor,
    /**
     * The admission seam: mark this Conversation for the cut, and take Pi's summarizing compaction out of its way, in the
     * admission's own commit. A model outside the policy unmarks it again and removes the inherited opt-out, so a
     * conversation that switched down to a smaller window gets Pi's ordinary behaviour back.
     */
    async admit(tx, conversationId, model) {
      const budget = budgetFor(model);
      const doc = await tx.doc(ConversationContext, conversationId);
      if (budget.eligible) doc.cut = true;
      else delete doc.cut;
      await configure(tx, conversationId, { compaction: budget.eligible ? { enabled: false } : null });
      return budget;
    },
  };
}

/**
 * The model this request was prepared with. Pi pins it from the conversation's agent at `prepare` and refuses a model
 * change while a run is live, so the stored reference at request time is the reference of this request.
 */
function pinnedModel(api, agent) {
  const ref = agent?.model;
  if (ref === undefined || typeof ref.provider !== 'string' || typeof ref.modelId !== 'string') return undefined;
  return api.models.getModel(ref.provider, ref.modelId);
}
