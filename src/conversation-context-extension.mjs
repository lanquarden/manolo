// The Conversation context cut, applied as one durable `head` entry.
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
//   2. The `beforeRequest` hook of Pi's own generation task measures the committed context it is about to send and, over
//      the high-water mark, commits one `pi.system` entry whose `head` is the first entry of a retained, completed run
//      and whose `model` carries the system messages the dropped runs contributed. It then sends the messages Pi derives
//      from that marker, so the request the model receives is the persisted context and not a substitute for it. A
//      request that cannot fit even after that maximal cut is never sent: the host `Models` adapter (`wrapModels()`)
//      answers the marked attempt with Pi's own overflow error instead.
//   3. The `beforeCompact` hook declines a summarization for an opted-in conversation, so even a compaction Pi starts on
//      its own can never replace history with a synthetic turn.
//
// Why a durable `head` and not a per-attempt rewrite of the message list:
//   - A rewrite decides again on every request, against the full raw history, so a restart, a retry, a wider mark, or a
//     model switch below the range puts back turns the owner was told were evicted. A `head` is committed once and Pi's
//     own context derivation then applies it; nothing can resurrect a dropped prefix, and nothing re-decides it.
//   - The hook can write: `Harness.commit()` runs on the session line, and the hook runs off it (as `src/tool-guard.mjs`
//     already reads through a late-bound harness). It writes one entry and nothing else - no summary, no rewrite of a
//     retained turn, no deletion.
//   - The cut still happens where the growth is: inside a run, at its tool rounds. The current run is protected by its
//     own `pi.live.run.first`, which can precede the newest messages the run carries - and is itself the largest legal
//     boundary, because everything before it belongs to completed runs.
//   - Which entries may start a cut is proven, not inferred: the conversation's settled (`done`) input submissions are
//     grouped by their answer (`settledRunStarts()`), so a continuation Pi appended, a failed run, or a machine input are
//     each handled by what they are rather than by the shape of the message before them.
//
// The marker is a real `pi.system` entry, the same kind Pi writes itself: `planSystemEntries()` sees a prompt entry after
// the head and keeps its minimal-patch path, so the carried system messages replay to exactly the sections and tools in
// force and a later Blueprint or tool change is the one patch Pi would write anyway. It takes one more entry to be
// exact: the planner's minimal-patch path needs a `pi.system` entry *after* the head, and the marker is the head, so the
// cut commits a zero-contribution one (`ContextCutBaseline`, `model: []`) directly after it - otherwise the next
// `prepare` would write Pi's complete baseline over the marker's carried messages and that one request would carry
// different system messages from the request at the cut. Nothing emits a synthetic message of its own: the marker
// contributes the system messages that were already in the request and the baseline contributes none.
//
// Scoping, deliberately:
//   - Only the model's own window decides eligibility (500k-1M inclusive, both marks as fractions of the usable input).
//     A conversation that switches to a smaller model is unmarked in that admission's commit, so Pi's ordinary behaviour
//     resumes - while the cut already committed stays applied, because it is part of the conversation's history.
//   - Pi's built-in compaction is disabled per conversation, not per model: `pi.agent` is the conversation's own
//     document, and the worker-wide `modelOverrides` are not used, so a Task on the same model keeps Pi's behaviour.
//   - A shared room is an ordinary Conversation in this respect. The cut is content-agnostic and can only forget, never
//     inject: the fixed room instructions survive in the marker's carried system messages, and losing old turns to a
//     flood is strictly weaker than letting a summarizer rewrite them. The room transcript stays in the turn store.
//   - A work-session child conversation is created and configured by `src/work-sessions.mjs`, never admitted through the
//     Conversation turn service, so it is never marked and keeps its existing (non-compacting) behaviour.
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { AgentDoc, CompactionTask, GenerationTask, LiveDoc, configure, defineDoc, defineEntry, defineExtension, hook } from '@earendil-works/pi-durable';
import { contextRequestTokens, conversationContextBudget, planContextCut, readConversationContextConfig, settledRunStarts } from './conversation-context.mjs';

export const CONVERSATION_CONTEXT_EXTENSION = 'manolo-conversation-context';

/**
 * The entry that moves the conversation's context head. It is a real `pi.system` entry - the kind Pi's own prompt
 * planner writes - carrying `head` (where the active context starts) and the system messages the dropped runs
 * contributed. `data.cut` marks it as this policy's own for inspection; Pi reads only `kind`, `model`, and `head`.
 */
export const ContextCutEntry = defineEntry('pi.system');

