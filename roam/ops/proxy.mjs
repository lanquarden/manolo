// Same-pod reverse proxy for one stock Roam home.
//
// Roam 1.11.0 listens only on 127.0.0.1. This process listens on the pod
// network and forwards HTTP and WebSocket upgrades to that private loopback
// listener. It has no filesystem or account credentials and never logs
// request headers, paths with tokens, or subprotocols.
import http from "node:http";
import net from "node:net";

const upstreamUrl = new URL(process.env.ROAM_UPSTREAM ?? "http://127.0.0.1:8799");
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
  const out = {};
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
    if (typeof value === "string" && value.includes(upstreamOrigin)) {
      headers[name] = value.replaceAll(upstreamOrigin, proxyOrigin);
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

const server = http.createServer((req, res) => {
  const path = req.url ?? "/";
  if (path === "/__roam_proxy/healthz") {
    sendText(res, 200, "ok\n");
    return;
  }
  if (path === "/__roam_proxy/readyz") {
    upstreamReady().then((ok) => sendText(res, ok ? 200 : 503, ok ? "ready\n" : "upstream unavailable\n"));
    return;
  }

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
});

server.on("upgrade", (req, clientSocket, head) => {
  const headers = upstreamHeaders(req, { upgrade: true });
  const upstream = net.connect({ host: upstreamHost, port: upstreamPort });
  let connected = false;

  clientSocket.on("error", () => upstream.destroy());
  upstream.on("error", () => {
    if (!clientSocket.destroyed) {
      try {
        clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      } catch {
        clientSocket.destroy();
      }
    }
    clientSocket.destroy();
  });

  upstream.once("connect", () => {
    connected = true;
    let request = `${req.method} ${req.url} HTTP/1.1\r\n`;
    for (const [name, value] of Object.entries(headers)) {
      if (Array.isArray(value)) for (const part of value) request += `${name}: ${part}\r\n`;
      else if (value !== undefined) request += `${name}: ${value}\r\n`;
    }
    request += "\r\n";
    upstream.write(request);
    if (head.length > 0) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });

  clientSocket.once("close", () => upstream.destroy());
  upstream.once("close", () => {
    if (!clientSocket.destroyed) clientSocket.destroy();
  });
  // If the client closes before the upstream connects, stop waiting.
  clientSocket.once("error", () => {
    if (!connected) upstream.destroy();
  });
});

server.on("clientError", (_error, socket) => {
  if (!socket.destroyed) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
});

server.listen(listenPort, listenHost, () => {
  console.log(`roam proxy listening on http://${listenHost}:${listenPort} -> http://${upstreamHost}:${upstreamPort}`);
});

function shutdown(signal) {
  console.log(`roam proxy stopping on ${signal}`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
