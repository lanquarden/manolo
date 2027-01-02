import { forbidden, type SessionId, type ThingId } from '@earendil-works/pi-roam/v1';
import { requestsOf } from './deliver.ts';
import { kurowirePlugin } from './plugin.ts';
import { Queue } from './queue-contract.ts';
import type { Root } from './root.ts';
import type { Run } from './runs/shape.ts';
import type { Task } from './shapes.ts';
import { isStatusEvent } from './coordination.ts';
import { wakes, wakesQuestions } from './coordination-store.ts';
import { leadPrefix, MAX_ACTIVE, Traces, type Trace } from './trace-store.ts';

export const noticePrefix = 'manolo:notice:';
export const noticeInput = (request: string, event: string) => `${noticePrefix}${request}:${event}`;
export function statusEvent(key: string) {
  const match = /^lead-v1-([a-z]+):(?:0|[1-9]\d{0,2})$/.exec(key);
  return match && isStatusEvent(match[1]!) ? match[1]! : undefined;
}
export const legacyLeadNoticePrefix = 'manolo:lead-inbox:';
export const isNoticeInput = (input: string) => input.startsWith(noticePrefix) || input.startsWith(legacyLeadNoticePrefix);
export function owns(trace: Trace, session: SessionId, input: string) {
  return trace.graph.links.some(
    (l) =>
      l.session === session &&
      // Reports and status markers never create another claim on a live input.
      ((['root', 'task', 'return', 'job'].includes(l.kind) && l.input === input) ||
        (l.kind === 'question' &&
          input.startsWith(`kurowire:asked:${l.id}:`) &&
          /^\d+$/.test(input.slice(`kurowire:asked:${l.id}:`.length)))),
  );
}
export async function activeFor(session: SessionId, root: Root) {
  const { items } = await (await root.get(Traces, {})).pending.all.page({}, MAX_ACTIVE, root);
  return items.filter((t) => t.graph.links.some((l) => l.session === session));
}
// Never accept a model-supplied parent or infer one from a name or wall clock.
type Invocation = { main: string; submission: string };
// Read-only gate. A mismatched/ambiguous invocation never gains parentage.
// A mixed linked turn also must not start a fresh unlinked wait.
export async function linkedTurn(session: SessionId, origin: Invocation, root: Root) {
  const candidates = await activeFor(session, root);
  if (!candidates.length) return false;
  const live = await (await root.get(Queue, { session })).context({}, root);
  return live.main === origin.main && (live.submission === origin.submission || !live.submission) &&
    candidates.some(trace => live.inputs.some(input => owns(trace, session, input)));
}

async function linkedOperation(session: SessionId, grid: ThingId, origin: Invocation | undefined, root: Root) {
  const at = await current(session, root);
  if (!at) return;
  const live = await (await root.get(Queue, { session })).context({}, root);
  if (!origin?.submission || live.main !== origin.main || live.submission !== origin.submission ||
      live.inputs.length !== 1 || live.inputs[0] !== at.parent || at.trace.target !== grid)
    throw forbidden('Cannot link this continuation. Use the same isolated managed grid turn.');
  return at;
}
export async function current(
  session: SessionId,
  root: Root,
  origin?: Invocation,
  report?: { nonce: string; call: string },
) {
  const candidates = await activeFor(session, root);
  if (!candidates.length) return;
  const { inputs, main, submission, verified } = await (
    await root.get(Queue, { session })
  ).context(report ? { report } : {}, root);
  if (report && !verified) return;
  // Another top-level conversation may be asking while this session's selected
  // main runs a delegation. Preserve its native form but never borrow the main.
  if (origin && (!origin.submission || origin.main !== main || origin.submission !== submission)) return;
  const matches = candidates.filter((t) => inputs.some((input) => owns(t, session, input)));
  const [trace] = matches;
  if (!trace) return;
  if (
    matches.length !== 1 ||
    inputs.length !== 1 ||
    (session === trace.operator && main !== trace.destination)
  )
    throw forbidden('Ambiguous delegation');
  return { trace, parent: inputs[0]! };
}
export async function rejectNotice(session: SessionId, root: Root) {
  const { inputs } = await (await root.get(Queue, { session })).context({}, root);
  if (inputs.some(isNoticeInput)) throw forbidden('Status only');
}
export async function linkTasks(grid: ThingId, session: SessionId, tasks: Task[], root: Root, origin?: Invocation) {
  await rejectNotice(session, root);
  const at = await linkedOperation(session, grid, origin, root);
  if (!at) return;
  const links = tasks.flatMap((task) => {
    const { task: input, back } = requestsOf(task);
    return [
      { session: task.to, input, parent: at.parent, kind: 'task', id: task.id },
      ...back.map((input) => ({ session, input, parent: at.parent, kind: 'return', id: task.id })),
    ];
  });
  await (await root.get(Traces, {})).append({ request: at.trace.request, links }, root);
}
export async function signal(
  grid: ThingId,
  session: SessionId,
  kind: string,
  id: string,
  root: Root,
  waits = false,
  origin?: Invocation,
) {
  if (kind === 'question' && !origin) return;
  const at = await current(session, root, origin);
  if (!at || at.trace.target !== grid) return;
  const { trace, parent } = at;
  const link = { session, input: parent, parent, kind, id };
  const links = [link];
  // Stage both or neither before AskedStore.put. The live question and
  // exact Lead lineage must still match in progress() before any wake.
  // Reuse the explicit marker tuple so retries have the same delivery key.
  if (
    kind === 'question' &&
    session === trace.operator &&
    (waits ? wakes(trace.generation) : wakesQuestions(trace.generation))
  )
    links.push({ ...link, kind: leadPrefix + 'decision' });
  await (await root.get(Traces, {})).append({ request: trace.request, links }, root);
}

// Match the native author-scoped key even after the graph settles or is revoked.
export const jobInput = (id: string) => `inputs:plugin:${kurowirePlugin.name}:kurowire:run:${id}`;

// Only the Lead's own explicit wake registration can create a job return.
// A name is a native lookup hint, never a request selector or launch proof.
export async function registerJob(
  grid: ThingId,
  run: Run,
  wake: boolean | undefined,
  ending: boolean,
  root: Root,
  origin?: Invocation,
) {
  const { id, session } = run;
  const traces = await root.get(Traces, {});
  const linked = await traces.job({ id }, root);
  if (!linked && (!wake || ending)) return false;
  const at = await linkedOperation(session, grid, origin, root);
  if (linked) {
    // Only the launch input may retry a registration or update metadata.
    // Native process observation, never a caller's state, triggers the return.
    if (
      !ending &&
      wake !== false &&
      at &&
      linked === at.trace.request &&
      at.trace.target === grid &&
      at.trace.graph.links.some((link) => link.kind === 'job' && link.id === id && link.parent === at.parent)
    )
      return true;
    throw forbidden('Job already assigned');
  }
  if (!at) return false;
  if (at.trace.operator !== session)
    throw forbidden('Only the linked Lead can register a managed background return. Finish this assignment on its linked turn.');
  if (run.state !== 'running') throw forbidden('Job no longer running');
  const queue = await root.get(Queue, { session });
  const live = await queue.context({ mark: id.split('.').slice(0, 2).join('.') }, root);
  if (!live.marked || live.inputs[0] !== at.parent || live.main !== at.trace.destination)
    throw forbidden('Unverified job launch');
  await traces.append(
    {
      request: at.trace.request,
      links: [{ session, input: jobInput(id), parent: at.parent, kind: 'job', id }],
    },
    root,
  );
  return true;
}
