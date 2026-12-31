import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { applyOwnerName, defaultOwnerName } from "./owner-name.mjs";

const host = "127.0.0.1";
const key = randomBytes(32).toString("hex");
const publicHeaders = { host: "home.example.test", origin: "https://home.example.test", "x-forwarded-proto": "https" };
const admitted = { ...publicHeaders, "x-manolo-key": key, cookie: "private=value", forwarded: "for=unknown" };
const session = "/__manolo/session";
const owner = "/_pi-roam/sign-in/owner/";

async function bind(server) {
  server.listen(0, host);
  await once(server, "listening");
  return server.address().port;
}

async function launch(t, script, env, prepare) {
  const home = await mkdtemp(join(tmpdir(), "home-test-"));
  await prepare?.(home);
  if (env.MANOLO_ADMIN_BINDING) await cp(resolve("identity/admin"), join(home, ".config/pi/server/default/plugins/manolo.admin"), { recursive: true });
  const reservation = http.createServer();
  const port = await bind(reservation);
  const local = http.createServer();
  const roamPort = await bind(local);
  await new Promise((done) => local.close(done));
  await new Promise((done) => reservation.close(done));
  const proc = spawn(process.execPath, [resolve(import.meta.dirname, script)], {
    cwd: home,
    env: { HOME: home, PATH: process.env.PATH, PROXY_HOST: host, PROXY_PORT: String(port), ROAM_PORT: String(roamPort), ...env },
  });
  let output = "";
  for (const stream of [proc.stdout, proc.stderr]) stream.on("data", (data) => { output += data; });
  const closed = once(proc, "close");
  async function stop() {
    if (proc.exitCode === null) proc.kill();
    const [code] = await closed;
    assert.ok(!output.includes(key) && !output.includes(owner) && !output.includes("pi.token."));
    return code;
  }
  t.after(async () => {
    await stop();
    await rm(home, { recursive: true, force: true });
  });
  const request = (path, headers = {}, method = "GET") => new Promise((accept, reject) => {
    const req = http.request({ host, port, path, headers, method, agent: false, signal: AbortSignal.timeout(15000) });
    req.on("error", reject);
    req.on("response", (res) => {
      let body = "";
      res.on("data", (part) => { body += part; });
      res.on("end", () => accept({ status: res.statusCode, headers: res.headers, body }));
      res.on("error", reject);
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      accept({ status: res.statusCode, headers: res.headers });
    });
    req.end();
  });
  async function ready() {
    for (let i = 0; i < 300 && proc.exitCode === null; i++) {
      if ((await request("/__roam_proxy/readyz").catch(() => null))?.status === 200) return;
      await delay(100);
    }
    assert.fail("proxy failed to start");
  }
  return { request, ready, closed, stop, roamPort, output: () => output };
}

function wsHeaders(token) {
  return {
    connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13",
    "sec-websocket-key": randomBytes(16).toString("base64"), "sec-websocket-protocol": `pi-roam, pi.token.${token}`,
  };
}

test("home refuses missing and short secrets before starting Roam", { timeout: 5000 }, async (t) => {
  for (const env of [{}, { MANOLO_HOME_KEY: "a".repeat(31) }]) {
    const child = await launch(t, "home.mjs", env);
    assert.equal((await child.closed)[0], 1);
    assert.ok(child.output().includes("MANOLO_HOME_KEY"));
  }
});

test("ROAM_PORT cannot redirect loopback redemption", async (t) => {
  for (const ROAM_PORT of ["0", "65536", "1234@elsewhere.test"]) {
    const child = await launch(t, "home.mjs", { ROAM_PORT, MANOLO_HOME_KEY: key });
    assert.equal((await child.closed)[0], 1);
    assert.ok(child.output().includes("invalid ROAM_PORT"));
  }
});

test("home refuses invalid owner display names before starting Roam", { timeout: 15000 }, async (t) => {
  for (const name of ["", " Pepijn", "Pepijn ", "a".repeat(201), "Pepijn\nMistalibio"]) {
    const child = await launch(t, "home.mjs", { MANOLO_HOME_KEY: key, MANOLO_OWNER_NAME: name });
    assert.equal((await child.closed)[0], 1);
    assert.ok(child.output().includes("MANOLO_OWNER_NAME"));
  }
});