/**
 * The zero-contribution `pi.system` entry committed directly after a cut marker. Pi's prompt planner takes its
 * minimal-patch path only when the range holds a `pi.system` entry *after* the head marker, and the marker itself is the
 * head - so without this entry the next `prepare` writes a complete baseline (with edits omitting the marker's carried
 * messages) and the request's system messages change for one attempt. It carries no message at all (`model: []`), so it
 * contributes nothing to the request; it only keeps the planner patching, exactly as it was before the cut.
 */
export const ContextCutBaseline = defineEntry('pi.system');

/**
 * The conversations this policy owns. One flag, written by the turn admission that decides eligibility; its absence is
 * every conversation the worker did not opt in, including every Task execution. `overflow` is the explicit record of a
 * request that even the maximal cut could not fit, so a surface can report it instead of an unexplained failed turn.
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

// One page of the entry scan that proves nothing model-facing landed between the committed read and the cut's commit.
const APPEND_PAGE = 128;
const APPEND_MAX_PAGES = 4;
// One page of the submission scan that proves which entries start a completed run. A conversation has one submission per
// turn, so this scan is the same order as the context read it precedes, and only ever runs at a crossing.
const SUBMISSION_PAGE = 512;

/**
 * Install the extension in the worker's default selection. It carries no tool; every conversation the worker runs sees
 * the hooks, and only a marked one is affected. The harness is attached after `Harness.open()` (as `src/tool-guard.mjs`
 * does), because the hook writes and reads through the session; no run exists before that attach.
 */
