// Single writer per private HOME (the home controller). Keep staging outside
// both discovery roots; the stock server only sees complete directory trees.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const cli = resolve(import.meta.dirname, "../node_modules/@earendil-works/pi-roam/dist/pi-roam.js");
const roots = new Map([
  ["plugin", ".config/pi/server/default/plugins"],
  ["skill", ".config/pi/skills"],
]);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

async function info(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

// Check each ancestor before descending, including HOME itself. Never follow
// a link through an existing config, managed tree, receipt or scratch path.
async function directory(path) {
  if (path === "/") return;
  await directory(dirname(path));
  const entry = await info(path);
  if (!entry) await mkdir(path, { mode: 0o700 });
  else if (!entry.isDirectory()) throw Error(`unsafe directory: ${path}`);
}

async function tree(path, prefix = "", files = new Map()) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const name = prefix + entry.name;
    if (entry.isDirectory()) await tree(join(path, entry.name), `${name}/`, files);
    else if (entry.isFile()) files.set(name, hash(await readFile(join(path, entry.name))));
    else throw Error(`unsafe file: ${name}`);
  }
  return files;
}

function targets(home, artifacts) {
  const result = new Map();
  for (const item of artifacts) {
    const { name, kind } = item;
    if (!roots.has(kind) || typeof name !== "string" || !/^[a-z0-9][a-z0-9._-]*$/.test(name)) throw Error("unsafe capability");
    const path = join(home, roots.get(kind), name);
    if (result.has(path)) throw Error(`duplicate capability: ${name}`);
    result.set(path, item);
  }
  return result;
}

function validate(artifacts) {
  for (const { name, kind, version, files } of artifacts) {
    const seen = new Set();
    for (const { path, sha256, content } of files) {
      if (typeof path !== "string" || path.split("/").some(part => !part || part === "." || part === ".." || /[\\\0]/.test(part)) || seen.has(path)) throw Error("unsafe artifact path");
      seen.add(path);
      const bytes = Buffer.from(content, "base64");
      if (hash(bytes) !== sha256) throw Error(`invalid digest: ${path}`);
      if (kind === "plugin" && path === "plugin.json") {
        const manifest = JSON.parse(bytes);
        if (manifest.name !== name || manifest.version !== version) throw Error(`manifest mismatch: ${name}`);
      }
    }
    if (!seen.has(kind === "plugin" ? "plugin.json" : "SKILL.md")) throw Error(`missing entry: ${name}`);
  }
}

async function state(home) {
  if (!isAbsolute(home) || resolve(home) !== home.replace(/\/+$/, "") || home === "/") throw Error("private absolute HOME required");
  const dir = join(home, "manolo/install");
  await directory(dir);
  const path = join(dir, "state.json");
  const entry = await info(path);
  if (entry && !entry.isFile()) throw Error("unsafe install receipt");
  const { good, pending, receipt } = entry ? JSON.parse(await readFile(path, "utf8")) : { good: [] };
  const previous = targets(home, good);
  validate(good);
  const work = join(dir, "work");
  async function save(next) {
    const tmp = `${path}.new`;
    await rm(tmp, { force: true });
    await writeFile(tmp, JSON.stringify(next), { mode: 0o600, flag: "wx", flush: true });
    await rename(tmp, path);
  }
  return { home, good, previous, pending, receipt, work, save };
}

// Store release identity, channel watermarks and installed bytes in one rename.
// `good` is the active artifact cache, so the receipt need not duplicate it.
export async function readReceipt(home) {
  const { good, receipt } = await state(home);
  if (receipt?.active) receipt.active.artifacts = good;
  return receipt;
}

function metadata(receipt) {
  if (!receipt?.active) return receipt;
  const { artifacts, ...active } = receipt.active;
  return { ...receipt, active };
}

export async function saveReceipt(home, receipt) {
  const s = await state(home);
  if (s.pending) throw Error('recovery required');
  await s.save({ good: s.good, receipt: metadata(receipt) });
}

async function inspect(path) {
  await directory(dirname(path));
  const entry = await info(path);
  if (!entry) return;
  if (!entry.isDirectory()) throw Error(`unsafe destination: ${path}`);
  return tree(path);
}

async function stage({ work }, selected, owned) {
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { mode: 0o700 });
  for (const path of new Set([...owned.keys(), ...selected.keys()])) {
    if (owned.has(path)) await inspect(path);
    else {
      await directory(dirname(path));
      if (await info(path)) throw Error(`unmanaged destination: ${path}`);
    }
  }
  for (const { kind, name, files } of selected.values()) {
    for (const file of files) {
      const dest = join(work, kind, name, file.path);
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      await writeFile(dest, Buffer.from(file.content, "base64"), { flag: "wx", mode: 0o600 });
    }
  }
}

