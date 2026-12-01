export type WorkspaceSession = { user: string; agent: string; via?: string; browser?: boolean };

export class WorkspaceRequestError extends Error {
  constructor(readonly status: number) {
    super(status === 401 ? "Sign-in required. Open Manolo and sign in again." : status === 503
      ? "The Manolo worker is unavailable. Try again in a moment."
      : `Manolo could not complete the request (${status}).`);
  }
}

// Parallel reads all answer 401 at once; only the first may navigate, and `replace` keeps Back out of a dead page.
let leavingWorkspace = false;

export function openRelaySignIn() {
  if (leavingWorkspace) return;
  leavingWorkspace = true;
  // `/login` belongs to the relay, outside the static export, so this is a document navigation rather than a client route.
  window.location.replace("/login");
}

export async function workspaceRequest<T>(path: string, options: {
  method?: string; body?: unknown; signal?: AbortSignal;
} = {}): Promise<T> {
  if (!path.startsWith("/api/") && path !== "/logout") throw new Error("Not a workspace API path.");
  const method = options.method ?? "GET";
  const headers: Record<string, string> = { Accept: "application/json" };
  if (method !== "GET" && method !== "HEAD") headers["X-Manolo-Request"] = "1";
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(path, {
    method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body),
    credentials: "same-origin", mode: "same-origin", redirect: "error", cache: "no-store",
    signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
  });
  if (response.status === 401) openRelaySignIn();
  if (!response.ok) throw new WorkspaceRequestError(response.status);
  return response.json() as Promise<T>;
}
