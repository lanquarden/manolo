// A loopback fixture relay: it serves the real Next export from `web/out` under `/next-workspace/` and answers the four
// Chat routes with the scripted frames from `stages.mjs`. The page, its components, its poll loop and its request
// helpers are the repository's own unmodified code; only the relay behind them is a fixture.
//
// What the routes promise, and why they can be this small:
//   - every payload is shaped like `src/relay.mjs`'s own projection (`relayLive`, the turn-reply route, `GET /api/turns`),
//     so the browser cannot tell the difference in kind - only in content;
//   - a poll answers with the frame the script is on, and only the driver moves the script on (through
//     `/__fixture/advance`). The page polls on its real 800 ms interval while an intermediate state stays on screen
//     until it has been captured, so a fast poll cannot skip a stage;
//   - every other `/api/*` route answers 404. The workspace treats 404 as "this relay does not have that" (sessions,
//     counts), which keeps the shell's other panels out of the capture without pretending they have data.
//
// Nothing here writes, signs in, reaches another host or reads a repository file. It binds 127.0.0.1 only, serves only
// `web/out`, and is meant to run for the length of one capture.

import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, relative, isAbsolute } from "node:path";
import { RUNS } from "./stages.mjs";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
  ".map": "application/json; charset=utf-8",
};

const MAX_BODY = 16 * 1024;
const DEFAULT_ID = "fixture-turn-1";
const SETTINGS = {
  profile: "fixture-model",
  default: { model: "fixture-model", thinkingLevel: "medium" },
  profiles: [{ id: "fixture-model", model: "fixture-model", thinkingLevel: "medium" }],
  usage: { input: 4_120, output: 210, cacheRead: 3_000, cacheWrite: 0 },
  context: { tokens: 8_400, window: 200_000 },
};
const USAGE = {
  steps: [
    { model: "fixture-model", usage: { input: 3_200, output: 180, cacheRead: 2_800, cacheWrite: 0 } },
    { model: "fixture-model", usage: { input: 2_100, output: 90, cacheRead: 1_900, cacheWrite: 0 } },
  ],
  usage: { input: 5_300, output: 270, cacheRead: 4_700, cacheWrite: 0 },
};

const json = (res, status, body) => {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  res.end(text);
};

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// One run's state: the history a load reads, and the frames one POST plus each later poll walks through.
function makeState(spec, now) {
  const run = spec({ now });
  return {
    run,
    // A submit-driven run starts before its first frame and the POST picks it; a run whose first state comes from history
    // is already on frame 0, so a status check answers with it.
    cursor: run.prepare === "draft" ? -1 : run.frames.length > 0 ? 0 : -1,
    served: [],
    turnId: run.history[0]?.id ?? DEFAULT_ID,
    submitted: undefined,
  };
}

