// Worker facet only. No nonce in model arguments, answers, or persisted history.
import { randomUUID } from 'node:crypto';
import { forbidden } from '@earendil-works/pi-roam/v1';
import { conversationKey, inputAuthor } from '@earendil-works/pi-roam/v1/harness';
import { LiveDoc } from '@earendil-works/pi-roam/v1/worker';
import { topLevel } from '@earendil-works/pi-roam/v1/worker/harness';
import type { Told } from './tools/on-grid.ts';
import { noticeCall, type Compose } from './lead-notices.ts';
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
  action: Purpose | 'audit' | 'investigate' | 'notice-send' | 'notice-read' | 'notice-ack',
  args: { grant: string; grid: string; request: string; choice?: number; item?: Compose | { id: string; receipt: string } },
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
  const call = action.startsWith('notice-') ? noticeCall(action.slice(7), args.grid, args.item)
    : JSON.stringify([action, args.grant, args.grid, args.request, args.choice ?? 0]);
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

// A report needs a live native turn, not an owner input. The nonce never
// enters the model schema. Bind each in-flight RPC to its own payload.
const reports = new Map<string, (main: string, submission: string, call: string) => boolean>();
export function provesReport(proof: { nonce: string; call: string }, main: string, submission: string) {
  return reports.get(proof.nonce)?.(main, submission, proof.call) === true;
}
export async function invokeReport<T>(
  { api, raising }: Told,
  call: string,
  send: (nonce: string) => Promise<T>,
) {
  if (!(await topLevel(api, raising))) throw forbidden('Cross-grid access unavailable');
  const run = (await api.snapshot(LiveDoc, api.conversationId, raising))?.run;
  if (run?.inputs.length !== 1 || raising.abortSignal?.aborted) throw forbidden('Ambiguous delegation');
  const nonce = randomUUID();
  const main = conversationKey(api.conversationId),
    submission = String(run.inputs[0]);
  reports.set(
    nonce,
    (at, id, action) => !raising.abortSignal?.aborted && main === at && submission === id && call === action,
  );
  try {
    return await send(nonce);
  } finally {
    reports.delete(nonce);
  }
}
