// The one request a signed-in panel makes, and the one place that says what a reply means when it is not a reply.
//
// Manolo is commonly deployed behind an authenticating gateway (`webProxyAuthHeader` / `MANOLO_PROXY_AUTH_HEADER`, for
// example Envoy Gateway with Google OIDC). When that gateway's session ends, it answers an ordinary request with a
// redirect to the identity provider instead of forwarding it to the relay. This module used to send `redirect: "error"`,
// which turns any redirect into the same rejected promise a dead connection produces: an expired sign-in and an offline
// browser were the same event. The shell kept showing the owner as signed in, every read failed with "could not complete
// the request", a submit could not be confirmed, and only a hard reload - which makes the gateway answer a document
// navigation, run the OAuth flow and set a fresh cookie - brought the workspace back.
//
// `redirect: "manual"` makes that redirect observable instead of fatal. The Fetch standard answers it with an
// opaque-redirect filtered response - `type: "opaqueredirect"`, and no status, headers or URL at all - which is exactly
// what a challenge the workspace refuses to follow looks like. Nothing here reads the destination, follows it or retries
// the request: the workspace stops asking and offers a reload of this page - the entry that re-runs a gateway's own
// sign-in - and nothing else.
//
// The two facts this module keeps apart, because the panels word them differently and act differently on them:
//   - an ended sign-in: a challenge (`SignInExpiredError`), or the relay's own 401;
//   - a request that simply did not arrive or did not finish: a transport rejection, a timeout, or the relay's 503 when
//     its worker is unreachable. Neither is a sign-in problem, and both must keep saying what they are.

export type WorkspaceSession = {
  user: string;
  agent: string;
  via?: string;
  browser?: boolean;
  sharedBoards?: string[];
  workspace?: "infinitary";
};

// The one sentence every panel and the shell use for an ended sign-in, so one cause reads as one thing.
export const SIGN_IN_EXPIRED = "Your Manolo sign-in expired. Sign in again to keep working.";

// `status` is assigned in the body rather than declared as a parameter property: Node's type stripping (which the
// `node --test` files under `web/` run under) refuses that syntax, and this module is checked by them.
export class WorkspaceRequestError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, code?: string) {
    super(status === 401 ? "Sign-in required. Open Manolo and sign in again." : status === 502 || status === 503
      ? "The Manolo worker is unavailable. Try again in a moment."
      : `Manolo could not complete the request (${status}).`);
    this.name = "WorkspaceRequestError";
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

// No status: the request was answered by something that is not a Manolo route, or was not answered at all, so there is no
// response to report. It is deliberately not a `WorkspaceRequestError`, because a 401 is a different fact - the relay
// itself answered - and a mutation is treated differently depending on which of the two happened.
export class SignInExpiredError extends Error {
  // Read as a field rather than through `instanceof` as well, so a module that must stay runnable under `node --test`
  // without importing this client can still recognise the one failure that means "the sign-in is over".
  readonly expired = true;

