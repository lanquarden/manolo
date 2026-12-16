// One row of the transcript, and the pure transitions the Chat view applies to rows. Nothing here touches React or the
// network, so the merge rules below read as the rules they are: history is authoritative about settled turns, a snapshot
// never demotes a reply this page already read, and an in-page turn the relay has not projected yet keeps its place.

import type { HistoryTurn, Live, Tool, TurnReply, TurnTokens } from "@/features/chat/api";
// Relative, explicit specifiers for the two values this module needs at run time: they let `turn.test.mjs` load the merge
// rules directly under `node --test` (type stripping), which is where the history path is checked. The type imports above are
// erased, so the bundler's alias is only used for types here.
import { HISTORY_LIMIT } from "./limits.ts";
import type { PromptImage } from "@/features/chat/attachments";
import { nextToolHistory } from "../activity/model.ts";

export type Turn = {
  id: string;
  text: string;
  // The prompt's own images: base64 for one this page just sent, an index reference for one read from history.
  images?: PromptImage[];
  createdAt?: string;
  status: "pending" | "done" | "failed";
  // Whether the relay has answered for this turn, whichever read carried the answer: a history row, a POST's own reply or a
  // later poll. A restored local draft and a row only this screen settled carry nothing, and a row that carries nothing may not
  // ask the relay for the turn's evidence.
  relayConfirmed?: true;
  planOfferId?: string;
  planReports?: HistoryTurn["planReports"];
  quickBranch?: true;
  activity?: "queued" | "running";
  reply?: string;
  tools?: Tool[];
  live?: Live;
  // The calls of rounds this screen already watched. The relay projects only the current round's tools, so a finished
  // round would vanish the moment the model starts again; keeping them here is what lets the Chat status line list every
  // call of the turn in one flat list, in start order.
  priorTools?: Tool[];
  // How many earlier calls the retained list already dropped to stay within MAX_RETAINED_TOOLS. Carried so the line keeps
  // counting the turn's calls and says how many it is not showing, instead of reporting the size of what survived the cap.
  droppedTools?: number;
  // The round that finished last, kept alone so the status line can go on saying what it did until the next activity
  // source (thinking or text) arrives: the moment the relay clears the round's tools is one state, not a fall back to a
  // bare "Running".
  lastRound?: Tool[];
  // The turn's own settled token aggregate, as its worker recorded it: input and output, both or neither. The status line
  // shows these totals and nothing else - it never estimates one, and a turn that reported none carries no number here.
  tokens?: TurnTokens;
  // A local-only sentence about this screen's own uncertainty (an unconfirmed submit, a reply it could not read). Cleared
  // as soon as the relay answers for the turn.
  note?: string;
};

export type TurnPatch = Partial<Omit<Turn, "id">>;

export function fromHistory(row: HistoryTurn): Turn {
  return {
    id: row.id,
    text: row.text,
    createdAt: row.createdAt,
    status: row.status,
    ...(row.status === "done" && row.planReports && { planReports: row.planReports }),
    ...(row.status === "done" && row.planOfferId !== undefined && { planOfferId: row.planOfferId }),
    ...(row.status === "done" && row.quickBranch === true && { quickBranch: true as const }),
    relayConfirmed: true,
    ...(row.activity !== undefined && { activity: row.activity }),
    ...(typeof row.reply === "string" && { reply: row.reply }),
    ...(row.tools !== undefined && { tools: row.tools }),
    ...(row.live !== undefined && { live: row.live }),
    ...(row.usage !== undefined && { tokens: row.usage }),
    ...(row.images !== undefined && {
      images: row.images.map(({ mimeType, index }) => ({ mimeType, index })),
    }),
  };
}

// What a pending answer changes, whichever read it came from: a status poll, or a history snapshot taken between rounds.
//
// The relay projects only the *current* round, so a read that arrives after the last call finished but before the next
// generation streamed carries no tools at all. Retaining the round that cleared is what keeps the line saying "Succeeded"
// in that gap instead of falling back to a bare "Running" - and it has to happen on both reads, or the same gap would read
// differently depending on which one the page happened to make. `next` is the relay's own answer: a reply that carries no
// `live` keeps the one this page already has (its caller resolves that), and a history row passes exactly what it carries,
// including nothing.
function pendingPatch(turn: Turn | undefined, next: { activity?: Turn["activity"]; live?: Live }): TurnPatch {
  const history = nextToolHistory({
    ...(turn?.priorTools !== undefined && { priorTools: turn.priorTools }),
    ...(turn?.lastRound !== undefined && { lastRound: turn.lastRound }),
    ...(turn?.droppedTools !== undefined && { dropped: turn.droppedTools }),
    ...(turn?.live !== undefined && { previousLive: turn.live }),
    ...(next.live !== undefined && { nextLive: next.live }),
  });
  return {
    status: "pending",
    relayConfirmed: true,
    activity: next.activity ?? turn?.activity,
    live: next.live,
    // The calls of rounds this screen already watched, kept in start order for the status line's flat list, and the round
    // that finished last, which the line keeps until the next source arrives.
    ...(history.priorTools && { priorTools: history.priorTools }),
    ...(history.lastRound && { lastRound: history.lastRound }),
    ...(history.dropped !== undefined && { droppedTools: history.dropped }),
  };
}

