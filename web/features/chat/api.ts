// Everything the Chat view shares with the relay: the routes it may call, the shapes it may read, and the request helper
// for them. The routes are root-relative on purpose: `basePath` moves the page, never the API.
//
// The request itself is the workspace's one transport (`@/lib/workspace-api`), not a copy of it: the sign-in boundary is
// the same for every panel, and the two copies this replaced drifted into the same bug - a `redirect: "error"` request
// that could not tell an expired sign-in from a dead network, so an upstream sign-in challenge looked like an outage and
// the workspace kept an authenticated-looking shell.

import { workspaceFetch, WorkspaceRequestError } from "@/lib/workspace-api";

export const SESSION_PATH = "/api/session";
export const TURNS_PATH = "/api/turns";
export const TURN_IMAGE_PATH = "/api/turn-image";
export const SETTINGS_PATH = "/api/chat/settings";

export const POLL_INTERVAL_MS = 800;
export const POLL_WINDOW_MS = 10 * 60_000;
export const REQUEST_TIMEOUT_MS = 10_000;
// The relay keeps more than this; the transcript shows the most recent turns, exactly as the legacy workspace does. Kept in
// `./limits.ts` so the merge rules can be loaded by `node --test` without this file's client; re-exported here beside the
// types that are read with it.
export { HISTORY_LIMIT } from "./limits.ts";

export type Session = {
  user: string;
  agent: string;
  via?: string;
  browser?: boolean;
};

export type TokenUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

// The compact per-turn aggregate the worker recorded when the turn settled: the two counters the Chat status line shows.
// It is present only when both were reported - a missing counter is not a zero, and a real zero keeps its number. There
// is no per-turn ledger read behind it: the totals ride the turn's own history row and settled reply.
export type TurnTokens = {
  input: number;
  output: number;
};

export type ModelDescriptor = {
  model: string;
  thinkingLevel?: string;
};

// `GET /api/chat/settings`: the profile in effect, the default it falls back to, the profiles the agent offers and the
// conversation's own token ledger. A relay that cannot answer leaves the whole bar hidden rather than guessing.
export type ChatSettings = {
  profile: string | null;
  default: ModelDescriptor;
  profiles: (ModelDescriptor & { id: string })[];
  usage?: TokenUsage;
  context?: ContextWindow;
};

export type ContextWindow = {
  tokens?: number;
  window?: number;
  compacting?: boolean;
};

export type ToolDiagnostic = {
  severity: string;
  code?: string;
  message: string;
};

// A tool image in history is a reference into the turn's own image route. Inline base64 exists only on a refused image or
// a live tool slot, and this page cannot render it: the relay's `img-src 'self'` refuses a `data:` URL.
export type ToolImage = {
  mimeType: string;
  index?: number;
  data?: string;
};

export type Tool = {
  name: string;
  status: string;
  args?: string;
  output?: string;
  diff?: string;
  durationMs?: number;
  startedAt?: number;
  droppedLines?: number;
  droppedBytes?: number;
  diagnostics?: ToolDiagnostic[];
  images?: ToolImage[];
};

// What the relay may show while a turn runs: bounded streamed text, reasoning, retry notice and running tool output.
export type Live = {
  text?: string;
  thinking?: string;
  retry?: string;
  turns?: number;
  attempt?: number;
  tools?: Tool[];
};

// The answer to a submit or a status read. `pending` is an answer, not a failure: the relay holds the turn.
// `usage` is the settled turn's own input/output aggregate, present once the turn has finished and its worker recorded one.
export type PlanReport = { revision: string; taskId: string; step: string; reasons: string[] };

export type TurnReply = {
  planReports?: PlanReport[];
  status?: "pending" | "done" | "failed";
  text?: string;
  planOfferId?: string;
  quickBranch?: true;
  usage?: TurnTokens;
  activity?: "queued" | "running";
  live?: Live;
  tools?: Tool[];
};

export type PromptImageRef = {
  mimeType: string;
  index: number;
};

// One row of `GET /api/turns`, already projected by the relay: no base64, bounded text, settled tools only, and the
// turn's own recorded token aggregate when it has one.
export type HistoryTurn = {
  planReports?: PlanReport[];
  id: string;
  text: string;
  createdAt: string;
  status: "pending" | "done" | "failed";
  activity?: "queued" | "running";
  reply?: string;
  planOfferId?: string;
  quickBranch?: true;
  tools?: Tool[];
  live?: Live;
  images?: PromptImageRef[];
  usage?: TurnTokens;
};

export type TurnUsageStep = {
  model: string;
  usage?: TokenUsage;
  status?: "error" | "aborted";
};

// `GET /api/turns/:id/usage`: the per-step ledger of one settled turn. The Chat status line no longer reads it - the
// aggregate above rides the history row and the settled reply - but it stays the route's contract, and the Task views keep
// rendering the same step shape.
export type TurnUsage = {
  steps?: TurnUsageStep[];
  usage?: TokenUsage;
  truncated?: boolean;
};

// One read or write of a Chat route. The refusal of a request is the workspace's `WorkspaceRequestError`, so the turn view
// and the transcript read one status through `requestStatus`; an ended sign-in arrives as `SignInExpiredError`, which has
// no status because no Manolo route answered.
export async function request<T>(
  path: string,
  options: { method?: string; body?: unknown; signal?: AbortSignal } = {}
): Promise<T> {
  const response = await workspaceFetch(path, { ...options, timeoutMs: REQUEST_TIMEOUT_MS });
  if (!response.ok) throw new WorkspaceRequestError(response.status);
  return (await response.json()) as T;
}

// The relay accepts `[A-Za-z0-9_-]{1,128}` as a turn ID. `randomUUID` needs a secure context, and the demo origin is
// loopback, so the fallback only covers an ordinary http origin that predates the UUID API.
export function newTurnId(): string {
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `next-${random}`;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
