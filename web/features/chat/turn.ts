// One row of the transcript, and the pure transitions the Chat view applies to rows. Nothing here touches React or the
// network, so the merge rules below read as the rules they are: history is authoritative about settled turns, a snapshot
// never demotes a reply this page already read, and an in-page turn the relay has not projected yet keeps its place.

import type { HistoryTurn, Live, Tool, TurnReply, TurnTokens } from "@/features/chat/api";
import { HISTORY_LIMIT } from "@/features/chat/api";
import type { PromptImage } from "@/features/chat/attachments";
import { nextToolHistory } from "@/features/activity/model";

export type Turn = {
  id: string;
  text: string;
  // The prompt's own images: base64 for one this page just sent, an index reference for one read from history.
  images?: PromptImage[];
  createdAt?: string;
  status: "pending" | "done" | "failed";
  // A local optimistic or restored row is not evidence that the relay admitted it.
  relayConfirmed?: true;
  activity?: "queued" | "running";
  reply?: string;
  tools?: Tool[];
  live?: Live;
  // The calls of rounds this screen already watched. The relay projects only the current round's tools, so a finished
  // round would vanish the moment the model starts again; keeping them here is what lets the Chat status line list every
  // call of the turn in one flat list, in start order.
  priorTools?: Tool[];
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

// What one answer about a turn changes. A pending answer keeps the last live output it saw, because a status-only update
// (an older relay, or a poll between two stream frames) must not blank the transcript it is still polling.
export function replyPatch(turn: Turn, result: TurnReply): TurnPatch {
  if (result.status === "done") {
    return {
      status: "done",
      reply: result.text ?? "",
      tools: result.tools,
      // The worker's own settled aggregate for this turn. An answer that carries none leaves whatever the screen already
      // holds rather than replacing a reported total with a guess.
      ...(result.usage !== undefined && { tokens: result.usage }),
      activity: undefined,
      live: undefined,
      // The settled reply carries the turn's whole transcript, so the retained rounds are no longer needed.
      priorTools: undefined,
      lastRound: undefined,
      note: undefined,
    };
  }
  if (result.status === "failed") {
    return {
      status: "failed",
      reply: result.text,
      tools: result.tools,
      ...(result.usage !== undefined && { tokens: result.usage }),
      activity: undefined,
      live: undefined,
      priorTools: undefined,
      lastRound: undefined,
      note: undefined,
    };
  }
  const live = result.live ?? turn.live;
  const history = nextToolHistory({
    ...(turn.priorTools !== undefined && { priorTools: turn.priorTools }),
    ...(turn.lastRound !== undefined && { lastRound: turn.lastRound }),
    ...(turn.live !== undefined && { previousLive: turn.live }),
    ...(live !== undefined && { nextLive: live }),
  });
  return {
    status: "pending",
    relayConfirmed: true,
    activity: result.activity ?? turn.activity,
    live,
    // The calls of rounds this screen already watched, kept in start order for the Chat status line's flat list, and the
    // round that finished last, which the line keeps until the next source arrives.
    ...(history.priorTools && { priorTools: history.priorTools }),
    ...(history.lastRound && { lastRound: history.lastRound }),
  };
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
export function mergeHistory(turns: Turn[], rows: HistoryTurn[]): Turn[] {
  const local = new Map(turns.map((turn) => [turn.id, turn]));
  const merged: Turn[] = [];
  for (const row of rows) {
    const existing = local.get(row.id);
    local.delete(row.id);
    merged.push(existing && existing.status !== "pending" && row.status === "pending" ? existing : fromHistory(row));
  }
  return [...merged, ...local.values()].slice(-HISTORY_LIMIT);
}

// A pending row, if the transcript holds one. The composer stays closed until it settles, so only one turn is in flight.
export function pendingTurn(turns: Turn[]): Turn | undefined {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    if (turns[index].status === "pending") return turns[index];
  }
  return undefined;
}