// What one answer about a turn changes. A pending answer keeps the last live output it saw, because a status-only update
// (an older relay, or a poll between two stream frames) must not blank the transcript it is still polling.
//
// Every reply here is the relay answering for this exact turn - the POST's own answer as much as a later poll - so a settled
// one is also the moment the row becomes one the relay holds. That is what the Evidence disclosure is gated on below; without
// it the first turn of a session, answered `done` by its submit, would be the one turn that could never offer its evidence.
export function replyPatch(turn: Turn, result: TurnReply): TurnPatch {
  if (result.status === "done") {
    return {
      status: "done",
      relayConfirmed: true,
      reply: result.text ?? "",
      ...(result.planReports && { planReports: result.planReports }),
      planOfferId: result.planOfferId,
      quickBranch: result.quickBranch === true ? true : undefined,
      tools: result.tools,
      // The worker's own settled aggregate for this turn. An answer that carries none leaves whatever the screen already
      // holds rather than replacing a reported total with a guess.
      ...(result.usage !== undefined && { tokens: result.usage }),
      activity: undefined,
      live: undefined,
      // The settled reply carries the turn's whole transcript, so the retained rounds are no longer needed.
      priorTools: undefined,
      lastRound: undefined,
      droppedTools: undefined,
      note: undefined,
    };
  }
  if (result.status === "failed") {
    return {
      status: "failed",
      relayConfirmed: true,
      reply: result.text,
      tools: result.tools,
      ...(result.usage !== undefined && { tokens: result.usage }),
      activity: undefined,
      live: undefined,
      priorTools: undefined,
      lastRound: undefined,
      droppedTools: undefined,
      note: undefined,
    };
  }
  return pendingPatch(turn, { ...(result.activity !== undefined && { activity: result.activity }), live: result.live ?? turn.live });
}

export function applyPatch(turns: Turn[], id: string, patch: TurnPatch): Turn[] {
  return turns.map((turn) => (turn.id === id ? { ...turn, ...patch } : turn));
}

// Apply an answer read from the relay. `confirmed` marks a read of this turn: whether or not it has settled, the relay
// holds it, so a local uncertainty note has done its job.
export function applyReply(turns: Turn[], id: string, result: TurnReply, confirmed = false): Turn[] {
  return turns.map((turn) =>
    turn.id === id
      ? { ...turn, ...replyPatch(turn, result), ...(confirmed && { note: undefined }) }
      : turn
  );
}

export function addTurn(turns: Turn[], turn: Turn): Turn[] {
  return [...turns.filter((each) => each.id !== turn.id), turn].slice(-HISTORY_LIMIT);
}

export function removeTurn(turns: Turn[], id: string): Turn[] {
  return turns.filter((turn) => turn.id !== id);
}

// A history snapshot merged into what this page already holds. A settled local turn is newer than a snapshot that still
// calls it pending (the snapshot was taken before the reply came back), so it stays; otherwise history wins because it
// carries the worker's own live output and tools. Local turns the relay has not projected yet keep their place at the end.
//
// A pending row is merged through the same transition a status poll uses (`pendingPatch`), not replaced wholesale: a
// snapshot taken between two rounds carries no round, and the retained one is what keeps the line on the result it was just
// showing. Reading history is a normal thing for the page to do, so the gap must not look different because of it.
export function mergeHistory(turns: Turn[], rows: HistoryTurn[]): Turn[] {
  const local = new Map(turns.map((turn) => [turn.id, turn]));
  const merged: Turn[] = [];
  for (const row of rows) {
    const existing = local.get(row.id);
    local.delete(row.id);
    if (existing && existing.status !== "pending" && row.status === "pending") {
      merged.push(existing);
      continue;
    }
    const read = fromHistory(row);
    merged.push(row.status === "pending"
      ? {
          ...read,
          ...pendingPatch(existing, {
            ...(row.activity !== undefined && { activity: row.activity }),
            live: row.live,
          }),
        }
      : read);
  }
  return [...merged, ...local.values()].slice(-HISTORY_LIMIT);
}

// Whether a row may offer this turn's own evidence. Both facts are required and neither alone is enough: the relay must have
// answered for the turn - a local row this screen settled by itself, such as the `failed` row a status-check 404 leaves, is a
// turn the relay has no record of, and asking it for evidence only earns a refusal - and the turn must have settled, because a
// running turn has no composition, attempt or budget to read yet.
export function evidenceOffered(turn: Turn): boolean {
  return turn.relayConfirmed === true && turn.status !== "pending";
}

// Only the relay's structured offer ID can point a settled Chat turn at the private review.
export function planReviewHref({ id, status, relayConfirmed, planOfferId }: Turn): string | undefined {
  if (relayConfirmed !== true || status !== "done") return;
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) return;
  if (typeof planOfferId !== "string" || !/^[a-f0-9]{64}$/.test(planOfferId)) return;
  return `/?section=tasks&planOffer=${id}:${planOfferId}`;
}

// A pending row, if the transcript holds one. The composer stays closed until it settles, so only one turn is in flight.
export function pendingTurn(turns: Turn[]): Turn | undefined {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    if (turns[index].status === "pending") return turns[index];
  }
  return undefined;
}