export function installConversationContext(registry, { config = readConversationContextConfig() } = {}) {
  let harness;
  let storage;
  // The messages of a request this installation refuses to send, with the reason to report. Identity-keyed, so marking
  // never copies or mutates anything a request carries: the generation task spreads the array it was handed, which keeps
  // every message's identity, and only this installation's own marked copy can ever be found in it.
  const rejected = new WeakMap();
  const marked = async (api, context) => (await api.snapshot(ConversationContext, api.conversationId, context))?.cut === true;

  const extension = defineExtension({
    name: CONVERSATION_CONTEXT_EXTENSION,
    hooks: [
      hook(GenerationTask, {
        /**
         * A hook's ordinary throw is reported and the request is sent as Pi rendered it, so this stays total: every read
         * or write it cannot complete means "no cut", never a wrong cut and never a silent truncation of the run.
         */
        async beforeRequest({ messages }, api, context) {
          if (!harness) return undefined;
          try {
            if (!(await marked(api, context))) return undefined;
            const model = pinnedModel(api, await api.snapshot(AgentDoc, api.conversationId, context));
            const budget = conversationContextBudget(model, config);
            if (!budget.eligible) return undefined;
            // A run in flight is protected by its own first entry; without proof of one nothing may be cut, because the
            // request would risk dropping a tool call, a result, or a steered input of the run being answered.
            const live = await api.snapshot(LiveDoc, api.conversationId, context);
            if (live?.run?.first === undefined) return undefined;
            const conversation = await harness.conversation(api.conversationId, context);
            if (conversation === undefined) return undefined;
            const view = await conversation.context(context);
            // Under the mark the request is Pi's own, so nothing is decided and no submission is scanned for a cut.
            if (contextRequestTokens(view) < budget.high) return undefined;
            const runStarts = await completedRuns(api.conversationId, context);
            if (runStarts === undefined) return undefined;
            const plan = planContextCut({ view, budget, runFirst: live.run.first, runStarts });
            if (plan.kind === 'fit') return undefined;
            // The request Pi is about to send must be the committed context this decision was made on. A read that
            // raced a model-facing write decides nothing.
            if (!sameMessages(view.messages, messages)) return undefined;
            if (plan.kind === 'overflow') {
              // Even the maximal cut leaves the request over the usable input. Nothing protected is dropped to make it
              // fit, and the request is never sent: the attempt carries a marked copy of the smallest honest request and
              // the host's `Models` adapter (`wrapModels`) answers it with Pi's own explicit overflow. A provider that
              // would clamp, truncate, or silently accept it never sees it, and Pi never retries an overflow.
              let attempt = messages;
              const committed = plan.head === undefined ? false : await commitCut(api, view, plan, budget, context);
              if (committed === true) attempt = await sentAfterCut(conversation, plan, context);
              else await recordOverflow(api, plan, budget, context);
              return refuse(attempt, overflowDetail(model, plan, budget));
            }
            if (plan.head === undefined) return undefined;
            const committed = await commitCut(api, view, plan, budget, context);
            if (committed !== true) return undefined;
            // The attempt sends exactly the context the cut just committed. If that read cannot be completed the planned
            // projection is sent instead - never the uncut request, which would contradict a cut that is now durable.
            return { messages: await sentAfterCut(conversation, plan, context) };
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

  /** Commit the cut, or report that the observation it was decided on is no longer current. */
  async function commitCut(api, view, plan, budget, context) {
    const observed = { head: view.head?.id, tail: view.entries.at(-1)?.id };
    const written = await harness.commit(async tx => {
      // The same run is still answering, and its context has not moved under the decision.
      const current = await tx.doc(LiveDoc, api.conversationId);
      if (current?.run?.taskId !== api.taskId) return false;
      const head = await tx.latestHeadMarker(api.conversationId);
      if (head?.id !== observed.head) return false;
      const tail = await tx.latestEntryId(api.conversationId);
      if (tail !== observed.tail && !(await appendedDisplayOnly(tx, api.conversationId, observed.tail))) return false;
      // Read before the entry append: a cut that had to drop every eligible run to fit is worth remembering next to it.
      const doc = plan.kind === 'overflow' ? await tx.doc(ConversationContext, api.conversationId) : undefined;
      // The dropped runs keep their entries, their owner-scoped lookup, and the ledger; only the active context moves.
      await tx.appendEntry(ContextCutEntry, api.conversationId, {
        head: plan.head,
        model: plan.carrier,
        data: { cut: true, head: plan.head, runs: plan.runs, before: plan.before, estimate: plan.after },
      });
      // A zero-contribution prompt entry after the head, so the next `prepare` keeps patching instead of rewriting the
      // complete baseline over the marker's carried messages. Committed after the marker: its ID is what makes it later
      // than the head.
      await tx.appendEntry(ContextCutBaseline, api.conversationId, { model: [] });
      if (doc !== undefined) doc.overflow = { at: plan.head, estimate: plan.after, usable: budget.usable };
      return true;
    }, context);
    return written === true;
  }

  /** Best effort: the request is already the smallest honest one, so a record that fails changes no decision. */
  async function recordOverflow(api, plan, budget, context) {
    await harness.commit(async tx => {
      const doc = await tx.doc(ConversationContext, api.conversationId);
      const at = await tx.latestEntryId(api.conversationId);
      if (doc.overflow !== undefined && doc.overflow.at === at && doc.overflow.estimate === plan.after) return;
      doc.overflow = { at, estimate: plan.after, usable: budget.usable };
    }, context).catch(() => {});
  }

  /** The context the attempt sends after a committed cut: Pi's own derivation, or the plan's projection if that read fails. */
  async function sentAfterCut(conversation, plan, context) {
    try {
      return (await conversation.context(context)).messages;
    }
    catch {
      return plan.messages;
    }
  }

  /**
   * The messages of a request this installation refuses to send: the same messages, with one cloned object carrying the
   * mark. The generation task spreads this array before it hands the context to the host, so the array's identity is lost
   * and every message's identity is kept - the clone is what `wrapModels` finds.
   */
  function refuse(messages, detail) {
    if (messages.length === 0) return undefined;
    const markedCopy = { ...messages[0] };
    rejected.set(markedCopy, detail);
    return { messages: [markedCopy, ...messages.slice(1)] };
  }

  /**
   * The host `Models` the Harness must use. Every other member forwards to the pod's own instance, bound to it because
   * `Models` keeps private state; `streamSimple` answers a request carrying a message this installation marked with an
   * explicit overflow instead of forwarding it. Only `Harness.open` gets this: the turn service, the routes, and the
   * ledger keep the pod's real instance, and nothing else in the host can see the mark.
   */
  function wrapModels(models) {
    return new Proxy(models, {
      get(target, property) {
        // The three request entry points `Models` offers; generation uses `streamSimple`, and a marked request is refused
        // wherever it is dispatched, so a Pi version that reaches a provider by another of them is covered too.
        if (property === 'streamSimple' || property === 'stream') {
          return (model, request, options) => {
            const detail = rejectionOf(request, rejected);
            return detail === undefined ? target[property](model, request, options) : overflowResponse(model, detail);
          };
        }
        if (property === 'completeSimple') {
          return (model, request, options) => {
            const detail = rejectionOf(request, rejected);
            return detail === undefined ? target.completeSimple(model, request, options) : Promise.resolve(overflowMessage(model, detail));
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  /** The first entry of every completed run, proven from this pod's own settled submissions; undefined without storage. */
  async function completedRuns(conversationId, context) {
    if (storage === undefined) return undefined;
    const submissions = [];
    let cursor;
    do {
      const page = await storage.scanSubmissions({ conversationId, status: 'done', order: 'ascending' }, SUBMISSION_PAGE, cursor, context);
      submissions.push(...page.items);
      cursor = page.next;
    } while (cursor !== undefined);
    return settledRunStarts(submissions);
  }

  return {
    extension,
    config,
    budget: budgetFor,
    /** Attach the open Harness (the cut writes through it) and the storage its settled submissions are read from. */
    attach(openHarness, openStorage) {
      harness = openHarness;
      storage = openStorage;
    },
    wrapModels,
    /**
     * Whether this installation's own mark answers `request` with an overflow instead of sending it. The cut remains the
     * only authority on that decision - the adapter asks this before forwarding, and answers from the same mark it would
     * decide with - so a transport observation can name a refusal without becoming a second decision about it.
     */
    refuses: request => rejectionOf(request, rejected) !== undefined,
    completedRuns,
    /**
     * The admission seam: mark this Conversation for the cut, and take Pi's summarizing compaction out of its way, in the
     * admission's own commit. A model outside the policy unmarks it again and removes the inherited opt-out, so a
     * conversation that switched down to a smaller window gets Pi's ordinary behaviour back - with whatever cut already
     * committed still applied, as it is part of the conversation's own history.
     *
     * Enabling the cut waits for a summarizing compaction the smaller model already started. That compaction passed
     * `beforeCompact` while this conversation was not marked, so declining cannot stop it, and its summary could land in
     * a context this policy owns. Pi creates a compaction in a commit of the same conversation, and this check reads the
     * same document in the admission's commit, so the fence is exact: either the compaction is already listed here, or it
     * cannot be created while Pruning is enabled. Until it settles the conversation keeps Pi's own behaviour for one more
     * turn - never a summary inside a marked conversation, and never compaction switched off for a smaller model.
     */
    async admit(tx, conversationId, model) {
      const budget = budgetFor(model);
      const doc = await tx.doc(ConversationContext, conversationId);
      delete doc.overflow;
      const enabling = budget.eligible && doc.cut !== true;
      const compacting = enabling && ((await tx.doc(LiveDoc, conversationId)).compactions?.length ?? 0) > 0;
      if (budget.eligible && !compacting) doc.cut = true;
      else delete doc.cut;
      if (!compacting) await configure(tx, conversationId, { compaction: budget.eligible ? { enabled: false } : null });
      return compacting ? Object.freeze({ ...budget, deferred: 'compacting' }) : budget;
    },
  };
}

/**
 * Whether everything appended after `since` is display-only: no model messages, no head, no edits. Such an entry cannot
 * change the derived context, so a cut observed before it is still the same cut.
 */
async function appendedDisplayOnly(tx, conversationId, since) {
  let cursor;
  let seen = 0;
  do {
    const page = await tx.scanEntries({ conversationId, minEntryId: since, order: 'ascending' }, APPEND_PAGE, cursor);
    for (const entry of page.items) {
      if (entry.id <= since) continue;
      if (entry.model !== undefined || entry.head !== undefined || entry.edits !== undefined) return false;
    }
    seen += page.items.length;
    if (seen > APPEND_PAGE * APPEND_MAX_PAGES) return false;
    cursor = page.next;
  } while (cursor !== undefined);
  return true;
}

/** The same request as the committed view: the decision must not be applied to a different message list. */
function sameMessages(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (JSON.stringify(left[index]) !== JSON.stringify(right[index])) return false;
  }
  return true;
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

/** The reason a request is refused, when one of its messages carries this installation's mark. */
function rejectionOf(request, rejected) {
  for (const message of request?.messages ?? []) {
    const detail = rejected.get(message);
    if (detail !== undefined) return detail;
  }
  return undefined;
}

/** The explicit text Pi classifies as a context overflow: it matches `/context window exceeded/i`, so Pi records the
 * failure as `model_error` and never retries it, with no compaction able to change the next request. */
function overflowDetail(model, plan, budget) {
  return `Context window exceeded: the request needs about ${plan.after} tokens of input, and `
    + `${model.provider}/${model.id} leaves ${budget.usable} of its ${budget.window}`;
}

/** An assistant error with empty content and zero usage, as a provider refusing the request would produce. */
function overflowMessage(model, detail) {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'error',
    errorMessage: detail,
    timestamp: Date.now(),
  };
}

/** That message as the terminal event of its own stream, as a provider answering would deliver it. */
function overflowResponse(model, detail) {
  const stream = createAssistantMessageEventStream();
  stream.push({ type: 'error', error: overflowMessage(model, detail) });
  return stream;
}
