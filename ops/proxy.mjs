// Same-pod reverse proxy for one stock Roam home.
//
// Roam 1.11.0 listens only on 127.0.0.1. This process listens on the pod
// network and forwards HTTP and WebSocket upgrades to that private loopback
// listener. Only runtime/home.mjs supplies a session issuer and a key.
import { timingSafeEqual } from "node:crypto";
import http from "node:http";
import net from "node:net";

export const roamPort = process.env.ROAM_PORT ?? "8799";
if (!/^[1-9]\d{0,4}$/.test(roamPort) || Number(roamPort) > 65535) throw new Error("invalid ROAM_PORT");
export const roamOrigin = `http://127.0.0.1:${roamPort}`;
const upstreamUrl = new URL(import.meta.main ? process.env.ROAM_UPSTREAM ?? roamOrigin : roamOrigin);
const allowedHosts = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
if (!allowedHosts.has(upstreamUrl.hostname) || upstreamUrl.protocol !== "http:") {
  throw new Error("ROAM_UPSTREAM must be a plain http loopback URL (127.0.0.1, ::1, or localhost)");
}
const upstreamHost = upstreamUrl.hostname === "localhost" ? "127.0.0.1" : upstreamUrl.hostname.replace(/^\[|\]$/g, "");
const upstreamPort = Number(upstreamUrl.port || 80);
const listenHost = process.env.PROXY_HOST ?? "0.0.0.0";
const listenPort = Number(process.env.PROXY_PORT ?? 8080);
const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;
if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535) throw new Error("invalid ROAM_UPSTREAM port");
if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) throw new Error("invalid PROXY_PORT");

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function stripHopByHop(headers) {
  const out = Object.create(null);
  const listed = new Set(
    String(headers.connection ?? "")
      .split(",")
      .map((part) => part.trim().toLowerCase())
      .filter(Boolean),
  );
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || listed.has(lower)) continue;
    // Roam's Chord HTTP admission treats every Forwarded/X-Forwarded-* header on
    // loopback as a relay claim, and refuses it unless a relay verifies it.
    // The same-pod proxy is transport, not a Roam relay: strip them instead.
    if (lower === "forwarded" || lower.startsWith("x-forwarded-") || lower === "x-real-ip") continue;
    if (["x-manolo-key", "x-manolo-loopback", "cookie", "set-cookie", "proxy-connection"].includes(lower)) continue;
    if (value === undefined) continue;
    out[name] = value;
  }
  return out;
}

function upstreamHeaders(req, { upgrade = false } = {}) {
  const headers = stripHopByHop(req.headers);
  const clientHost = req.headers.host ?? upstreamUrl.host;
  // The proxy is in the pod's loopback boundary, so the stock server sees a
  // local request on its own loopback origin. Rewrite only same-origin
  // browser headers; a foreign Origin stays foreign and is refused by Roam.
  headers.host = `127.0.0.1:${upstreamPort}`;
  if (typeof headers.origin === "string") {
    try {
      if (new URL(headers.origin).host === clientHost) headers.origin = upstreamOrigin;
    } catch {
      // leave an unparseable origin for Roam to refuse
    }
  }
  if (typeof headers.referer === "string") {
    try {
      const referer = new URL(headers.referer);
      if (referer.host === clientHost) headers.referer = `${upstreamOrigin}${referer.pathname}${referer.search}${referer.hash}`;
    } catch {
      // ignore an unparseable referer
    }
  }
  if (upgrade) {
    headers.connection = "Upgrade";
    headers.upgrade = req.headers.upgrade ?? "websocket";
  }
  return headers;
}

function proxyOriginOf(req) {
  const proto = String(req.headers["x-forwarded-proto"] ?? "http").split(",")[0].trim() === "https" ? "https" : "http";
  return `${proto}://${req.headers.host ?? upstreamUrl.host}`;
}

function rewriteResponseHeaders(headers, req) {
  const proxyOrigin = proxyOriginOf(req);
  for (const name of ["location", "content-location"]) {
    const value = headers[name];
    if (typeof value === "string" && (value === upstreamOrigin || value.startsWith(`${upstreamOrigin}/`))) {
      headers[name] = `${proxyOrigin}${value.slice(upstreamOrigin.length)}`;
    }
  }
  // Chord includes its local origin in CSP script-src/connect-src; the
  // browser page's origin is the proxy, so rewrite that origin in the header.
  for (const name of ["content-security-policy", "content-security-policy-report-only"]) {
    const value = headers[name];
    if (typeof value === "string") {
      headers[name] = value.replaceAll(upstreamOrigin, proxyOrigin)
        .replaceAll(upstreamOrigin.replace(/^http/, "ws"), proxyOrigin.replace(/^http/, "ws"));
    }
  }
}

function sendText(res, status, body) {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function upstreamReady(timeoutMs = 700) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: upstreamHost, port: upstreamPort });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

