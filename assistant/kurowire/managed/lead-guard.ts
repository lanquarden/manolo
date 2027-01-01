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
import { emptyWindow, projectWindow, recoveryMarks, assertRecoveryCurrent, type RecoveryEvidence, type RecoveryScope, type Window } from './lead-window.ts';

// Optional for the unchanged stock negative control only. Patched host requires
// a seal regardless of plugin availability. See ../../../test/lead-host/proof.md.
const fence = (globalThis as typeof globalThis & { __offlineLead?: {
  stock(): boolean;
  primary(provider: Provider): void;
  recovery(signal: AbortSignal, conversation: number): { evidence: RecoveryEvidence; current: () => RecoveryScope } | undefined;
  overflow(signal: AbortSignal, first: number, person: string, request: string): void;
  seal(signal: AbortSignal, binding: Binding, messages: readonly Message[], current: () => boolean): void;
  transport(signal: AbortSignal, model: Model<Api>): { fetch: typeof fetch; payload(value: unknown): void };
} }).__offlineLead;

const cursor = defineDoc<Window>({
  kind: 'manolo.lead-window',
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  version: 3,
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

// Treat all submissions alike, including person-authored question answers.
async function anchors(inputs: readonly SubmissionId[], read: Tx['submission'], api: HookApi) {
  const ids: number[] = [];
  for (const id of inputs) {
    const s = await read(id);
    if (!s || s.conversationId !== api.conversationId || s.type !== 'input' || !s.entry)
      throw Error('Missing input');
    ids.push(s.entry);
  }
  return ids;
}
const readRun = async (api: HookApi, ctx: Context) => (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run;

// Trusted immutable installation inventory, separate from mutable worker
// settings. Unknown sessions and missing inventory are never implicit stock.
type Enrollment = Omit<Binding, 'mode'>;
type Inventory = (session: string) => 'stock' | Enrollment | undefined;
export function leadProvider(
  host: Host,
  registration: { kind: KindName; load: () => Promise<Provider> },
  inventory: Inventory,
  binding?: Binding,
) {
  const guard = leadGuard(host, inventory, binding);
  // Share the guard, never a permit, with additional synthetic routes.
  const route = (kind: KindName) => ({
    kind, load: async () => guard(await registration.load(), kind === registration.kind),
  });
  return route;
}

function leadGuard(host: Host, inventory: Inventory, supplied?: Binding): (provider: Provider, primary: boolean) => Provider {
  const binding = supplied && Object.freeze({ ...supplied });
  function matches(session: string) {
    const enrolled = inventory(session);
    return !!binding && !!enrolled && enrolled !== 'stock' && binding.mode === 'rolling' &&
      scopes.includes(binding.scope) && binding.session === session &&
      /^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/v1$/.test(binding.endpoint) &&
      (['scope', 'session', 'workspace', 'provider', 'grid', 'model', 'endpoint'] as const).every(
        (key) => typeof binding[key] === 'string' && binding[key].trim() && binding[key] === enrolled[key],
      );
  }
  const permits = new WeakMap<AbortSignal, { hash: string; id: string; window: number; reserve: number }>();
  let selected: boolean | undefined;
  let current = () => false;
  contribute(host, name, (part) => {
    const runtime = part.registry(WorkerRuntime).value;
    selected = fence ? !fence.stock() : inventory(runtime.session) !== 'stock' || binding?.session === runtime.session;
    if (!selected) return;
    const harness = part.registry(SessionHarness),
      main = part.registry(SessionSettings),
      held = part.registry(HeldThings);
    current = () => {
      if (!binding || !matches(runtime.session)) return false;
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
                if (!binding || !open || !current() || !ctx.abortSignal) throw Error('Unavailable Lead');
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
                const inputs = await anchors(run.inputs, (id) =>
                  open.durable.commit((tx) => tx.submission(id), ctx), api);
                // Native, server-attributed direct inputs only. Even these are not
                // disposable without a separate one-shot host admission record.
                const candidate = inputs.length === 1 && inputs[0] === run.first && run.turns === 0 &&
                  !previous.starts.includes(run.first) ? inputAuthor(view.entries.find(e => e.id === run.first && e.kind === 'pi.harness.input')) : undefined;
                for (const entry of view.entries) if (inputAuthor(entry)) inputs.push(entry.id);
                const proof = fence?.recovery(ctx.abortSignal, api.conversationId);
                if (proof && (proof.evidence.session !== runtime.session || proof.evidence.conversationId !== api.conversationId))
                  throw Error('Wrong Lead evidence');
                const recovery = proof && recoveryMarks(view, run.first, previous, proof.evidence, proof.current);
                const marks = { inputs, ...(recovery ? { recovery } : {}) };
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
                  if (recovery) assertRecoveryCurrent(recovery);
                  Object.assign(doc, plan.state);
                }, ctx);
                // A rejected plan does not mint a permit. The dedicated provider returns a
                // nonretryable, actionable model error, without even an empty HTTP call.
                if (plan.overflow) {
                  if (fence && candidate?.kind === 'person') {
                    const submission = await open.durable.commit(tx => tx.submission(run.inputs[0]!), ctx);
                    if (submission?.type === 'input' && submission.status === 'placed' &&
                        submission.conversationId === api.conversationId && submission.entry === run.first &&
                        submission.requestId?.startsWith(`sessions:${candidate.person}:`))
                      fence.overflow(ctx.abortSignal, run.first, candidate.person, submission.requestId);
                  }
                  return { messages: [] };
                }
                fence?.seal(ctx.abortSignal, binding, plan.messages, () => {
                  if (recovery) assertRecoveryCurrent(recovery);
                  return current() && open === harness.value;
                });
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
  return (provider, primary) => {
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
        !primary || !binding || model.baseUrl !== binding.endpoint ||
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
      const transport = fence?.transport(signal, model);
      return {
        ...options!,
        ...(transport ? { fetch: transport.fetch, maxRetries: 0 } : {}),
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
          const exact = JSON.parse(original);
          transport?.payload(exact);
          return exact;
        },
      };
    }
    const guarded: Provider = {
      ...provider,
      stream(model, input, options) {
        return provider.stream(model, input, check(model, input.messages, options));
      },
      streamSimple(model, input, options) {
        return provider.streamSimple(model, input, check(model, input.messages, options));
      },
    };
    if (primary) fence?.primary(guarded);
    return guarded;
  };
}
