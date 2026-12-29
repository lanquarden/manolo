import { forbidden, type SessionId, type ThingId } from '@earendil-works/pi-roam/v1';
import { requestsOf } from './deliver.ts';
import { Queue } from './queue-contract.ts';
import type { Root } from './root.ts';
import type { Task } from './shapes.ts';
import { wakes } from './coordination-store.ts';
import { leadPrefix, MAX_ACTIVE, Traces, type Trace } from './trace-store.ts';

export const noticePrefix = 'manolo:notice:';
export function owns(trace: Trace, session: SessionId, input: string) {
  return trace.graph.links.some(
    (l) =>
      l.session === session &&
      (l.input === input || (l.kind === 'question' && input.startsWith(`kurowire:asked:${l.id}:`))),
  );
}
export async function activeFor(session: SessionId, root: Root) {
  const { items } = await (await root.get(Traces, {})).pending.all.page({}, MAX_ACTIVE, root);
  return items.filter((t) => t.graph.links.some((l) => l.session === session));
}
// Never accept a model-supplied parent or infer one from a name or wall clock.
export async function current(session: SessionId, root: Root) {
  const candidates = await activeFor(session, root);
  if (!candidates.length) return;
  const { inputs, main } = await (await root.get(Queue, { session })).context({}, root);
  const trace = candidates.find((t) => inputs.some((input) => owns(t, session, input)));
  if (!trace) return;
  if (inputs.length !== 1 || (session === trace.operator && main !== trace.destination))
    throw forbidden('Ambiguous delegation');
  return { trace, parent: inputs[0]! };
}
export async function rejectNotice(session: SessionId, root: Root) {
  const { inputs } = await (await root.get(Queue, { session })).context({}, root);
  if (inputs.some((input) => input.startsWith(noticePrefix))) throw forbidden('Status only');
}
export async function linkTasks(grid: ThingId, session: SessionId, tasks: Task[], root: Root) {
  await rejectNotice(session, root);
  const at = await current(session, root);
  if (!at || at.trace.target !== grid) return;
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
) {
  const at = await current(session, root);
  if (!at || at.trace.target !== grid) return;
  const { trace, parent } = at;
  const link = { session, input: parent, parent, kind, id };
  const links = [link];
  // Stage both or neither before AskedStore.put. The live question and
  // exact Lead lineage must still match in progress() before any wake.
  // Reuse the explicit marker tuple so retries have the same delivery key.
  if (kind === 'question' && waits && session === trace.operator && wakes(trace.generation))
    links.push({ ...link, kind: leadPrefix + 'decision' });
  await (await root.get(Traces, {})).append({ request: trace.request, links }, root);
}
