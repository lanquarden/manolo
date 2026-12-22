import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { materializeReleases } from "../scripts/build-releases.mjs";
import { HomeControl } from "../updater/homes.mjs";
import { startUpdater } from "../updater/service.mjs";

async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "u1-"));
	const state = join(root, "state.json");
	const home = (role) => ({ role, token: role, piDir: root, activeSourceDir: join(root, role) });
	const config = { ...materializeReleases(root), stateDir: root, roam: { node: process.execPath, cli: "unused" },
		homes: { canary: home("canary"), validation: home("validation") } };
	const calls = [];
	t.mock.method(HomeControl.prototype, "observe", async () => ({ state: "loaded", version: "1.0.0" }));
	t.mock.method(HomeControl.prototype, "applyAndVerify", async function (version) {
		if (this.id === "canary") calls.push(JSON.parse(await readFile(state, "utf8")).homes.canary.approvals);
		return { ok: true, observed: { state: "loaded", version } };
	});
	const updater = await startUpdater(config);
	t.after(async () => { await updater.close(); await rm(root, { recursive: true, force: true }); });
	const releaseId = "2.0.0";
	const { artifactDigest } = config.registry.releases.find((r) => r.id === releaseId);
	assert.equal((await updater.validate("canary", releaseId)).kind, "ok");
	const approve = () => updater.approve("canary", { releaseId, artifactDigest, targetHome: "canary" });
	const approval = (await approve()).snapshot.pendingApproval;
	return { config, calls, state, approve, approval, apply: () => updater.apply("canary", approval) };
}

test("concurrent deliveries consume one approval on disk before activation", async (t) => {
	const { apply, calls, approval } = await fixture(t);
	const results = await Promise.all([apply(), apply()]);
	assert.deepEqual(results.map((r) => r.kind).sort(), ["ok", "refused"]);
	assert.equal(calls.length, 1);
	assert.equal(calls[0][approval.approvalId].state, "applying");
});

test("unpersistable consumption blocks activation, further approvals and unreadable restart", async (t) => {
	const { config, state, apply, approve, calls } = await fixture(t);
	await rm(state);
	await mkdir(state);
	await assert.rejects(apply(), { code: "EISDIR" });
	assert.equal(calls.length, 0);
	await assert.rejects(approve(), { code: "EISDIR" });
	await assert.rejects(startUpdater(config), { code: "EISDIR" });
});
