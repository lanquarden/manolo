// One stock Pi per PVC. Only the proxy receives the gateway credential.
import { randomBytes } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";
import { homeProxy, roamOrigin, roamPort } from "../ops/proxy.mjs";
import { operationalMetrics, prepareStartup, startUpdates } from "../updates/controller.mjs";
import { applyOwnerName, validOwnerName } from "./owner-name.mjs";

let metrics = operationalMetrics;
const listen = homeProxy(process.env.MANOLO_HOME_KEY, session, () => metrics(), adminSession);
const home = process.env.HOME;
if (!home || !isAbsolute(home) || resolve(home) === "/") throw new Error("a private HOME is required");
const ownerName = process.env.MANOLO_OWNER_NAME;
if (ownerName !== undefined && !validOwnerName(ownerName)) throw new Error("invalid MANOLO_OWNER_NAME");
process.umask(0o077);
// Restore an interrupted directory swap before stock discovery can load partial state.
const finishStartup = await prepareStartup({ home, origin: roamOrigin, usageProtocol: 1 }).catch(() => {
  console.error("retained capability verification failed");
  process.exit(1);
});
const project = resolve(home, "manolo/project");
await mkdir(resolve(project, "state"), { recursive: true });
const cli = resolve(import.meta.dirname, "../node_modules/@earendil-works/pi-roam/dist/pi-roam.js");
// Default XDG paths under HOME. Do not inherit provider keys, user config
// overrides or the offline trial's restrictions on making model providers.
const options = {
  cwd: home,
  env: { HOME: home, PATH: process.env.PATH, LANG: "C.UTF-8", TMPDIR: "/tmp", NODE_ENV: "production",
    // Protocol support only. No plugin selection, caller rights or grant.
    MANOLO_USAGE_CONTROLLER: "1",
    MANOLO_PROJECT_DIR: project, PI_HOUSEHOLD_MEMBER_FILE: resolve(home, "manolo/household.json") },
};
// Opt in to the managed Auditor surface, never to a route or an audit grant.
if (process.env.MANOLO_AUDITOR_V1 === "enabled") options.env.MANOLO_AUDITOR_V1 = "enabled";
// The optional binding is a home-specific, operator-provisioned digest.
const adminBinding = process.env.MANOLO_ADMIN_BINDING;
if (adminBinding && /^[a-f0-9]{64}$/.test(adminBinding)) {
  options.env.MANOLO_ADMIN_BINDING = adminBinding;
  options.env.MANOLO_ADMIN_LOOPBACK = randomBytes(32).toString("hex");
}
async function adminSession(binding) {
  const key = options.env.MANOLO_ADMIN_LOOPBACK;
  if (!key || binding !== adminBinding) throw Error();
  const response = await fetch(`${roamOrigin}/__manolo/co-owner`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { origin: roamOrigin, "x-manolo-loopback": key },
  });
  if (response.status !== 200 || !response.headers.get("content-type")?.startsWith("application/json")) throw Error();
  const { token } = await response.json();
  if (typeof token !== "string" || !token) throw Error();
  return token;
}

// Per-home commit attribution only. GitHub login lives on the private PVC.
for (const name of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) {
  if (process.env[name]) options.env[name] = process.env[name];
}
const stop = new AbortController();
const run = promisify(execFile);
let pending = Promise.resolve();

// The native CLI replaces the previous single-use link. Serialize the entire
// issue/redeem pair, including across requests from different browser tabs.
function session() {
  const result = pending.then(redeem);
  pending = result.catch(() => {});
  return result;
}

async function redeem() {
  stop.signal.throwIfAborted();
  const { stdout } = await run(process.execPath, [cli, "--pi", "default"], {
    ...options, signal: stop.signal, timeout: 10000,
  });
  const endpoint = `${roamOrigin}/_pi-roam/sign-in/owner/`;
  const fragment = stdout.split(`${endpoint}#`)[1]?.match(/^([\w-]+)(?:\s|$)/)?.[1];
  if (!fragment) throw new Error("owner link unavailable");
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { origin: roamOrigin, "content-type": "application/json" },
    body: JSON.stringify({ token: fragment }),
    redirect: "error",
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]),
  });
  if (response.status !== 200) throw new Error("owner link refused");
  const { token } = await response.json();
  if (typeof token !== "string" || !token) throw new Error("session unavailable");
  return token;
}

// Roam 1.12's foreground server uses IPC to report readiness when supervised
// and skips printing an initial owner link. Never pipe CLI output to pod logs.
const roam = spawn(process.execPath, [cli, "server", "--pi", "default", "--port", roamPort], {
  ...options, stdio: ["ignore", "ignore", "ignore", "ipc"],
});
let proxy;
let stopUpdates;
let starting = false;
roam.on("message", async (msg) => {
  if (msg.kind !== "listening" || starting || stop.signal.aborted) return;
  if (msg.port !== Number(roamPort)) return shutdown(1);
  starting = true;
  try { await finishStartup?.(); }
  catch { return shutdown(1); }
  if (stop.signal.aborted) return;
  if (ownerName !== undefined) {
    // Serialize the startup seed before browser session issuance, so a new
    // browser session cannot arrive ahead of the owner's display name.
    const applied = session()
      .then(token => applyOwnerName({ port: Number(roamPort), token, name: ownerName }))
      .catch(() => {
        if (!stop.signal.aborted) console.error("owner display name not applied");
      });
    pending = applied;
  }
  proxy = listen();
  proxy.once("error", () => shutdown(1));
  if (process.env.MANOLO_UPDATE_REPOSITORY) {
    startUpdates({ home, origin: roamOrigin, exposeMetrics: read => { metrics = read; } }).then(close => {
      if (stop.signal.aborted) close();
      else stopUpdates = close;
    }).catch(() => shutdown(1));
  }
});

function shutdown(code) {
  if (stop.signal.aborted) return;
  if (code) console.error("home server unavailable");
  process.exitCode = code;
  stop.abort();
  stopUpdates?.();
  proxy?.close();
  roam.kill("SIGTERM");
  setTimeout(() => roam.kill("SIGKILL"), 10000).unref();
}
process.once("SIGINT", () => shutdown(0));
process.once("SIGTERM", () => shutdown(0));
roam.once("error", () => shutdown(1));
roam.once("close", () => {
  if (!stop.signal.aborted) shutdown(1);
  // Upgraded sockets are not covered by http.Server.close().
  process.exit(process.exitCode);
});
