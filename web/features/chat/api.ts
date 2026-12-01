// Everything the Chat view shares with the relay: the routes it may call, the shapes it may read, one request helper and
// the wording for a failure. The routes are root-relative on purpose: `basePath` moves the page, never the API.

import { openRelaySignIn } from "@/lib/workspace-api";

export const SESSION_PATH = "/api/session";
export const TURNS_PATH = "/api/turns";
export const TURN_IMAGE_PATH = "/api/turn-image";
export const SETTINGS_PATH = "/api/chat/settings";

export const POLL_INTERVAL_MS = 800;
export const POLL_WINDOW_MS = 10 * 60_000;
export const REQUEST_TIMEOUT_MS = 10_000;
// The relay keeps more than this; the transcript shows the most recent turns, exactly as the legacy workspace does.
export const HISTORY_LIMIT = 30;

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
export type TurnReply = {
  status?: "pending" | "done" | "failed";
  text?: string;
  activity?: "queued" | "running";
  live?: Live;
  tools?: Tool[];
};

export type PromptImageRef = {
  mimeType: string;
  index: number;
};

// One row of `GET /api/turns`, already projected by the relay: no base64, bounded text, settled tools only.
export type HistoryTurn = {
  id: string;
  text: string;
  createdAt: string;
  status: "pending" | "done" | "failed";
  activity?: "queued" | "running";
  reply?: string;
  tools?: Tool[];
  live?: Live;
  images?: PromptImageRef[];
};

export type TurnUsageStep = {
  model: string;
  usage?: TokenUsage;
  status?: "error" | "aborted";
};

// `GET /api/turns/:id/usage`: the per-step ledger of one settled turn.
export type TurnUsage = {
  steps?: TurnUsageStep[];
  usage?: TokenUsage;
  truncated?: boolean;
};

export class RequestFailure extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Request failed (${status}).`);
    this.name = "RequestFailure";
    this.status = status;
  }
}

export async function request<T>(
  path: string,
  options: { method?: string; body?: unknown; signal?: AbortSignal } = {}
): Promise<T> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await fetch(path, {
    method: options.method ?? "GET",
    mode: "same-origin",
    redirect: "error",
    cache: "no-store",
    credentials: "same-origin",
    headers:
      options.body === undefined
        ? { Accept: "application/json" }
        : {
            Accept: "application/json",
            "Content-Type": "application/json",
            // The relay refuses a state-changing browser request without this marker.
            "X-Manolo-Request": "1",
          },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
  });
  if (response.status === 401) openRelaySignIn();
  if (!response.ok) throw new RequestFailure(response.status);
  return (await response.json()) as T;
}

export function statusOf(error: unknown): number | undefined {
  return error instanceof RequestFailure ? error.status : undefined;
}

export function failure(error: unknown): string {
  const status = statusOf(error);
  if (status === 401) return "Sign in as an owner and reload this page.";
  if (status === 503) return "Manolo is unreachable right now. Try again in a moment.";
  if ((error as { name?: string } | null)?.name === "TimeoutError") return "The request timed out.";
  if (typeof status === "number") return `Request failed (${status}).`;
  return "Could not complete the request.";
}

// The relay answered about the request itself, so this turn was refused and does not exist. A transport failure, a
// timeout or a 5xx says nothing about admission and is deliberately not one of these.
export function isRejection(error: unknown): boolean {
  const status = statusOf(error);
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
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
