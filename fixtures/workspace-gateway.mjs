// A faithful fixture for the failure this file's regression tests are about: an owner whose Manolo session ends while the
// workspace is open, behind an authenticating gateway that answers with its own sign-in redirect instead of the relay's
// JSON. The two things a browser then does - and a Node `fetch` does not - are modelled here from the Fetch standard, so
// the client's own code is exercised against the behaviour that causes the symptom rather than against a convenient answer.
//
// What is modelled, and why each part is load-bearing:
//   - `redirect: "error"` (what `web/lib/workspace-api.ts` sent before this fix) turns any redirect into a network error:
//     the promise rejects with a `TypeError`, exactly like a dead connection. That is the production symptom - "the UI
//     looks signed in, everything fails, a hard refresh fixes it" - and `challengeAsNetworkError` below shows it.
//   - `redirect: "manual"` turns the same redirect into an opaque-redirect filtered response: `type: "opaqueredirect"`,
//     status 0, and no headers or URL at all. It is the only form in which a challenge is observable without being
//     followed, so the request mode is the thing the workspace can act on.
//   - The gateway answers before the relay does. A request it stops never reaches `/api/*`, which is why an ended sign-in
//     cannot be inferred from the relay's own refusals.
//
// Nothing here contacts a network or reads a credential: `installWorkspaceEdge` replaces `globalThis.fetch` (and
// `globalThis.window`, for the one document navigation the workspace is allowed to make) and returns the handles a test
// needs to inspect them. `installWorkspaceStorage` does the same for `localStorage`, which is where Chat keeps the turn ID
// it has submitted but not had confirmed.

// Where a gateway sends a browser whose session ended. The workspace must never read, follow or repeat it: it is a
// destination from a response, not from its own code, so the tests assert it appears in no navigation and no request.
export const GATEWAY_DESTINATION =
  "https://accounts.google.example/o/oauth2/v2/auth?client_id=manolo.apps.example" +
  "&redirect_uri=http%3A%2F%2Fmanolo.invalid%2Foauth2%2Fcallback&response_type=code&scope=openid+email&state=st-4f21";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

// The Fetch standard's opaque-redirect filtered response, which is what a `redirect: "manual"` request receives for a
// redirect. Every field that could name the destination is empty by design.
function opaqueRedirect() {
  return {
    type: "opaqueredirect",
    status: 0,
    ok: false,
    redirected: false,
    url: "",
    headers: new Headers(),
    body: null,
    bodyUsed: false,
    json: async () => {
      throw new SyntaxError("Unexpected end of JSON input");
    },
    text: async () => "",
  };
}

// The relay's answers for the routes the two app clients call, in the shapes they parse. A test can pass its own `answer`
// to make one route refuse, fail or answer differently. Both the Next workspace's own agent-workspace reads and the retained
// routes answer the same shapes, so a test can choose which surface answers.
export const relayAnswers = (path, init = {}) => {
  const method = init.method ?? "GET";
  if (path === "/api/session") return { body: { user: "owner", agent: "primary", via: "proxy", browser: false } };
  if (path === "/api/agent-workspace/v2/counts") return { body: { tasks: { running: 0, paused: 0 }, inbox: { questions: 0, reports: 0 } } };
  if (path.startsWith("/api/agent-workspace/v2/tasks?")) return { body: { active: [], history: [], blueprints: [] } };
  if (path.startsWith("/api/tasks?")) return { body: { active: [], history: [], blueprints: [] } };
  if (path === "/api/workspace/counts") return { body: { tasks: { running: 0, paused: 0 }, inbox: { questions: 0, reports: 0 } } };
  if (path === "/api/turns" && method === "POST") return { body: { status: "pending", activity: "queued" } };
  if (path.startsWith("/api/turns/")) return { body: { status: "done", text: "Done." } };
  return { status: 404, body: { error: "Not found" } };
};

// Installs the edge and returns its handles:
//   `calls`       every request the client made, in order, with the options it sent;
//   `navigations` every document navigation the client asked for (and nothing else can add to it);
//   `expire()`     the gateway's session ends: from here it answers every request with its sign-in redirect;
//   `restore()`    a signed-in gateway again, which is what a hard reload walks through;
//   `uninstall()`  puts the two globals back.
export function installWorkspaceEdge({ answer = relayAnswers } = {}) {
  const calls = [];
  const navigations = [];
  const previousFetch = globalThis.fetch;
  const previousWindow = globalThis.window;
  const edge = {
    calls,
    navigations,
    expired: false,
    callsTo: (path, method = "GET") =>
      calls.filter((call) => call.path === path && (call.init.method ?? "GET") === method),
    expire() {
      edge.expired = true;
    },
    restore() {
      edge.expired = false;
    },
    uninstall() {
      globalThis.fetch = previousFetch;
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;
    },
  };

  // The one navigation the workspace is allowed: a reload of this page, whose destination is the page itself and never a
  // value out of a response.
  globalThis.window = {
    location: {
      reload() {
        navigations.push("reload");
      },
      replace(path) {
        navigations.push(path);
      },
      assign(path) {
        navigations.push(path);
      },
    },
  };

  globalThis.fetch = async (path, init = {}) => {
    // A browser does not send a request whose signal is already aborted; it rejects with the abort reason. This is what a
    // panel's unmounted read or a hidden tab's cancelled poll looks like, and no route fallback may be built from it.
    if (init.signal?.aborted) throw new DOMException("This operation was aborted", "AbortError");
    calls.push({ path, init });
    if (edge.expired) {
      // The gateway answers, so the relay is never reached; the browser's redirect mode then decides what the client sees.
      if (init.redirect === "error") throw new TypeError("Failed to fetch");
      if (init.redirect === "manual") return opaqueRedirect();
      // `follow` would leave the origin with the browser's own navigation; no client here asks for it.
      return opaqueRedirect();
    }
    const reply = answer(path, init);
    if (reply.transport === "offline") throw new TypeError("Failed to fetch");
    if (reply.transport === "timeout") {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }
    return json(reply.body, reply.status ?? 200);
  };

  return edge;
}

// The same expired gateway, seen through the request mode the workspace used before this fix. A test uses it to show that
// the symptom is not a mystery: with `redirect: "error"` there is nothing left to tell an ended sign-in from a dead
// network, because the browser reports both as the same rejected promise.
export async function challengeAsNetworkError() {
  const edge = installWorkspaceEdge();
  try {
    edge.expire();
    return await globalThis.fetch("/api/tasks?status=active", { method: "GET", redirect: "error" });
  } catch (error) {
    return error;
  } finally {
    edge.uninstall();
  }
}

// A `localStorage` with the three methods `web/features/chat/pending.ts` relies on, so a test can follow the record a
// submit writes and a later read reconciles. Returns the backing map, so a test can inspect it directly too.
export function installWorkspaceStorage() {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const entries = new Map();
  const storage = {
    get length() {
      return entries.size;
    },
    key: (index) => [...entries.keys()][index] ?? null,
    getItem: (key) => (entries.has(key) ? entries.get(key) : null),
    setItem: (key, value) => void entries.set(key, String(value)),
    removeItem: (key) => void entries.delete(key),
    clear: () => entries.clear(),
  };
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  return {
    entries,
    uninstall() {
      if (previous) Object.defineProperty(globalThis, "localStorage", previous);
      else delete globalThis.localStorage;
    },
  };
}
