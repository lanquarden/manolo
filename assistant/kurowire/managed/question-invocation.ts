// Worker facet only. No nonce in model arguments, answers, or persisted history.
import { randomUUID } from 'node:crypto';
import { forbidden } from '@earendil-works/pi-roam/v1';
import { conversationKey, inputAuthor } from '@earendil-works/pi-roam/v1/harness';
import { LiveDoc } from '@earendil-works/pi-roam/v1/worker';
import { topLevel } from '@earendil-works/pi-roam/v1/worker/harness';
import type { Told } from './tools/on-grid.ts';
import type { Purpose } from './question-access.ts';

const active = new Map<
  string,
  (main: string, owner: string, call: string, submission: string, first: number) => boolean
>();
export function proves(
  { nonce, main, owner, call }: { nonce: string; main: string; owner: string; call: string },
  submission: string,
  first: number,
) {
  return active.get(nonce)?.(main, owner, call, submission, first) === true;
}
export async function invoke<T>(
  { api, raising }: Told,
  action: Purpose,
  args: { grant: string; grid: string; request: string; choice?: number },
  send: (nonce: string) => Promise<T>,
) {
  const denied = () => forbidden('Question access unavailable');
  if (!(await topLevel(api, raising))) throw denied();
  const run = (await api.snapshot(LiveDoc, api.conversationId, raising))?.run;
  if (!run || run.first === undefined || run.inputs.length !== 1) throw denied();
  const first = run.first;
  const by = await api.commit(async (tx) => inputAuthor(await tx.entry(first)), raising);
  if (by?.kind !== 'person' || raising.abortSignal?.aborted) throw denied();
  const nonce = randomUUID();
  const call = JSON.stringify([action, args.grant, args.grid, args.request, args.choice ?? 0]);
  const clear = () => active.delete(nonce);
  active.set(
    nonce,
    (main, owner, value, submission, first) =>
      !raising.abortSignal?.aborted &&
      main === conversationKey(api.conversationId) &&
      owner === by.person &&
      value === call &&
      submission === String(run.inputs[0]) &&
      first === run.first,
  );
  raising.abortSignal?.addEventListener('abort', clear, { once: true });
  try {
    return await send(nonce);
  } finally {
    clear();
    raising.abortSignal?.removeEventListener('abort', clear);
  }
}
