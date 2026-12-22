// Local functional proof for the Roam pilot packaging.
//
// Run with the pinned Node 26.15.1 runtime:
//   roam/node_modules/node-linux-x64/bin/node roam/ops/proof.mjs
//
// It uses rootless podman to simulate two Kubernetes pods: separate non-root
// (uid 10001) stock Roam 1.11.0 servers, each with its own disposable home,
// root-owned /etc/pi/pi.json device policy, and a proxy container sharing the
// pod network namespace. It never touches a live cluster, real accounts, or
// public images.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const image = process.env.ROAM_PILOT_IMAGE ?? "localhost/roam-pilot:local";
const nodeVersion = process.versions.node;
assert.equal(nodeVersion, "26.15.1", `run with pinned Node 26.15.1 (got ${nodeVersion})`);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const redact = (text) =>
  String(text)
    .replace(/(_pi-roam\/sign-in\/owner\/#)[A-Za-z0-9_-]+/g, "$1<redacted>")
    .replace(/(pi\.token\.)[A-Za-z0-9_-]+/g, "$1<redacted>");

function podman(args, { allowFail = false, input, timeout = 120_000 } = {}) {
  const result = spawnSync("podman", args, { encoding: "utf8", input, timeout });
  if (result.error) throw result.error;
  if (!allowFail && result.status !== 0) {
    throw new Error(`podman ${args[0]} failed: ${redact((result.stderr || result.stdout || "").trim()).slice(0, 1200)}`);
  }
  return result;
}

function podmanOk(args) {
  return podman(args, { allowFail: true }).status === 0;
}

function ensureImage() {
  if (podmanOk(["image", "exists", image])) return;
  console.log(`building ${image} from pinned dependencies in this checkout`);
  const result = podman(
    [
      "build",
      "--ignorefile",
      path.join(here, "containerignore"),
      "-f",
      path.join(here, "Containerfile.offline"),
      "-t",
      image,
      repoRoot,
    ],
    { timeout: 300_000 },
  );
  process.stdout.write(result.stdout.split("\n").slice(-3).join("\n") + "\n");
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function findChrome() {
  const candidates = [];
  if (process.env.CHROMIUM_BIN) candidates.push(process.env.CHROMIUM_BIN);
  const which = spawnSync("bash", ["-lc", "command -v chrome-headless-shell || mise exec -- which chrome-headless-shell"], {
    encoding: "utf8",
  });
  if (which.status === 0) candidates.push(which.stdout.trim().split("\n")[0]);
  for (const candidate of candidates) {
    if (!candidate || !existsSync(candidate)) continue;
    const resolved = realpathSync(candidate);
    const dir = path.dirname(resolved);
    if (existsSync(path.join(dir, "icudtl.dat")) && existsSync(path.join(dir, "headless_lib_data.pak"))) return resolved;
  }
  throw new Error("chrome-headless-shell not found; set CHROMIUM_BIN");
}

function makeHome(root, name) {
  const dir = path.join(root, name);
  const home = path.join(dir, "home");
  const etcPi = path.join(dir, "etc-pi");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(etcPi, { recursive: true, mode: 0o755 });
  // A valid owner-folder plugin that the scoped device policy must not load.
  const probe = path.join(home, ".config/pi/server/default/plugins/owner-probe");
  mkdirSync(probe, { recursive: true, mode: 0o755 });
  copyFileSync(
    path.join(here, "fixtures/owner-probe/plugin.json"),
    path.join(probe, "plugin.json"),
  );
  copyFileSync(path.join(here, "pi.json"), path.join(etcPi, "pi.json"));
  // In rootless podman, the host invoking user maps to container uid 0 and the
  // subuid range maps to uid 10001. The policy directory appears root-owned
  // (as a Kubernetes ConfigMap does); the home directory must belong to 10001.
  execFileSync("podman", ["unshare", "chown", "-R", "10001:10001", home], { stdio: "ignore" });
  execFileSync("chmod", ["0755", etcPi]);
  execFileSync("chmod", ["0644", path.join(etcPi, "pi.json")]);
  return { dir, home, etcPi };
}

function runRoam(pod, home, name) {
  const roamName = `${name}-roam`;
  podman([
    "run",
    "-d",
    "--pod",
    pod,
    "--user",
    "10001:10001",
    "--read-only",
    "--tmpfs",
    "/tmp",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--name",
    roamName,
    "--volume",
    `${home.etcPi}:/etc/pi:ro`,
    "--volume",
    `${home.home}:/home/roam:rw`,
    image,
    "/usr/local/bin/node",
    "/opt/roam/node_modules/@earendil-works/pi-roam/dist/pi-roam.js",
    "--pi",
    "default",
    "server",
    "--port",
    "8799",
  ]);
  return roamName;
}

function runProxy(pod, name) {
  const proxyName = `${name}-proxy`;
  podman([
    "run",
    "-d",
    "--pod",
    pod,
    "--user",
    "10001:10001",
    "--read-only",
    "--tmpfs",
    "/tmp",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--name",
    proxyName,
    "--env",
    "PROXY_HOST=0.0.0.0",
    "--env",
    "PROXY_PORT=8080",
    "--env",
    "ROAM_UPSTREAM=http://127.0.0.1:8799",
    image,
    "/usr/local/bin/node",
    "/opt/roam/ops/proxy.mjs",
  ]);
  return proxyName;
}

function startHome(pod, home, name, port, domain) {
  return {
    roamName: runRoam(pod, home, name),
    proxyName: runProxy(pod, name),
    port,
    domain,
  };
}

async function waitOwnerLink(roamName, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const logs = podman(["logs", roamName], { allowFail: true });
    const out = `${logs.stdout ?? ""}\n${logs.stderr ?? ""}`;
    const match = out.match(/https?:\/\/127\.0\.0\.1:8799\/_pi-roam\/sign-in\/owner\/#[A-Za-z0-9_-]+/);
    if (match) return match[0];
    const running = podman(["inspect", "--format", "{{.State.Running}}", roamName], { allowFail: true });
    if (running.stdout?.trim() !== "true") {
      throw new Error(`${roamName} exited before printing an owner link: ${redact(out).slice(-1000)}`);
    }
    await sleep(250);
  }
  throw new Error(`${roamName} did not print an owner link`);
}

async function waitReady(port, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/__roam_proxy/readyz`, { signal: AbortSignal.timeout(1500) });
      if (res.status === 200) {
        const root = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) });
        if (root.status === 200) return;
      }
    } catch {
      // not ready yet
    }
    await sleep(250);
  }
  throw new Error(`proxy on ${port} did not become ready`);
}

function inContainer(container, args, { allowFail = false } = {}) {
  return podman(
    [
      "exec",
      "--user",
      "10001:10001",
      "-e",
      "HOME=/home/roam",
      "-e",
      "XDG_CONFIG_HOME=/home/roam/.config",
      "-e",
      "XDG_DATA_HOME=/home/roam/.local/share",
      "-e",
      "XDG_STATE_HOME=/home/roam/.local/state",
      "-e",
      "XDG_CACHE_HOME=/home/roam/.cache",
      container,
      "/usr/local/bin/node",
      ...args,
    ],
    { allowFail },
  );
}

function piInContainer(container, args, opts) {
  return inContainer(
    container,
    ["/opt/roam/node_modules/@earendil-works/pi-roam/dist/pi-roam.js", ...args],
    opts,
  );
}

function assertPolicy(roamName) {
  const config = piInContainer(roamName, ["--pi", "default", "config", "check"]);
  const text = config.stdout;
  assert.match(text, /device policy\s+\/etc\/pi\/pi\.json\s+read/);
  assert.match(text, /\/plugins\/ownFolder\s+applied\s+false in force \(device policy\)/);
  assert.match(text, /\/plugins\/allowSources\s+applied\s+\[\] in force \(device policy\)/);
  assert.match(text, /\/plugins\/deny\s+applied\s+\["pi\.agent-to-agent","pi\.radius"\] in force \(device policy\)/);
  assert.match(text, /\/kinds\/pi\.providers\.model-provider\/make\s+applied\s+applied \(device policy\)/);
  assert.match(text, /\/kinds\/pi\.mcp\.server\/allow\s+applied\s+applied \(device policy\)/);
  assert.doesNotMatch(text, /not-applied|not applied|can't be applied/i);

  const listed = piInContainer(roamName, ["--pi", "default", "plugin", "list", "--json"]).stdout;
  const payload = JSON.parse(listed);
  const rows = Array.isArray(payload) ? payload : payload.plugins;
  assert.ok(Array.isArray(rows) && rows.length > 0, "plugin list should be non-empty");
  assert.ok(!rows.some((row) => row.name === "owner.probe" || row.name === "owner-probe"), "owner-folder plugin must not load");
  for (const denied of ["pi.agent-to-agent", "pi.radius"]) {
    const row = rows.find((item) => item.name === denied);
    assert.ok(row, `${denied} should be listed with its denied switch`);
    assert.equal(row.state, "off");
    assert.equal(row.switch?.kind, "locked");
    assert.equal(row.switch?.on, false);
    assert.match(JSON.stringify(row.switch?.by), /\/etc\/pi\/pi\.json/);
  }
  assert.equal(rows.find((item) => item.name === "pi.ssh")?.state, "loaded");
  assert.equal(rows.find((item) => item.name === "pi.mcp")?.state, "loaded");
}

function assertLoopbackOnly(roamName) {
  const probe = `
    const net = require("node:net");
    const os = require("node:os");
    const external = Object.values(os.networkInterfaces()).flat()
      .filter((item) => item.family === "IPv4" && !item.internal).map((item) => item.address);
    (async () => {
      const loopback = await fetch("http://127.0.0.1:8799/").then((r) => r.status).catch((e) => "error:" + (e.cause?.code ?? e.name));
      let nonLoopback = "no-external-interface";
      if (external[0]) {
        nonLoopback = await fetch("http://" + external[0] + ":8799/", { signal: AbortSignal.timeout(1500) })
          .then((r) => "reachable:" + r.status).catch((e) => e.cause?.code ?? e.name);
      }
      console.log(JSON.stringify({ loopback, nonLoopback, external: external[0] ?? null }));
    })();
  `;
  const result = inContainer(roamName, ["-e", probe]).stdout.trim();
  const info = JSON.parse(result.split("\n").pop());
  assert.equal(info.loopback, 200, "Roam must answer on loopback inside the pod");
  assert.ok(info.external, "pod must have a non-loopback interface for the isolation check");
  assert.equal(info.nonLoopback, "ECONNREFUSED", "Roam must not listen on the pod network interface");
}

function trackSockets(page) {
  const sockets = [];
  page.on("websocket", (ws) => {
    const rec = { url: ws.url(), frames: 0, closed: false, error: null };
    sockets.push(rec);
    ws.on("framereceived", () => rec.frames++);
    ws.on("framesent", () => rec.frames++);
    ws.on("close", () => rec.closed = true);
    ws.on("socketerror", (error) => (rec.error = String(error)));
  });
  return sockets;
}

async function waitSocket(sockets, port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = sockets.find(
      (item) => item.url.startsWith(`ws://127.0.0.1:${port}/chord`) && item.frames > 0 && !item.error && !item.closed,
    );
    if (hit) return hit;
    await sleep(200);
  }
  throw new Error(`no authenticated WebSocket through proxy on ${port}: ${JSON.stringify(sockets)}`);
}

async function openSignedIn(browser, port, link, viewport) {
  const url = new URL(link);
  const target = `http://127.0.0.1:${port}${url.pathname}${url.search}${url.hash}`;
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const sockets = trackSockets(page);
  try {
    await page.goto(target);
    await page.waitForURL(`http://127.0.0.1:${port}/`);
  } catch {
    await context.close();
    throw new Error(`owner sign-in through the proxy did not complete on port ${port}`);
  }
  const token = await page.waitForFunction(() => localStorage.getItem("pi.sign-in"), null, { timeout: 10_000 })
    .then((handle) => handle.jsonValue());
  assert.ok(typeof token === "string" && token.length > 10, "sign-in token must be stored at the proxy origin");
  const socket = await waitSocket(sockets, port);
  return { context, page, sockets, socket, token };
}

async function reopenSignedIn(browser, context, port) {
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const sockets = trackSockets(page);
  await page.goto(`http://127.0.0.1:${port}/`);
  const socket = await waitSocket(sockets, port);
  return { page, sockets, socket };
}

function stateInfo(container) {
  const code = `
    const fs = require("node:fs");
    const file = "/home/roam/.local/share/pi/pis/default/server/store.sqlite";
    console.log(JSON.stringify({ exists: fs.existsSync(file), size: fs.existsSync(file) ? fs.statSync(file).size : 0 }));
  `;
  const out = inContainer(container, ["-e", code]).stdout.trim().split("\n").pop();
  return JSON.parse(out);
}

const cleanup = { pods: [], browser: null, root: null };
try {
  assert.ok(podmanOk(["--version"]), "podman is required");
  ensureImage();
  const chrome = findChrome();
  const root = mkdtempSync(path.join(tmpdir(), "roam-ops-proof-"));
  cleanup.root = root;
  const aliceHome = makeHome(root, "alice");
  const bobHome = makeHome(root, "bob");
  assert.notEqual(aliceHome.home, bobHome.home);

  const [alicePort, bobPort] = await Promise.all([freePort(), freePort()]);
  const alicePod = `roam-proof-a-${process.pid}`;
  const bobPod = `roam-proof-b-${process.pid}`;
  cleanup.pods.push(alicePod, bobPod);
  podman(["pod", "create", "--name", alicePod, "--network", "podman", "--publish", `127.0.0.1:${alicePort}:8080`]);
  podman(["pod", "create", "--name", bobPod, "--network", "podman", "--publish", `127.0.0.1:${bobPort}:8080`]);

  const alice = startHome(alicePod, aliceHome, "a", alicePort, "alice");
  const bob = startHome(bobPod, bobHome, "b", bobPort, "bob");
  const [aliceLink, bobLink] = await Promise.all([
    waitOwnerLink(alice.roamName),
    waitOwnerLink(bob.roamName),
  ]);
  await Promise.all([waitReady(alicePort), waitReady(bobPort)]);
  console.log(`PASS two isolated uid 10001 stock Roam 1.11.0 homes booted on pinned Node ${nodeVersion} with root-owned scoped policy`);

  assertPolicy(alice.roamName);
  assertPolicy(bob.roamName);
  assertLoopbackOnly(alice.roamName);
  assertLoopbackOnly(bob.roamName);
  await assert.rejects(fetch("http://127.0.0.1:8799/", { signal: AbortSignal.timeout(1500) }));
  console.log("PASS scoped policy enforced, upstream loopback-only, and no direct host port for Roam");

  const aliceState = stateInfo(alice.roamName);
  assert.ok(aliceState.exists && aliceState.size > 0, "alice store.sqlite must exist on its home volume");

  cleanup.browser = await chromium.launch({ executablePath: chrome });
  const a = await openSignedIn(cleanup.browser, alicePort, aliceLink, { width: 1280, height: 900 });
  const b = await openSignedIn(cleanup.browser, bobPort, bobLink, { width: 390, height: 844 });
  assert.notEqual(a.token, b.token);
  // The browser origin is the proxy origin; the private loopback origin was never used.
  assert.equal(new URL(a.page.url()).origin, `http://127.0.0.1:${alicePort}`);
  assert.equal(new URL(b.page.url()).origin, `http://127.0.0.1:${bobPort}`);
  console.log("PASS HTTP sign-in and authenticated WebSocket work through each same-pod proxy; two homes have independent sign-ins");

  // Replace Alice's pod container on the same home volume while Bob keeps running.
  podman(["rm", "-f", alice.roamName]);
  await sleep(400);
  const restartedName = runRoam(alicePod, aliceHome, "a2");
  await waitOwnerLink(restartedName);
  await waitReady(alicePort);
  const reloaded = await reopenSignedIn(cleanup.browser, a.context, alicePort);
  assert.ok(reloaded.socket.frames > 0);
  const aliceStateAfter = stateInfo(restartedName);
  assert.ok(aliceStateAfter.exists && aliceStateAfter.size >= aliceState.size, "alice store.sqlite must survive replacement");
  await waitReady(bobPort);
  assert.ok(!b.socket.closed && !b.socket.error, "Bob's WebSocket must stay healthy while Alice is replaced");
  console.log("PASS single-writer replacement on the same home volume keeps state and sign-in; peer home stays up");

  await a.context.close();
  await b.context.close();
  console.log(`PASS proof complete; tokens and disposable homes discarded`);
} finally {
  await cleanup.browser?.close().catch(() => {});
  for (const pod of cleanup.pods.reverse()) {
    spawnSync("podman", ["pod", "rm", "-f", "-t", "0", pod], { stdio: "ignore" });
  }
  if (cleanup.root) {
    spawnSync("podman", ["unshare", "rm", "-rf", cleanup.root], { stdio: "ignore" });
    try {
      rmSync(cleanup.root, { recursive: true, force: true });
    } catch {
      // best effort; files under the subuid range may need podman unshare
    }
  }
}