test("home seeds the owner display name once without overriding later renames", { timeout: 120000 }, async (t) => {
  const desired = "Pepijn";
  const home = await launch(t, "home.mjs", { MANOLO_HOME_KEY: key, MANOLO_OWNER_NAME: desired });
  await home.ready();
  // Session issuance waits for the startup seed, so the owner already has the configured name.
  const minted = await home.request(session, admitted, "POST");
  assert.equal(minted.status, 200);
  const token = JSON.parse(minted.body).token;
  assert.deepEqual(await applyOwnerName({ port: home.roamPort, token, name: desired }), { changed: false, name: desired });
  assert.deepEqual(
    await applyOwnerName({ port: home.roamPort, token, name: "Pepijn de Boer", defaultName: desired }),
    { changed: true, name: "Pepijn de Boer" },
  );
  assert.deepEqual(await applyOwnerName({ port: home.roamPort, token, name: desired }), { changed: false, name: "Pepijn de Boer" });
  assert.equal(await home.stop(), 0);
  assert.ok(!home.output().includes(token));

  const plain = await launch(t, "home.mjs", { MANOLO_HOME_KEY: key });
  await plain.ready();
  const plainToken = JSON.parse((await plain.request(session, admitted, "POST")).body).token;
  assert.deepEqual(await applyOwnerName({ port: plain.roamPort, token: plainToken, name: defaultOwnerName() }), {
    changed: false, name: defaultOwnerName(),
  });
});

test("private home admits the gateway, mints independent native sessions and closes Roam", { timeout: 60000 }, async (t) => {
  const home = await launch(t, "home.mjs", { MANOLO_HOME_KEY: key });
  const { request } = home;
  await home.ready();
  const metrics = "/__manolo/metrics";
  assert.equal((await request(metrics)).status, 403);
  assert.equal((await request(metrics, admitted, "POST")).status, 404);
  const snapshot = await request(metrics, admitted);
  assert.equal(snapshot.status, 200);
  assert.deepEqual(JSON.parse(snapshot.body), { roam: "1.12.0" });
  assert.equal((await request("/__roam_proxy/healthz")).status, 200);
  assert.equal((await request("/__roam_proxy/healthz", {}, "POST")).status, 403);
  assert.equal((await request("/")).status, 403);
  assert.equal((await request(session, {}, "POST")).status, 403);
  assert.equal((await request(session, { "x-manolo-key": "b".repeat(64) }, "POST")).status, 403);
  assert.equal((await request(session, admitted)).status, 404);
  for (const path of [owner, "/_p4/sign-in/owner/?q", "/x/../_pi-roam/sign-in/own%65r/"]) {
    assert.equal((await request(path, admitted, "POST")).status, 404);
  }
  assert.equal((await request("/", { ...admitted, origin: "http://home.example.test" })).status, 403);
  const page = await request("/", admitted);
  assert.equal(page.status, 200);
  assert.ok(!page.headers["content-security-policy"]?.includes(`127.0.0.1:${home.roamPort}`), page.headers["content-security-policy"]);
  const tokens = await Promise.all([1, 2, 3].map(async () => {
    const res = await request(session, admitted, "POST");
    assert.equal(res.status, 200);
    assert.equal(res.headers["cache-control"], "no-store");
    const data = JSON.parse(res.body);
    assert.deepEqual(Object.keys(data), ["token"]);
    assert.ok(typeof data.token === "string" && data.token.length > 0);
    const status = await request("/_pi-roam/signed-in", { ...admitted, authorization: `Bearer ${data.token}` });
    assert.equal(status.status, 200);
    return data.token;
  }));
  assert.equal(new Set(tokens).size, tokens.length);
  const ws = wsHeaders(tokens[0]);
  assert.equal((await request("/chord", { ...publicHeaders, ...ws })).status, 403);
  const upgrade = await request("/chord", { ...admitted, ...ws });
  assert.equal(upgrade.status, 101);
  assert.equal(upgrade.headers["sec-websocket-protocol"], "pi-roam");
  assert.equal(await home.stop(), 0);
  assert.ok(tokens.every((token) => !home.output().includes(token)));
  await assert.rejects(fetch(`http://127.0.0.1:${home.roamPort}/`), (error) => error.cause?.code === "ECONNREFUSED");
});

test("offline proxy cannot issue sessions; shared transport strips private headers", async (t) => {
  const upstream = http.createServer((req, res) => res.end(JSON.stringify(req.headers)));
  const port = await bind(upstream);
  t.after(() => upstream.close());
  const proxy = await launch(t, "../ops/proxy.mjs", { ROAM_UPSTREAM: `http://${host}:${port}` });
  await proxy.ready();
  assert.equal((await proxy.request(session, admitted, "POST")).status, 403);
  const res = await proxy.request(owner, admitted, "POST");
  assert.equal(res.status, 200);
  const headers = JSON.parse(res.body);
  for (const name of ["cookie", "forwarded", "x-forwarded-proto", "x-manolo-key"]) assert.ok(!(name in headers));
  assert.equal(headers.origin, `http://${host}:${port}`);
});