export function startFixtureServer({ exportDir, run = "success" }) {
  let state = makeState(RUNS[run], Date.now);
  const log = [];
  const note = (entry) => {
    log.push({ at: Date.now(), ...entry });
    if (log.length > 200) log.shift();
  };

  function frameAt(index) {
    const frames = state.run.frames;
    if (index < 0 || index >= frames.length) return undefined;
    return frames[index];
  }

  // The frame the script is currently on. The driver moves the cursor, not a timer: a poll answers with the same frame
  // as often as the page asks, so an intermediate state stays on screen until it has been captured.
  function current(route) {
    const frame = frameAt(state.cursor);
    if (!frame) return undefined;
    const reply = typeof frame.reply === "function" ? frame.reply() : frame.reply;
    state.served.push({ route, id: frame.id, at: Date.now() });
    note({ kind: "serve", route, stage: frame.id, cursor: state.cursor });
    return reply;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;

    try {
      if (path === "/__fixture/select") {
        const name = url.searchParams.get("run") ?? "success";
        if (!Object.hasOwn(RUNS, name)) return json(res, 404, { error: `no fixture run ${name}` });
        state = makeState(RUNS[name], Date.now);
        note({ kind: "select", run: name });
        return json(res, 200, {
          run: state.run.id,
          label: state.run.label,
          illustrative: state.run.illustrative === true,
          initial: state.run.initial
            ? { ...state.run.initial, event: state.run.initial.event ?? null }
            : null,
          prepare: state.run.prepare ?? null,
          action: state.run.action ?? "none",
          frames: state.run.frames.map(({ id, label, note, expect, reply }) => ({ id, label, note, expect, event: reply ?? null })),
        });
      }
      if (path === "/__fixture/advance") {
        const next = state.cursor + 1;
        const frame = frameAt(next);
        if (frame) state.cursor = next;
        note({ kind: "advance", cursor: state.cursor, stage: frame ? frame.id : null });
        return json(res, 200, {
          cursor: state.cursor,
          stage: frame
            ? { id: frame.id, label: frame.label, note: frame.note, expect: frame.expect, event: frame.reply ?? null }
            : null,
          done: state.cursor === state.run.frames.length - 1,
        });
      }
      if (path === "/__fixture/state") {
        return json(res, 200, { run: state.run.id, cursor: state.cursor, served: state.served, submitted: state.submitted });
      }
      if (path === "/__fixture/log") return json(res, 200, { log });

      if (path === "/api/session") return json(res, 200, { user: "fixture-owner", agent: "fixture-agent" });
      if (path === "/api/chat/settings") return json(res, 200, SETTINGS);
      if (path === "/api/tasks/events") return json(res, 200, { events: [] });

      if (path === "/api/turns" && req.method === "GET") {
        const rows = state.run.history.map((row) => row);
        note({ kind: "history", rows: rows.length, statuses: rows.map((row) => row.status) });
        return json(res, 200, { turns: rows });
      }
      if (path === "/api/turns" && req.method === "POST") {
        const body = await readBody(req);
        let parsed = {};
        try {
          parsed = JSON.parse(body);
        } catch {
          return json(res, 400, { error: "bad json" });
        }
        state.turnId = typeof parsed.id === "string" ? parsed.id : DEFAULT_ID;
        state.submitted = { id: state.turnId, text: typeof parsed.text === "string" ? parsed.text : "" };
        note({ kind: "submit", id: state.turnId, text: state.submitted.text });
        state.cursor = 0;
        const reply = current("POST /api/turns");
        if (!reply) return json(res, 503, { error: "fixture run has no frame for a submit" });
        return json(res, 200, reply);
      }

      const usage = /^\/api\/turns\/([^/]+)\/usage$/.exec(path);
      if (usage) return json(res, 200, USAGE);
      const turn = /^\/api\/turns\/([^/]+)$/.exec(path);
      if (turn && req.method === "GET") {
        const reply = current("GET /api/turns/:id");
        if (!reply) return json(res, 404, { error: "no such turn" });
        return json(res, 200, reply);
      }

      if (path.startsWith("/api/")) return json(res, 404, { error: "no such route" });

      // The static export, at the one prefix the page addresses itself by.
      if (!path.startsWith("/next-workspace/")) return json(res, 404, { error: "not found" });
      const name = path.slice("/next-workspace/".length) || "index.html";
      const file = normalize(join(exportDir, name));
      const rel = relative(exportDir, file);
      if (rel.startsWith("..") || isAbsolute(rel) || !existsSync(file) || statSync(file).isDirectory()) {
        return json(res, 404, { error: "not found" });
      }
      res.writeHead(200, {
        "content-type": TYPES[extname(file)] ?? "application/octet-stream",
        "cache-control": "no-store",
      });
      createReadStream(file).pipe(res);
      return undefined;
    } catch (error) {
      note({ kind: "error", path, message: error instanceof Error ? error.message : String(error) });
      if (!res.headersSent) json(res, 500, { error: "fixture failure" });
      return undefined;
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        origin: `http://127.0.0.1:${port}`,
        page: `http://127.0.0.1:${port}/next-workspace/`,
        log,
        state: () => ({ run: state.run.id, cursor: state.cursor, served: state.served, submitted: state.submitted }),
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}
