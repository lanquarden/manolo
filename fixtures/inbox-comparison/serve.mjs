// Serve the rendered panes to a Task pod's own browser, on loopback and nothing else.
//
// A Task can only put a picture into an Inbox item by capturing the browser it already has (`preview_image`), so the
// panes this fixture renders have to be reachable from that browser. This is the smallest server that does it: the
// files the render step wrote, resolved through a list built at start, on 127.0.0.1, with no directory listing, no
// redirects and no path that leaves the directory. It is a fixture for one capture, not a static host.

import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, isAbsolute, join, normalize, relative, resolve } from "node:path";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
};

export async function startPaneServer({ dir, host = "127.0.0.1" }) {
  const root = resolve(dir);
  const server = createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD" });
      res.end();
      return;
    }
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const file = normalize(join(root, decodeURIComponent(path === "/" ? "/stages.json" : path)));
    const rel = relative(root, file);
    if (rel.startsWith("..") || isAbsolute(rel) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
    res.writeHead(200, {
      "content-type": TYPES[extname(file)] ?? "application/octet-stream",
      "content-length": statSync(file).size,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    if (req.method === "HEAD") return res.end();
    return createReadStream(file).pipe(res);
  });
  await new Promise((ready, fail) => {
    server.once("error", fail);
    server.listen(0, host, ready);
  });
  const { port } = server.address();
  return {
    origin: `http://${host}:${port}`,
    async close() {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
}

function argument(name) {
  const index = process.argv.findIndex((value) => value === `--${name}` || value.startsWith(`--${name}=`));
  if (index === -1) return undefined;
  const [head, inline] = process.argv[index].split("=");
  if (inline !== undefined) return inline;
  if (head === `--${name}`) {
    const next = process.argv[index + 1];
    return next !== undefined && !next.startsWith("--") ? next : true;
  }
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  const dir = argument("dir");
  if (typeof dir !== "string") {
    process.stderr.write("inbox-comparison serve: --dir <rendered pane directory> is required\n");
    process.exitCode = 1;
  } else {
    const server = await startPaneServer({ dir });
    process.stdout.write(`inbox comparison panes on ${server.origin}\n`);
    process.stdout.write("Ctrl+C to stop.\n");
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, async () => { await server.close(); process.exit(0); });
  }
}
