import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { install, recover, verifyInstalled } from "./install.mjs";

const root = resolve(import.meta.dirname, "..");
const cli = join(root, "node_modules/@earendil-works/pi-roam/dist/pi-roam.js");
const env = home => ({ HOME: home, PATH: process.env.PATH, LANG: "C.UTF-8" });
const file = (path, text) => ({ path, sha256: createHash("sha256").update(text).digest("hex"), content: Buffer.from(text).toString("base64") });
const skill = version => ({ name: "manolo-updates", kind: "skill", version, files: [file("SKILL.md", `---\nname: manolo-updates\ndescription: trial\n---\n${version}\n`)] });
async function plugin(version, broken = false) {
  const dir = join(root, "home/plugin");
  const files = [];
  for (const path of await readdir(dir)) {
    let source = await readFile(join(dir, path), "utf8");
    if (path === "plugin.json") source = JSON.stringify({ ...JSON.parse(source), version });
    if (broken && path === "server.ts") source = "export default !!!";
    files.push(file(path, source));
  }
  return { name: "manolo.home", kind: "plugin", version, files };
}

async function temporary(t) {
  const home = await mkdtemp(join(tmpdir(), "manolo-install-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

async function server(home) {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  socket.close();
  await once(socket, "close");
  const child = spawn(process.execPath, [cli, "server", "--pi", "default", "--port", String(port)], {
    cwd: home, env: env(home), stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const closed = once(child, "close");
  const stop = async () => { child.kill(); await closed; };
  try {
    const [msg] = await Promise.race([once(child, "message", { signal: AbortSignal.timeout(30000) }), closed]);
    assert.deepEqual(msg, { kind: "listening", port });
  } catch (error) { await stop(); throw error; }
  const origin = `http://127.0.0.1:${port}`;
  const health = async () => {
    const res = await fetch(`${origin}/__manolo/health/manolo.home`, { signal: AbortSignal.timeout(5000) });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
  };
  return { origin, health, stop };
}

test("refuses traversal, symlinks, digest changes and unmanaged collisions before apply", async t => {
  const home = await temporary(t);
  const item = skill("1.0.0");
  const tryInstall = artifact => install({ home, artifacts: [artifact], health: assert.fail });
  for (const path of ["../escape", "/etc/file", "a/../b", "a\\b"]) {
    await assert.rejects(tryInstall({ ...item, files: [...item.files, file(path, "")] }), /unsafe artifact/);
  }
  await assert.rejects(tryInstall({ ...item, name: "../outside" }), /unsafe capability/);
  await assert.rejects(tryInstall({ ...item, files: [{ ...item.files[0], content: "" }] }), /digest/);
  const config = join(home, ".config");
  await symlink(home, config);
  await assert.rejects(tryInstall(item), /unsafe directory/);
  await rm(config);
  const dest = join(config, "pi/skills", item.name);
  await mkdir(dest, { recursive: true });
  await writeFile(join(dest, "mine"), "keep");
  await assert.rejects(tryInstall(item), /unmanaged/);
  assert.equal(await readFile(join(dest, "mine"), "utf8"), "keep");
});

test("default stock Roam applies, rolls back, recovers before boot and removes only managed capabilities", async t => {
  const home = await temporary(t);
  await recover(home);
  const first = [await plugin("1.0.0"), skill("1.0.0")];
  const next = [await plugin("1.1.0"), skill("1.1.0")];
  const skills = join(home, ".config/pi/skills");
  const entry = join(skills, "manolo-updates/SKILL.md");
  await mkdir(join(skills, "unmanaged"), { recursive: true });
  await writeFile(join(skills, "unmanaged/note"), "keep");
  let roam = await server(home);
  try {
    const update = (artifacts, health = roam.health) => install({ home, artifacts, origin: roam.origin, health });
    const verify = artifacts => verifyInstalled({ home, artifacts });
    const regression = async () => { await roam.health(); throw Error("health regression"); };
    await assert.rejects(update(first, regression), /health regression/);
    assert(await verify([]));
    await assert.rejects(readFile(entry), { code: "ENOENT" });
    await update(first);
    assert(await verify(first));
    await assert.rejects(update([await plugin("1.1.0", true)]), /apply|plugin state/);
    await roam.health();
    assert(await verify(first));
    await assert.rejects(update(next, regression), /health regression/);
    assert(await verify(first));
    await update(next);
    assert.match(await readFile(entry, "utf8"), /1\.1\.0/);
    assert(await verify(next));
    await writeFile(entry, "changed");
    await assert.rejects(verify(next), /file mismatch/);
    await update(next);

    // Exit after the actual apply but before commit, leaving the real journal.
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { install } from ${JSON.stringify(new URL("./install.mjs", import.meta.url).href)};
      await install({ home: process.env.HOME, artifacts: [], health: () => process.exit(73) });
    `], { cwd: home, env: env(home), stdio: "ignore" });
    assert.equal((await once(child, "close"))[0], 73);
    assert.equal(await verify(next), false);
    await roam.stop();
    await recover(home);
    await recover(home);
    roam = await server(home);
    assert(await verify(next));
    await roam.health();

    // Start stock on another version, then put the expected bytes back
    // without applying. Hashes alone must not pass the restart check.
    await roam.stop();
    const manifest = join(home, ".config/pi/server/default/plugins/manolo.home/plugin.json");
    const accepted = await readFile(manifest);
    await writeFile(manifest, JSON.stringify({ ...JSON.parse(accepted), version: "1.2.0" }));
    roam = await server(home);
    await writeFile(manifest, accepted);
    await assert.rejects(verify(next), /plugin state\/version mismatch/);
    await update([], async () => {});
    assert(await verify([]));
    await assert.rejects(readFile(entry), { code: "ENOENT" });
    assert.equal(await readFile(join(skills, "unmanaged/note"), "utf8"), "keep");
  } finally { await roam.stop(); }
});