// Both current and legacy Roam paths serve the owner bootstrap. Check
// normalized paths as well, but never normalize a request into a session POST.
function reserved(target) {
  if (!/^\/(?!\/)/.test(target)) return true;
  try {
    const path = decodeURIComponent(target.split(/[?#]/, 1)[0]).replaceAll("\\", "/").replace(/\/{2,}/g, "/");
    const normalized = new URL(path, upstreamOrigin).pathname;
    return /^\/(?:__manolo|_(?:pi-roam|p4)\/sign-in\/owner)(?:\/|$)/i.test(normalized);
  } catch {
    return true;
  }
}

function createProxy(admit, mintSession, metrics, adminSession) {
  const server = http.createServer((req, res) => {
    const path = req.url;
    if (req.method === "GET" && path === "/__roam_proxy/healthz") {
      return sendText(res, 200, "ok\n");
    }
    if (req.method === "GET" && path === "/__roam_proxy/readyz") {
      return upstreamReady().then((ok) => sendText(res, ok ? 200 : 503, ok ? "ready\n" : "upstream unavailable\n"));
    }
    if (!admit(req)) return sendText(res, 403, "forbidden\n");
    if (metrics && req.method === "GET" && path === "/__manolo/metrics") {
      try {
        const body = JSON.stringify(metrics());
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        return res.end(body);
      } catch { return sendText(res, 503, "unavailable\n"); }
    }
    if (adminSession && req.method === "POST" && path === "/__manolo/admin-session") {
      req.resume();
      return adminSession(req.headers["x-manolo-binding"]).then((token) => {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ token }));
      }, () => sendText(res, 403, "admin unavailable\n"));
    }
    if (mintSession && req.method === "POST" && path === "/__manolo/session") {
      req.resume();
      return mintSession().then((token) => {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ token }));
      }, () => sendText(res, 503, "session unavailable\n"));
    }
    if (mintSession && reserved(path)) return sendText(res, 404, "not found\n");
    forward(req, res);
  });
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    if (!admit(req) || (mintSession && reserved(req.url)) || req.method !== "GET" ||
        req.headers.upgrade?.toLowerCase() !== "websocket" || req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0) !== 0) {
      return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    }
    upgrade(req, socket, head);
  });
  return server.listen(listenPort, listenHost);
}

export function homeProxy(key, mintSession, metrics, adminSession) {
  if (!/^[!-~]{32,}$/.test(key ?? "") || typeof mintSession !== "function") {
    throw new Error("MANOLO_HOME_KEY must contain at least 32 visible ASCII characters");
  }
  const secret = Buffer.from(key);
  return () => createProxy((req) => {
    const keys = req.headersDistinct["x-manolo-key"];
    if (keys?.length !== 1) return false;
    const candidate = Buffer.from(keys[0]);
    if (candidate.length !== secret.length || !timingSafeEqual(secret, candidate)) return false;
    const origin = req.headers.origin;
    return origin === undefined || origin === proxyOriginOf(req);
  }, mintSession, metrics, adminSession);
}

function forward(req, res) {
  const path = req.url;
  const headers = upstreamHeaders(req);
  const upstream = http.request(
    {
      host: upstreamHost,
      port: upstreamPort,
      method: req.method,
      path,
      headers,
    },
    (upstreamRes) => {
      const responseHeaders = stripHopByHop(upstreamRes.headers);
      rewriteResponseHeaders(responseHeaders, req);
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, responseHeaders);
      upstreamRes.pipe(res);
      upstreamRes.on("error", () => res.destroy());
    },
  );
  upstream.on("error", () => {
    if (!res.headersSent) sendText(res, 502, "upstream unavailable\n");
    else res.destroy();
  });
  req.on("aborted", () => upstream.destroy());
  req.pipe(upstream);
}

function upgrade(req, clientSocket, head) {
  const headers = upstreamHeaders(req, { upgrade: true });
  // Do not open a raw tunnel until Roam actually switches protocols. Otherwise
  // a rejected upgrade could carry unchecked pipelined HTTP in `head`.
  const request = http.request({ host: upstreamHost, port: upstreamPort, path: req.url, headers, agent: false });
  clientSocket.once("close", () => request.destroy());
  request.on("error", () => clientSocket.destroy());
  request.on("response", (res) => {
    res.destroy();
    clientSocket.end(`HTTP/1.1 ${res.statusCode} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  });
  request.on("upgrade", (res, upstream, first) => {
    upstream.on("error", () => clientSocket.destroy());
    upstream.once("close", () => clientSocket.destroy());
    clientSocket.once("close", () => upstream.destroy());
    if (clientSocket.destroyed || res.statusCode !== 101) return upstream.destroy();
    clientSocket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n");
    for (const [name, value] of Object.entries(stripHopByHop(res.headers))) clientSocket.write(`${name}: ${value}\r\n`);
    clientSocket.write("\r\n");
    if (first.length) clientSocket.write(first);
    if (head.length) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  request.end();
}

if (import.meta.main) {
  // The standalone offline trial redeems its own fixture links, never mints.
  const server = createProxy((req) => !req.url.startsWith("/__manolo"));
  function shutdown() {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  }
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