async function publish({ work }, selected, owned) {
  let index = 0;
  for (const path of new Set([...owned.keys(), ...selected.keys()])) {
    if (await info(path)) await rename(path, join(work, `old-${index++}`));
    const item = selected.get(path);
    if (item) await rename(join(work, item.kind, item.name), path);
  }
}

async function stock(home, ...args) {
  const { stdout } = await run(process.execPath, [cli, "--pi", "default", ...args], {
    cwd: home, env: { HOME: home, PATH: process.env.PATH, LANG: "C.UTF-8" }, timeout: 90000,
  });
  return stdout;
}

async function verifyFiles(selected, owned) {
  for (const [path, { name }] of new Map([...owned, ...selected])) {
    const expected = selected.get(path);
    const files = await inspect(path);
    const matches = expected
      ? files?.size === expected.files.length && expected.files.every(f => files.get(f.path) === f.sha256)
      : !files;
    if (!matches) throw Error(`file mismatch: ${name}`);
  }
}

async function verify(home, selected, owned) {
  await verifyFiles(selected, owned);
  // 1.12.0 only prints the version in the human table. For own plugins
  // the source column is blank; distinguish exact names, not prefixes.
  const { plugins } = JSON.parse(await stock(home, "plugin", "list", "--json"));
  const rows = (await stock(home, "plugin", "list")).trim().split("\n").map(line => line.trim().split(/\s+/));
  for (const [path, { name, kind }] of new Map([...owned, ...selected])) {
    if (kind !== "plugin") continue;
    const expected = selected.get(path);
    const matches = plugins.filter(p => p.name === name);
    const row = rows.find(([origin, plugin]) => origin === "yours" && plugin === name);
    const valid = expected
      ? matches.length === 1 && matches[0].origin === "yours" && matches[0].state === "loaded" && row?.[3] === expected.version
      : matches.length === 0;
    if (!valid) throw Error(`plugin state/version mismatch: ${name}`);
  }
}

async function apply(home, selected, owned) {
  const output = await stock(home, "apply");
  // Stock's control/answer.ts renders nonempty restartNeeded as `restart needed:`.
  if (/restart needed:|base not compared:|\b(failed|stopped)\b/i.test(output) || !/^applied$/m.test(output)) {
    throw Error("stock apply failed or restart needed");
  }
  await verify(home, selected, owned);
}

// A single atomic receipt contains the last accepted bytes and, while dirty,
// the extra destinations we can remove. Replaying a rollback is idempotent,
// even after a crash between renames or during rollback itself.
async function restore(s, pending, running) {
  const owned = new Map([...s.previous, ...targets(s.home, pending)]);
  await stage(s, s.previous, owned);
  await publish(s, s.previous, owned);
  if (running) await apply(s.home, s.previous, owned);
  else await verifyFiles(s.previous, owned);
  await s.save({ good: s.good, receipt: s.receipt });
}

function dropsUsage(good, next) {
  return good.some(item => item.name === 'manolo.usage') && !next.some(item => item.name === 'manolo.usage');
}

// A legacy hot removal may have swapped the files without committing. Never
// replay the old selection, even if a later policy now asks for Usage again.
function legacyRemoval(s) {
  if (!Array.isArray(s.pending) || !dropsUsage(s.good, s.pending)) return false;
  const subset = s.good.filter(item => item.name !== 'manolo.usage').map(({kind,name}) => ({kind,name}));
  if (JSON.stringify(s.pending) !== JSON.stringify(subset)) throw Error('Invalid legacy Usage removal');
  return true;
}

export async function recover(home) {
  const s = await state(home);
  if (legacyRemoval(s)) return {good:s.good, receipt:s.receipt, removingUsage:true};
  // A forward-only Usage removal must never replay the old plugin. Its
  // controller must revalidate the pin and signed bytes before resuming.
  if (s.pending && !Array.isArray(s.pending)) {
    if (!s.pending.removeUsage || s.pending.removeUsage !== s.receipt?.active?.digest || Object.keys(s.pending).length !== 1) {
      throw Error('Invalid Usage removal journal');
    }
    return { good:s.good, receipt:s.receipt, removingUsage:true };
  }
  if (s.pending) await restore(s, s.pending, false);
  else await verifyFiles(s.previous, s.previous);
  await rm(s.work, { recursive: true, force: true });
  return { good: s.good, receipt: s.receipt };
}