test('native admin needs separate enrollment and live co-owner grant; never the machine owner', { timeout: 60000 }, async t => {
  const { AllPeople, BACKGROUND_CONTEXT, createHost, Me, webSocketLink, withAbortSignal } = await import('@earendil-works/pi-roam/v1');
  const binding = 'a'.repeat(64);
  const home = await launch(t, 'home.mjs', { MANOLO_HOME_KEY: key, MANOLO_ADMIN_BINDING: binding });
  await home.ready();
  const admin = (value = binding) => home.request('/__manolo/admin-session', { ...admitted, 'x-manolo-binding': value }, 'POST');
  assert.equal((await admin('b'.repeat(64))).status, 403);
  assert.equal((await admin()).status, 403);
  const ctx = withAbortSignal(AbortSignal.timeout(25000), BACKGROUND_CONTEXT);
  async function connect(response) {
    assert.equal(response.status, 200);
    const client = createHost({ onError: () => {} });
    const socket = new WebSocket(`ws://127.0.0.1:${home.roamPort}/chord`, ['pi-roam', `pi.token.${JSON.parse(response.body).token}`]);
    t.after(async () => { await client.close(BACKGROUND_CONTEXT).catch(() => {}); socket.close(); });
    client.connect(webSocketLink(socket), { principal: { kind: 'server' } }, ctx);
    await client.load([], ctx);
    return client;
  }
  const primary = await connect(await home.request(session, admitted, 'POST'));
  const people = await primary.get(AllPeople, {}, ctx);
  await people.list.watch(ctx);
  const other = people.list.value.rows.find(row => !row.machineOwner);
  assert.ok(other && !other.owner);
  await people.setOwner({ person: other.person, owner: true }, ctx);
  const second = await connect(await admin());
  const me = await second.get(Me, {}, ctx);
  assert.equal(me.me.value.person, other.person);
  assert.equal(me.me.value.owner, true);
  await people.setOwner({ person: other.person, owner: false }, ctx);
  assert.equal((await admin()).status, 403);
  assert.equal((await primary.get(Me, {}, ctx)).me.value.owner, true);
});

// Probe both actual plugin processes in a fresh Home. No prompts, grants or
// credentials in the observations, only the allowlist decisions.
test('Home forwards only the exact Auditor opt-in to Roam server and session worker', { timeout: 90000 }, async t => {
  const { BACKGROUND_CONTEXT, createHost, Workspace, webSocketLink, withAbortSignal } = await import('@earendil-works/pi-roam/v1');
  const { AgentConversation, ROOT_MAIN } = await import('@earendil-works/pi-roam/v1/sessions');
  for (const value of ['enabled', 'enabled ', undefined]) {
    let folder;
    const env = { MANOLO_HOME_KEY: key, MANOLO_AUDITOR_OTHER: 'sentinel' };
    if (value !== undefined) env.MANOLO_AUDITOR_V1 = value;
    const home = await launch(t, 'home.mjs', env, async root => {
      folder = root;
      const plugin = join(root, '.config/pi/server/default/plugins/test.audit');
      await mkdir(plugin, { recursive: true });
      await writeFile(join(plugin, 'plugin.json'), JSON.stringify({
        name: 'test.audit', version: '1.0.0', title: 'Environment probe', description: 'Disposable launcher check',
      }));
      for (const facet of ['server', 'worker']) {
        await writeFile(join(plugin, facet + '.ts'), `
          import { defineFacet } from '@earendil-works/pi-roam/v1';
          import { writeFileSync } from 'node:fs';
          export default defineFacet(() => {
            writeFileSync(${JSON.stringify(join(root, facet + '.json'))}, JSON.stringify({
              enabled: process.env.MANOLO_AUDITOR_V1 === 'enabled',
              present: 'MANOLO_AUDITOR_V1' in process.env,
              leaked: 'MANOLO_HOME_KEY' in process.env || 'MANOLO_AUDITOR_OTHER' in process.env,
            }));
          });
        `);
      }
    });
    await home.ready();
    const ctx = withAbortSignal(AbortSignal.timeout(20000), BACKGROUND_CONTEXT);
    const response = await home.request(session, admitted, 'POST');
    assert.equal(response.status, 200);
    const client = createHost({ onError: () => {} });
    const socket = new WebSocket(`ws://127.0.0.1:${home.roamPort}/chord`, ['pi-roam', `pi.token.${JSON.parse(response.body).token}`]);
    try {
      client.connect(webSocketLink(socket), { principal: { kind: 'server' } }, ctx);
      await client.load([], ctx);
      const pi = await client.get(Workspace, { workspace: '' }, ctx);
      const made = await pi.makeWorkspace({ kind: 'pi.sessions.session', name: 'Probe', input: { shared: false, location: null } }, ctx);
      await client.get(AgentConversation, { session: made.workspace, conversation: ROOT_MAIN }, ctx);
      for (const facet of ['server', 'worker']) {
        const observed = JSON.parse(await readFile(join(folder, facet + '.json'), 'utf8'));
        assert.deepEqual(observed, { enabled: value === 'enabled', present: value === 'enabled', leaked: false }, facet);
      }
    } finally {
      await client.close(BACKGROUND_CONTEXT).catch(() => {});
      socket.close();
      await home.stop();
    }
  }
});