  constructor() {
    super(SIGN_IN_EXPIRED);
    this.name = "SignInExpiredError";
  }
}

export function isSignInExpired(error: unknown): boolean {
  return error instanceof SignInExpiredError || (error as { expired?: unknown } | null)?.expired === true;
}

// One-way for the life of this page. Once the session is known to be over the workspace stops asking - so a poll cannot
// flood the gateway with challenges, a slower success cannot flip the shell back to "signed in" while everything else is
// dead, and the prompt is a decision instead of a flicker. Loading the page again, after signing in, is the way back.
let signedOut = false;
const listeners = new Set<() => void>();

export function signInExpired(): boolean {
  return signedOut;
}

export function subscribeSignInExpired(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// The transition happens once: parallel reads discover the same ended session together and only the first says so.
function noteSignInExpired(): void {
  if (signedOut) return;
  signedOut = true;
  for (const listener of [...listeners]) listener();
}

// Parallel reads, or a second press, can each ask to sign in at once; only the first may navigate. The entry is this
// page's own URL - the reload the owner performs by hand, which is what re-runs a gateway's sign-in and what a relay whose
// cookie ended answers with `/login`. Nothing here reads or repeats a destination out of a response, and there is no
// request to replay: a document navigation is not a retry of the request that failed.
let leavingWorkspace = false;

// A second, narrower latch: the freshness **stream** was refused by the relay itself (403 - the owner credential or the work
// grant was not accepted). That is not capacity (429), not an old relay (404) and not an outage (503); retrying it is not
// recovery but a loop that never succeeds, and leaving the scoped lists on screen would show data behind a refusal. It is
// one-way for the life of the page, like the sign-in latch, because the only way out is a reload that re-authenticates.
let streamRefused = false;
const streamListeners = new Set<() => void>();

export function streamDenied(): boolean {
  return streamRefused;
}

export function subscribeStreamDenied(listener: () => void): () => void {
  streamListeners.add(listener);
  return () => {
    streamListeners.delete(listener);
  };
}

function noteStreamDenied(): void {
  if (streamRefused) return;
  streamRefused = true;
  for (const listener of [...streamListeners]) listener();
}

export function renewSignIn() {
  if (leavingWorkspace) return;
  leavingWorkspace = true;
  window.location.reload();
}

// The freshness stream's path. It is deliberately outside `/api/agent-workspace/v2`: that prefix forwards bounded JSON
// reads and cannot stream. This is the one same-origin, owner-authenticated GET the workspace keeps open.
export const WORKSPACE_EVENTS_PATH = "/api/workspace/events";

export type WorkspaceRequestOptions = {
  // A precondition, not authentication: reject a stale private tab after another tab switches accounts.
  privateChat?: WorkspaceSession;
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  // A panel's own read can wait longer than the Chat poll, which runs every 800 ms and gives up sooner.
  timeoutMs?: number;
};

export const WORKSPACE_TIMEOUT_MS = 15_000;

// The one fetch: same-origin, same-site credentials, no cache, and a redirect that stays observable rather than fatal.
export async function workspaceFetch(path: string, options: WorkspaceRequestOptions = {}): Promise<Response> {
  if (!path.startsWith("/api/") && path !== "/logout") throw new Error("Not a workspace API path.");
  // Nothing else leaves the browser once the session is over: a latched tab names the expiry instead of asking again.
  if (signedOut) throw new SignInExpiredError();
  const method = options.method ?? "GET";
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.privateChat) {
    headers["X-Manolo-Private-Chat"] = JSON.stringify([options.privateChat.user, options.privateChat.agent]);
  }
  if (method !== "GET" && method !== "HEAD") headers["X-Manolo-Request"] = "1";
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const timeout = AbortSignal.timeout(options.timeoutMs ?? WORKSPACE_TIMEOUT_MS);
  const response = await fetch(path, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    credentials: "same-origin",
    mode: "same-origin",
    // See the top of this file. `error` is what made an expired sign-in indistinguishable from a dead network.
    redirect: "manual",
    cache: "no-store",
    signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
  });
  // A challenge, which is not followed and has nothing to read: `opaqueredirect` is the Fetch standard's answer for a
  // manual redirect, and a status of 0 is the same "nothing was exposed" where an engine reports it that way.
  if (response.type === "opaqueredirect" || response.status === 0) {
    noteSignInExpired();
    throw new SignInExpiredError();
  }
  // The relay's own refusal of an unauthenticated request. It reaches the caller as the 401 it is, but it is also the same
  // fact about this tab, so the workspace treats it as the end of the session too.
  if (response.status === 401) noteSignInExpired();
  return response;
}

/**
 * The streaming GET: the same origin, the same credentials, the same observable redirect - and no total-duration timeout,
 * because a stream is meant to outlive one. The caller owns an AbortController and aborts it when the tab hides, when the
 * session is over or when the page goes away; a rotation ends the response from the server side and the caller reconnects.
 *
 * A challenge and the relay's own 401 are the same two facts a JSON read reports, and they latch the same way: the
 * workspace must not keep retrying a stream behind a sign-in that ended. A **403** is the third fact: the relay answered and
 * refused this session the stream, so the retry ladder is not recovery. It latches too (`streamDenied`), and the workspace
 * stops asking until the page is loaded again.
 */