export async function verifyInstalled({ home, artifacts }) {
  const s = await state(home);
  const selected = targets(home, artifacts);
  validate(artifacts);
  if (s.pending || s.previous.size !== selected.size) return false;
  for (const [path, item] of selected) {
    const prior = s.previous.get(path);
    if (!prior || prior.version !== item.version) return false;
    const hashes = new Map(prior.files.map(f => [f.path, f.sha256]));
    if (hashes.size !== item.files.length || item.files.some(f => hashes.get(f.path) !== f.sha256)) return false;
  }
  await verify(home, selected, s.previous);
  return true;
}

export async function install({ home, artifacts, health, receipt }) {
  const s = await state(home);
  if (s.pending) throw Error("recover before starting Roam");
  if (dropsUsage(s.good, artifacts)) throw Error('Usage removal requires stopped home');
  const selected = targets(home, artifacts);
  validate(artifacts);
  const pending = artifacts.map(({ kind, name }) => ({ kind, name }));
  try {
    await stage(s, selected, s.previous);
    await s.save({ good: s.good, pending, receipt: s.receipt });
    try {
      await publish(s, selected, s.previous);
      await apply(home, selected, s.previous);
      await health();
      await s.save({ good: artifacts, receipt: metadata(receipt) });
    } catch (error) {
      try { await restore(s, pending, true); }
      catch (rollback) { throw new AggregateError([error, rollback], "install and rollback failed; recovery required"); }
      throw error;
    }
  } finally {
    // Cleanup is not a commit point. Recovery also clears abandoned staging.
    await rm(s.work, { recursive: true, force: true }).catch(() => {});
  }
}

// Before discovery, journal the previous selection exactly as for hot install.
// On failure leave the journal for recovery after the stock process has exited.
export async function stageStartup(home, artifacts) {
  const s = await state(home);
  if (s.pending) throw Error('recovery required');
  validate(artifacts);
  const selected = targets(home, artifacts);
  if (selected.size !== s.previous.size || [...selected.keys()].some(path => !s.previous.has(path))) {
    throw Error('Startup selection changed');
  }
  await stage(s, selected, s.previous);
  const pending = artifacts.map(({ kind, name }) => ({ kind, name }));
  await s.save({ good: s.good, pending, receipt: s.receipt });
  await publish(s, selected, s.previous);
  await verifyFiles(selected, s.previous);
  return async (health, receipt) => {
    await verify(home, selected, s.previous);
    await health();
    await s.save({ good: artifacts, receipt: metadata(receipt) });
    await rm(s.work, { recursive: true, force: true }).catch(() => {});
  };
}

// Only a previously verified selection minus manolo.usage. Unlike a host
// migration, leave every retained directory in place. The pending object
// is not a hot-install array: recovery must resume, never undo, this removal.
export async function stageUsageSubset(home, good, receipt, removing) {
  const s = await state(home);
  const digest = receipt.active.digest;
  const name = 'manolo.usage';
  const path = join(home, roots.get('plugin'), name);
  const usage = s.previous.get(path);
  const legacy = legacyRemoval(s);
  if (JSON.stringify([s.good,s.receipt]) !== JSON.stringify([good,receipt]) ||
      Boolean(usage) !== removing || (s.pending && (!removing || (!legacy && s.pending.removeUsage !== digest)))) {
    throw Error('Usage startup state changed');
  }
  const subset = good.filter(item => item.name !== name);
  const selected = targets(home, subset);
  const absent = new Map([...selected, [path, { name, kind:'plugin' }]]);
  if (removing) {
    // On replay we may be on either side of the single rename. Refuse
    // drift in retained files or in a still-present Usage directory.
    if (!s.pending || await info(path)) await verifyFiles(s.previous, s.previous);
    else await verifyFiles(selected, absent);
    if (!s.pending || legacy) await s.save({good, receipt, pending:{removeUsage:digest}});
    if (await info(path)) {
      await directory(s.work);
      await rename(path, join(s.work, 'removed-usage'));
    }
  }
  await verifyFiles(selected, absent);
  return async (health, checkConfig) => {
    await verify(home, selected, absent);
    await health(subset);
    await verifyFiles(selected, absent);
    const latest = await state(home);
    if (JSON.stringify([latest.good,latest.receipt]) !== JSON.stringify([good,receipt]) ||
        (removing ? latest.pending?.removeUsage !== digest : latest.pending !== undefined)) {
      throw Error('Usage startup state changed');
    }
    await checkConfig();
    if (!removing) return;
    // Consume only an exact legacy rejection of this removal. Do not clear
    // quarantine records for a different selection or release.
    const committed = { ...receipt };
    if (committed.rejected === JSON.stringify([digest,subset.map(item => item.name)])) delete committed.rejected;
    await s.save({ good:subset, receipt:{ ...committed,
      last:{command:'apply',digest,ok:true,at:new Date().toISOString()} } });
    await rm(s.work, {recursive:true,force:true}).catch(() => {});
  };
}
