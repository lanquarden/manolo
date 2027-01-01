// Install ONLY alongside a dedicated provider's request code. A Durable hook
// exception is NOT a veto. The provider must consume the permit before send.
import { createHash } from 'node:crypto';
import { contribute, type Context, type Provider, type KindName, withTicks } from '@earendil-works/pi-roam/v1';
import { inputAuthor } from '@earendil-works/pi-roam/v1/harness';
import { ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import {
  CompactionTask,
  defineDoc,
  defineExtension,
  GenerationTask,
  hook,
  LiveDoc,
  WorkerRuntime,
  type HookApi,
  type Api,
  type Model,
  type StreamOptions,
  type Message,
  type SubmissionId,
  type Tx,
} from '@earendil-works/pi-roam/v1/worker';
import { HarnessPlugins, HeldThings, SessionHarness, SessionSettings } from '@earendil-works/pi-roam/v1/worker/harness';
import { emptyWindow, projectWindow, type Window } from './lead-window.ts';

const cursor = defineDoc<Window>({
  kind: 'manolo.lead-window',
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  version: 2,
  initial: emptyWindow,
  checkpointWhen: () => true,
});
const scopes = ['MD', 'Home Ops', 'Personal Brand'] as const;
type Binding = {
  scope: (typeof scopes)[number];
  mode: 'rolling' | 'paused';
  session: string;
  workspace: string;
  grid: string;
  provider: string;
  endpoint: string;
  model: string;
};
type Host = Parameters<typeof contribute>[0];
const digest = (messages: readonly Message[]) => createHash('sha256').update(JSON.stringify(messages)).digest('hex');
const name = 'manolo.lead-window';
const denied =
  'Lead request withheld. Check operator, model and history; narrow the current task or tool output. Do not replay.';

// Authorship and native submission keys, never task text. These are context
// anchors, not proof of approval or of a return's relationship to a task.
async function anchors(api: HookApi, ctx: Context, inputs: readonly SubmissionId[], read: Tx['submission']) {
  const marks = { owners: [] as number[], inputs: [] as number[] };
  for (const id of inputs) {
    const s = await read(id);
    if (!s || s.conversationId !== api.conversationId) throw Error('Missing input');
    if (s.type !== 'input' || !s.entry) throw Error('Unsupported input');
    const author = inputAuthor(await api.entry(s.entry, ctx));
    // Keep every non-owner submission (including gathered and late returns)
    // and all question answers, without depending on task ID formats.
    if (author?.kind === 'person' && !s.requestId?.startsWith('kurowire:asked:')) marks.owners.push(s.entry);
    else marks.inputs.push(s.entry);
  }
  return marks;
}
const readRun = async (api: HookApi, ctx: Context) => (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run;

/** One guarded worker, one dedicated provider. No binding: no extension or change to request code. */
export function leadProvider(
  host: Host,
  registration: { kind: KindName; load: () => Promise<Provider> },
  binding?: Binding,
) {
  const guard = leadGuard(host, binding);
  return { kind: registration.kind, load: async () => guard(await registration.load()) };
}

function leadGuard(host: Host, supplied?: Binding): (provider: Provider) => Provider {
  if (supplied === undefined) return (provider) => provider;
  const binding = Object.freeze({ ...supplied });
  if (
    !scopes.includes(binding.scope) ||
    !['rolling', 'paused'].includes(binding.mode) ||
    !/^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/v1$/.test(binding.endpoint) ||
    ![binding.session, binding.workspace, binding.provider, binding.grid, binding.model].every(
      (value) => typeof value === 'string' && value.trim(),
    )
  )
    throw Error('Incomplete Lead binding');
  const permits = new WeakMap<AbortSignal, { hash: string; id: string; window: number; reserve: number }>();
  let selected: boolean | undefined;
  let current = () => false;
  contribute(host, name, (part) => {
    const runtime = part.registry(WorkerRuntime).value;
    selected = runtime.session === binding.session;
    if (!selected) return;
    const harness = part.registry(SessionHarness),
      main = part.registry(SessionSettings),
      held = part.registry(HeldThings);
    current = () => {
      const config = main.value;
      if (!config?.known || config.ended || config.main !== ROOT_MAIN || !harness.value || harness.value.closing)
        return false;
      const grids = held.value?.things.get('manolo.kurowire.grid') ?? [];
      for (const grid of [...grids].reverse()) {
        // Same nearest-desk rule as Kurowire 0.18's worker. This provider doesn't import its private contract.
        const ref = withTicks(grid.ref, 'use') as
          { desk?: { value?: { me: { id: string; operator: boolean } } } } | undefined;
        const me = ref?.desk?.value?.me;
        if (me)
          return (
            me.id === runtime.session &&
            me.operator === true &&
            held.value?.here.info.value.parent === binding.workspace &&
            grid.thing === binding.grid &&
            grid.ref.state.value.kind === 'live'
          );
      }
      return false;
    };
    part.contribute(HarnessPlugins, [
      defineExtension({
        name,
        hooks: [
          hook(CompactionTask, {
            beforeCompact: (_request, api) => {
              if (String(api.conversationId) === ROOT_MAIN) return { kind: 'decline' };
            },
          }),
          hook(GenerationTask, {
            beforeRequest: async ({ messages }, api, ctx) => {
              if (ctx.abortSignal) permits.delete(ctx.abortSignal);
              if (String(api.conversationId) !== ROOT_MAIN) return { messages: [] };
              const open = harness.value;
              try {
                if (binding.mode !== 'rolling' || !open || !current() || !ctx.abortSignal) throw Error('Unavailable Lead');
                const run = await readRun(api, ctx);
                const ref = (await api.agent(ctx)).model;
                if (!run?.first || run.taskId !== api.taskId || ref?.provider !== binding.provider)
                  throw Error('Wrong binding');
                const model = api.models.getModel(ref.provider, ref.modelId);
                const root = await open.durable.conversation(api.conversationId, ctx);
                if (!root || !model || model.id !== binding.model || model.api !== 'openai-completions')
                  throw Error('Unsupported Lead model');
                const view = await root.context(ctx);
                const previous = (await api.snapshot(cursor, api.conversationId, ctx)) ?? emptyWindow();
                const marks = await anchors(api, ctx, run.inputs, (id) =>
                  open.durable.commit((tx) => tx.submission(id), ctx),
                );
                const plan = projectWindow(view, messages, run.first, previous, marks, model);
                await root.commit(async (tx) => {
                  const doc = await tx.doc(cursor, api.conversationId);
                  if (
                    !current() ||
                    open !== harness.value ||
                    JSON.stringify(doc) !== JSON.stringify(previous) ||
                    (await tx.doc(LiveDoc, api.conversationId)).run?.taskId !== api.taskId
                  )
                    throw Error('Stale Lead');
                  Object.assign(doc, plan.state);
                }, ctx);
                // A rejected plan does not mint a permit. The dedicated provider returns a
                // nonretryable, actionable model error, without even an empty HTTP call.
                if (plan.overflow) return { messages: [] };
                permits.set(ctx.abortSignal, {
                  hash: digest(plan.messages),
                  id: model.id,
                  window: model.contextWindow,
                  reserve: model.maxTokens,
                });
                return { messages: plan.messages };
              } catch {
                // A self-abort joins this invocation. Bound the wait and never rely on it for safety.
                // An unconfirmed abort sends NOTHING from the transcript to the provider gate.
                if (open && ctx.abortSignal && !ctx.abortSignal.aborted) {
                  const signal = ctx.abortSignal;
                  await new Promise<void>((resolve) => {
                    const finish = () => {
                      clearTimeout(timer);
                      signal.removeEventListener('abort', finish);
                      resolve();
                    };
                    const timer = setTimeout(finish, 1000);
                    signal.addEventListener('abort', finish, { once: true });
                    void open.durable.abortTask(api.taskId, ctx).then(finish, finish);
                  });
                }
                ctx.abortSignal?.throwIfAborted();
                return { messages: [] };
              }
            },
          }),
        ],
      }),
    ]);
  });
  return (provider) => {
    if (provider.fetchDeferred || provider.cancelDeferred || provider.generateImages || provider.classify ||
        provider.chatApis?.length !== 1 || provider.chatApis[0] !== 'openai-completions' ||
        provider.getModels().some((m) => m.api !== 'openai-completions')) throw Error(denied);
    // Restrict this prototype to the verified adapter. Its public onPayload
    // is awaited before transport. Reject later hook rewrites or wire inflation.
    function check<T extends StreamOptions>(
      model: Model<Api>,
      messages: readonly Message[],
      options?: T,
    ): T | undefined {
      const signal = options?.signal;
      if (selected === false) return options;
      const permit = signal && permits.get(signal);
      if (signal) permits.delete(signal);
      if (
        model.baseUrl !== binding.endpoint ||
        model.api !== 'openai-completions' ||
        !signal ||
        signal.aborted ||
        !permit ||
        !current() ||
        permit.id !== model.id ||
        permit.window !== model.contextWindow ||
        permit.reserve !== model.maxTokens ||
        permit.hash !== digest(messages)
      )
        throw Error(denied);
      return {
        ...options!,
        onPayload: async (payload: unknown, sent: Model<Api>) => {
          const original = JSON.stringify(payload);
          const replacement = await options?.onPayload?.(payload, sent);
          if (
            signal.aborted ||
            !current() ||
            JSON.stringify(payload) !== original ||
            JSON.stringify(replacement === undefined ? payload : replacement) !== original ||
            Buffer.byteLength(original) > 4 * (permit.window - permit.reserve)
          )
            throw Error(denied);
          return JSON.parse(original);
        },
      };
    }
    return {
      ...provider,
      stream(model, input, options) {
        return provider.stream(model, input, check(model, input.messages, options));
      },
      streamSimple(model, input, options) {
        return provider.streamSimple(model, input, check(model, input.messages, options));
      },
    };
  };
}