export async function workspaceEventStream(signal: AbortSignal): Promise<Response> {
  if (signedOut) throw new SignInExpiredError();
  // A refusal already latched is not asked again: the answer cannot change without a reload, and a retry would only be the
  // loop this latch exists to stop.
  if (streamRefused) throw new WorkspaceRequestError(403);
  const response = await fetch(WORKSPACE_EVENTS_PATH, {
    method: "GET",
    headers: { Accept: "text/event-stream" },
    credentials: "same-origin",
    mode: "same-origin",
    // See the top of this file: a gateway challenge stays distinguishable from a dead connection.
    redirect: "manual",
    cache: "no-store",
    signal,
  });
  if (response.type === "opaqueredirect" || response.status === 0) {
    noteSignInExpired();
    throw new SignInExpiredError();
  }
  if (response.status === 401) noteSignInExpired();
  if (response.status === 403) noteStreamDenied();
  return response;
}

export async function workspaceRequest<T>(path: string, options: WorkspaceRequestOptions = {}): Promise<T> {
  const response = await workspaceFetch(path, options);
  if (!response.ok) {
    let code: string | undefined;
    try {
      const contentType = response.headers?.get?.("content-type") ?? "";
      if (contentType.includes("json") && typeof response.json === "function") {
        const body = (await response.json()) as { code?: unknown } | null;
        if (body && typeof body.code === "string" && /^[a-z0-9_]{1,40}$/.test(body.code)) {
          code = body.code;
        }
      }
    } catch {
      // Malformed or empty error bodies must never hide the HTTP status.
    }
    throw new WorkspaceRequestError(response.status, code);
  }
  return response.json() as Promise<T>;
}

export function requestStatus(error: unknown): number | undefined {
  return error instanceof WorkspaceRequestError ? error.status : undefined;
}

export function requestCode(error: unknown): string | undefined {
  return error instanceof WorkspaceRequestError ? error.code : undefined;
}

// What a failed request means, in the wording the workspace uses everywhere. A transport rejection (offline, DNS, a
// refused connection) and a timeout are the request's own failure; a 503 is the relay reporting an unreachable worker;
// neither is allowed to read as an ended sign-in.
export function failureMessage(error: unknown): string {
  if (isSignInExpired(error)) return SIGN_IN_EXPIRED;
  const status = requestStatus(error);
  const code = requestCode(error);
  if (status === 403 && code === "membership_revoked") {
    return "Access revoked (403): your membership is no longer active for this workspace.";
  }
  if (status === 403 && code === "unauthorized_actor") {
    return "Access denied (403): you are not in the authorized audience for this offer.";
  }
  if (status === 403 && code === "self_approval_forbidden") {
    return "Action refused (403): an agent or Blueprint cannot approve its own offer.";
  }
  if (status === 401 || status === 403) return "Sign in as an owner and try again.";
  if (status === 409 && code === "offer_superseded") {
    return "This offer was withdrawn or replaced by a newer offer.";
  }
  if (status === 409 && code === "offer_revision_mismatch") {
    return "This offer changed (revision mismatch).";
  }
  if (status === 502 || status === 503) return "Manolo is unreachable right now. Try again in a moment.";
  if ((error as { name?: unknown } | null)?.name === "TimeoutError") return "The request timed out.";
  if (status !== undefined) return `Request failed (${status}).`;
  return "Could not complete the request.";
}

// What a failed request did to the work it asked for. Only the relay's own answer about the request rules the work out;
// a timeout, a 408/429, a 5xx, a transport failure - and an ended sign-in, whose request an intermediary answered instead
// of the relay - leave the outcome unknown, so a caller must not replay the mutation on its own.
export type RequestVerdict = "refused" | "unconfirmed" | "expired";

export function requestVerdict(error: unknown): RequestVerdict {
  if (isSignInExpired(error)) return "expired";
  const status = requestStatus(error);
  const refused = status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
  return refused ? "refused" : "unconfirmed";
}
