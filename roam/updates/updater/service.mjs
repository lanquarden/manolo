// Restricted, owner-bound updater: accepts only registered releases, exact artifact digests,
// one bound target home and stock Roam plugin controls. No shell, arbitrary sources or path input.
import { randomUUID } from "node:crypto";
import http from "node:http";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { HomeControl } from "./homes.mjs";
import { compatibilityIssue, loadRegistry, verifyReleaseArtifact } from "./registry.mjs";

function nowIso() {
	return new Date().toISOString();
}

function newReceipt({ action, releaseId = null, requestedVersion = "", runningVersion = null, targetHome, ok, message }) {
	return {
		id: `rcpt-${randomUUID()}`,
		action,
		releaseId,
		requestedVersion,
		runningVersion,
		targetHome,
		ok,
		message,
		at: nowIso(),
	};
}

function validateConfig(config) {
	if (!config || typeof config !== "object") throw new Error("updater: config is required");
	for (const key of ["releasesDir", "registryPath", "stateDir", "roam", "homes"]) {
		if (!config[key]) throw new Error(`updater: config.${key} is required`);
	}
	if (!config.roam.node || !config.roam.cli) throw new Error("updater: config.roam.node and cli are required");
	if (!config.homes || typeof config.homes !== "object") throw new Error("updater: config.homes is required");
	const seenTokens = new Set();
	let validationHomes = 0;
	for (const [id, home] of Object.entries(config.homes)) {
		if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error(`updater: invalid home id ${id}`);
		if (!home.piDir || !home.activeSourceDir || !home.token) throw new Error(`updater: home ${id} needs piDir, activeSourceDir and token`);
		if (seenTokens.has(home.token)) throw new Error(`updater: duplicate token for home ${id}`);
		seenTokens.add(home.token);
		if (!["canary", "validation", "pinned"].includes(home.role)) throw new Error(`updater: invalid role for home ${id}`);
		if (home.role === "validation") validationHomes += 1;
	}
	if (validationHomes !== 1) throw new Error("updater: exactly one validation home is required");
}

export async function startUpdater(config, { port = 0, host = "127.0.0.1" } = {}) {
	validateConfig(config);
	const { registry, byId } = loadRegistry({
		registryPath: config.registryPath,
		releasesDir: config.releasesDir,
	});
	const supported = config.supported ?? registry.supported;
	const roamVersion = config.roam.version ?? registry.roamVersion;
	const pluginName = config.pluginName ?? registry.pluginName;
	await mkdir(config.stateDir, { recursive: true });
	const statePath = join(config.stateDir, "state.json");
	let state;
	try {
		state = JSON.parse(await readFile(statePath, "utf8"));
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		state = { validations: {}, homes: {} };
	}
	state.validations ??= {};
	state.homes ??= {};
	for (const id of Object.keys(config.homes)) {
		state.homes[id] ??= { running: null, lastGood: null, rollback: null, approvals: {}, history: [], observed: null };
		state.homes[id].approvals ??= {};
		state.homes[id].history ??= [];
	}
	for (const [id, home] of Object.entries(config.homes)) {
		state.homes[id].approvals = state.homes[id].approvals ?? {};
	}
	const controls = new Map();
	const tokens = new Map();
	for (const [id, home] of Object.entries(config.homes)) {
		controls.set(
			id,
			new HomeControl({ id, config: home, roam: config.roam, pluginName }),
		);
		tokens.set(home.token, id);
	}
	const validationHomeId = Object.entries(config.homes).find(([, home]) => home.role === "validation")[0];
	const locks = new Map();
	function withLock(name, fn) {
		const previous = locks.get(name) ?? Promise.resolve();
		const next = previous.then(async () => {
			// A failed write leaves memory ahead of disk. Stop until a clean restart.
			await saving;
			return fn();
		});
		locks.set(name, next.catch(() => {}));
		return next;
	}
	let saving = Promise.resolve();
	function saveState() {
		const body = `${JSON.stringify(state, null, 2)}\n`;
		const tmp = `${statePath}.${process.pid}.${randomUUID()}.tmp`;
		saving = saving.then(async () => {
			await writeFile(tmp, body, { mode: 0o600 });
			await rename(tmp, statePath);
		});
		return saving;
	}

	function releaseByVersion(version) {
		return registry.releases.find((release) => release.version === version) ?? null;
	}

	async function syncObserved(homeId) {
		const control = controls.get(homeId);
		const homeState = state.homes[homeId];
		const observed = await control.observe();
		const before = JSON.stringify({
			running: homeState.running,
			lastGood: homeState.lastGood,
			observed: homeState.observed,
		});
		homeState.observed = {
			state: observed.state,
			version: observed.version,
			sourceKey: observed.sourceKey,
			sourceState: observed.sourceState,
			checkedAt: nowIso(),
		};
		if (observed.state === "loaded" && observed.version) {
			const release = releaseByVersion(observed.version);
			const running = {
				releaseId: release?.id ?? null,
				version: observed.version,
				artifactDigest: release?.artifactDigest ?? null,
				sourceKey: observed.sourceKey,
				observedAt: nowIso(),
			};
			homeState.running = running;
			if (!homeState.lastGood) homeState.lastGood = running;
		}
		const after = JSON.stringify({
			running: homeState.running,
			lastGood: homeState.lastGood,
			observed: homeState.observed,
		});
		return { observed, changed: before !== after };
	}

	async function refreshHome(homeId) {
		return await withLock(homeId, async () => {
			const synced = await syncObserved(homeId);
			if (synced.changed) await saveState();
			return synced.observed;
		});
	}

	function cardOf(release) {
		const compatibility = compatibilityIssue(release, supported, roamVersion);
		const validation = state.validations[`${release.id}@${release.artifactDigest}`] ?? null;
		return {
			id: release.id,
			version: release.version,
			title: release.title,
			summary: release.summary,
			artifactDigest: release.artifactDigest,
			apiVersion: release.apiVersion,
			storageVersion: release.storageVersion,
			requiresRoam: release.requiresRoam,
			capabilities: [...release.capabilities],
			diff: release.diff,
			tests: [...release.tests],
			requiredRestart: release.requiredRestart,
			compatible: compatibility === null,
			compatibility: compatibility ?? `Compatible with Roam ${roamVersion}, API v${release.apiVersion}, storage schema v${release.storageVersion}`,
			validationKind: validation === null ? "unvalidated" : validation.passed ? "passed" : "failed",
			validationLines: validation ? [...validation.checks] : [],
			rollbackVersion: release.rollback,
		};
	}

	function snapshotFor(homeId) {
		const homeState = state.homes[homeId];
		const pending = Object.values(homeState.approvals)
			.filter((approval) => approval.targetHome === homeId && approval.state === "approved")
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
			.at(-1) ?? null;
		return {
			home: homeId,
			role: config.homes[homeId].role,
			runningVersion: homeState.running?.version ?? null,
			runningReleaseId: homeState.running?.releaseId ?? null,
			lastGoodVersion: homeState.lastGood?.version ?? null,
			rollback: homeState.rollback ?? null,
			rollbackVersion: homeState.rollback?.version ?? null,
			releases: registry.releases.map(cardOf),
			pendingApproval: pending
				? {
						approvalId: pending.approvalId,
						releaseId: pending.releaseId,
						artifactDigest: pending.artifactDigest,
						targetHome: pending.targetHome,
					}
				: null,
			receipts: [...homeState.history].slice(-12).reverse(),
		};
	}

	function actionResult(kind, message, homeId) {
		return { kind, message, snapshot: snapshotFor(homeId) };
	}

	function recordValidation(release, passed, checks) {
		const key = `${release.id}@${release.artifactDigest}`;
		state.validations[key] = {
			releaseId: release.id,
			artifactDigest: release.artifactDigest,
			passed,
			checks,
			at: nowIso(),
		};
	}

	async function validateRelease(callerHomeId, releaseId) {
		const release = byId.get(releaseId);
		if (!release) return actionResult("refused", `Unknown release ${releaseId}.`, callerHomeId);
		const checks = [];
		const verify = verifyReleaseArtifact(release, config.releasesDir);
		if (!verify.ok) {
			checks.push(verify.reason);
			recordValidation(release, false, checks);
			await saveState();
			return actionResult("refused", `Release ${release.version} refused: ${verify.reason}`, callerHomeId);
		}
		checks.push(`artifact ${release.artifactDigest} and ${release.files.length} pinned files verified`);
		const issue = compatibilityIssue(release, supported, roamVersion);
		if (issue !== null) {
			checks.push(`compatibility refused: ${issue}`);
			recordValidation(release, false, checks);
			await saveState();
			return actionResult("refused", `Release ${release.version} is incompatible: ${issue}`, callerHomeId);
		}
		checks.push(`compatible with Roam ${roamVersion}, API v${release.apiVersion}, storage schema v${release.storageVersion}`);
		const control = controls.get(validationHomeId);
		let passed = false;
		await withLock(validationHomeId, async () => {
			let staged;
			try {
				staged = await control.stageRelease(release, config.releasesDir);
				const applied = await control.applyAndVerify(release.version);
				if (applied.ok) {
					passed = true;
					checks.push(`stock apply on disposable home ${validationHomeId}: loaded ${release.version}`);
				} else {
					const lines = applied.output
						.split("\n")
						.map((line) => line.trim())
						.filter(Boolean)
						.slice(0, 6);
					checks.push(`stock apply on disposable home ${validationHomeId}: failed (state=${applied.observed.state}, version=${applied.observed.version ?? "none"})`);
					checks.push(...lines);
				}
				await staged.commit();
			} catch (error) {
				if (staged) await staged.commit().catch(() => {});
				checks.push(`validation error: ${error.message}`);
			}
		});
		recordValidation(release, passed, checks);
		await saveState();
		if (passed) {
			return actionResult("ok", `Validated release ${release.version} on disposable home ${validationHomeId}.`, callerHomeId);
		}
		return actionResult("refused", `Release ${release.version} failed disposable-home validation.`, callerHomeId);
	}

	function approveRelease(homeId, body) {
		return withLock(homeId, () => approveReleaseLocked(homeId, body));
	}

	async function approveReleaseLocked(homeId, body) {
		if (body.targetHome !== homeId) return { status: 403, body: { error: "target home does not match this owner binding" } };
		if (config.homes[homeId].role !== "canary") {
			return { status: 200, body: actionResult("refused", `Home ${homeId} is ${config.homes[homeId].role}; approvals target only the canary home.`, homeId) };
		}
		const release = byId.get(body.releaseId);
		if (!release) return { status: 200, body: actionResult("refused", `Unknown release ${body.releaseId}.`, homeId) };
		if (body.artifactDigest !== release.artifactDigest) {
			return { status: 200, body: actionResult("refused", `Approval digest does not match the registered artifact for ${release.version}.`, homeId) };
		}
		const verify = verifyReleaseArtifact(release, config.releasesDir);
		if (!verify.ok) {
			return { status: 200, body: actionResult("refused", `Artifact refused before approval: ${verify.reason}`, homeId) };
		}
		const issue = compatibilityIssue(release, supported, roamVersion);
		if (issue !== null) {
			return { status: 200, body: actionResult("refused", `Release ${release.version} is incompatible: ${issue}`, homeId) };
		}
		const validation = state.validations[`${release.id}@${release.artifactDigest}`];
		if (!validation?.passed) {
			return { status: 200, body: actionResult("refused", `Release ${release.version} has not passed disposable-home validation.`, homeId) };
		}
		await syncObserved(homeId);
		const homeState = state.homes[homeId];
		for (const approval of Object.values(homeState.approvals)) {
			if (approval.targetHome === homeId && approval.state === "approved") approval.state = "superseded";
		}
		const approvalId = `apr-${randomUUID()}`;
		homeState.approvals[approvalId] = {
			approvalId,
			releaseId: release.id,
			artifactDigest: release.artifactDigest,
			targetHome: homeId,
			state: "approved",
			createdAt: nowIso(),
		};
		await saveState();
		return {
			status: 200,
			body: actionResult(
				"ok",
				`Approved release ${release.version} (${release.artifactDigest}) for ${homeId}.`,
				homeId,
			),
		};
	}

	function applyApproval(homeId, body) {
		return withLock(homeId, () => applyApprovalLocked(homeId, body));
	}

	async function applyApprovalLocked(homeId, body) {
		const homeCfg = config.homes[homeId];
		if (homeCfg.role !== "canary") {
			return { status: 200, body: actionResult("refused", `Home ${homeId} is ${homeCfg.role}; updates apply only to the canary home.`, homeId) };
		}
		const homeState = state.homes[homeId];
		const approval = homeState.approvals[body.approvalId];
		if (!approval || approval.approvalId !== body.approvalId || approval.targetHome !== homeId || approval.state !== "approved") {
			return { status: 200, body: actionResult("refused", "Approval is missing, already used, or bound to another target.", homeId) };
		}
		const release = byId.get(approval.releaseId);
		if (!release) return { status: 200, body: actionResult("refused", `Unknown release ${approval.releaseId}.`, homeId) };
		const verify = verifyReleaseArtifact(release, config.releasesDir);
		if (!verify.ok || approval.artifactDigest !== release.artifactDigest) {
			approval.state = "refused";
			approval.refusedAt = nowIso();
			const message = `Artifact changed after approval; activation refused: ${verify.ok ? "approval digest drifted" : verify.reason}`;
			homeState.history.push(
				newReceipt({
					action: "apply",
					releaseId: release.id,
					requestedVersion: release.version,
					runningVersion: homeState.running?.version ?? null,
					targetHome: homeId,
					ok: false,
					message,
				}),
			);
			await saveState();
			return { status: 200, body: actionResult("refused", message, homeId) };
		}
		const issue = compatibilityIssue(release, supported, roamVersion);
		if (issue !== null) {
			approval.state = "refused";
			await saveState();
			return { status: 200, body: actionResult("refused", `Release ${release.version} is incompatible: ${issue}`, homeId) };
		}
		const validation = state.validations[`${release.id}@${release.artifactDigest}`];
		if (!validation?.passed) {
			return { status: 200, body: actionResult("refused", `Release ${release.version} has not passed disposable-home validation.`, homeId) };
		}
		const control = controls.get(homeId);
		approval.state = "applying";
		await saveState();
		const result = await activate();
		await saveState();
		return { status: 200, body: result };

		async function activate() {
			await syncObserved(homeId);
			const previous = homeState.running ? { ...homeState.running } : null;
			let staged;
			let applied;
			try {
				staged = await control.stageRelease(release, config.releasesDir);
				applied = await control.applyAndVerify(release.version);
			} catch (error) {
				if (staged) await staged.restore().catch(() => {});
				const message = `Activation failed before apply: ${error.message}`;
				homeState.history.push(
					newReceipt({
						action: "apply",
						releaseId: release.id,
						requestedVersion: release.version,
						runningVersion: previous?.version ?? null,
						targetHome: homeId,
						ok: false,
						message,
					}),
				);
				approval.state = "failed";
				return actionResult("refused", message, homeId);
			}
			if (applied.ok) {
				const running = {
					releaseId: release.id,
					version: applied.observed.version,
					artifactDigest: release.artifactDigest,
					sourceKey: applied.observed.sourceKey,
					observedAt: nowIso(),
				};
				homeState.running = running;
				homeState.lastGood = running;
				if (previous?.releaseId && previous.releaseId !== release.id) {
					const previousRelease = byId.get(previous.releaseId);
					homeState.rollback = {
						releaseId: previous.releaseId,
						version: previous.version,
						artifactDigest: previousRelease?.artifactDigest ?? previous.artifactDigest,
					};
				}
				homeState.observed = {
					state: applied.observed.state,
					version: applied.observed.version,
					sourceKey: applied.observed.sourceKey,
					sourceState: applied.observed.sourceState,
					checkedAt: nowIso(),
				};
				approval.state = "used";
				approval.usedAt = nowIso();
				const message = `Applied ${release.version}; running ${applied.observed.version} on ${homeId}.`;
				homeState.history.push(
					newReceipt({
						action: "apply",
						releaseId: release.id,
						requestedVersion: release.version,
						runningVersion: applied.observed.version,
						targetHome: homeId,
						ok: true,
						message,
					}),
				);
				await staged.commit();
				return actionResult("ok", message, homeId);
			}
			await staged.restore().catch(() => {});
			let restored = null;
			if (previous?.version) {
				try {
					restored = await control.applyAndVerify(previous.version);
				} catch {
					restored = null;
				}
			}
			const failureLines = applied.output
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean)
				.slice(0, 4)
				.join(" | ");
			const message = `Apply failed on ${homeId} (state=${applied.observed.state}, version=${applied.observed.version ?? "none"}); last-good code retained${restored?.ok ? ` (${previous.version} reloaded)` : ""}: ${failureLines}`;
			homeState.history.push(
				newReceipt({
					action: "apply",
					releaseId: release.id,
					requestedVersion: release.version,
					runningVersion: restored?.observed?.version ?? previous?.version ?? null,
					targetHome: homeId,
					ok: false,
					message,
				}),
			);
			approval.state = "failed";
			approval.failedAt = nowIso();
			return actionResult("refused", message, homeId);
		}
	}

	function rollbackHome(homeId, body) {
		return withLock(homeId, () => rollbackHomeLocked(homeId, body));
	}

	async function rollbackHomeLocked(homeId, body) {
		if (body.targetHome !== homeId) return { status: 403, body: { error: "target home does not match this owner binding" } };
		const homeCfg = config.homes[homeId];
		if (homeCfg.role !== "canary") {
			return { status: 200, body: actionResult("refused", `Home ${homeId} is ${homeCfg.role}; rollback applies only to the canary home.`, homeId) };
		}
		const homeState = state.homes[homeId];
		const release = byId.get(body.releaseId);
		const target = homeState.rollback;
		if (!release || !target || target.releaseId !== release.id || target.artifactDigest !== release.artifactDigest) {
			return { status: 200, body: actionResult("refused", "That release is not the recorded rollback target for this home.", homeId) };
		}
		if (body.artifactDigest !== release.artifactDigest) {
			return { status: 200, body: actionResult("refused", "Rollback digest does not match the recorded rollback artifact.", homeId) };
		}
		const verify = verifyReleaseArtifact(release, config.releasesDir);
		if (!verify.ok) {
			const message = `Rollback artifact changed; activation refused: ${verify.reason}`;
			homeState.history.push(
				newReceipt({
					action: "rollback",
					releaseId: release.id,
					requestedVersion: release.version,
					runningVersion: homeState.running?.version ?? null,
					targetHome: homeId,
					ok: false,
					message,
				}),
			);
			await saveState();
			return { status: 200, body: actionResult("refused", message, homeId) };
		}
		const issue = compatibilityIssue(release, supported, roamVersion);
		if (issue !== null) {
			return { status: 200, body: actionResult("refused", `Rollback release ${release.version} is incompatible: ${issue}`, homeId) };
		}
		const control = controls.get(homeId);
		await saveState();
		const result = await activate();
		await saveState();
		return { status: 200, body: result };

		async function activate() {
			await syncObserved(homeId);
			const previous = homeState.running ? { ...homeState.running } : null;
			let staged;
			let applied;
			try {
				staged = await control.stageRelease(release, config.releasesDir);
				applied = await control.applyAndVerify(release.version);
			} catch (error) {
				if (staged) await staged.restore().catch(() => {});
				const message = `Rollback failed before apply: ${error.message}`;
				homeState.history.push(
					newReceipt({
						action: "rollback",
						releaseId: release.id,
						requestedVersion: release.version,
						runningVersion: previous?.version ?? null,
						targetHome: homeId,
						ok: false,
						message,
					}),
				);
				return actionResult("refused", message, homeId);
			}
			if (applied.ok) {
				const running = {
					releaseId: release.id,
					version: applied.observed.version,
					artifactDigest: release.artifactDigest,
					sourceKey: applied.observed.sourceKey,
					observedAt: nowIso(),
				};
				homeState.running = running;
				homeState.lastGood = running;
				homeState.rollback = null;
				homeState.observed = {
					state: applied.observed.state,
					version: applied.observed.version,
					sourceKey: applied.observed.sourceKey,
					sourceState: applied.observed.sourceState,
					checkedAt: nowIso(),
				};
				const message = `Rolled back to ${release.version}; running ${applied.observed.version} on ${homeId}.`;
				homeState.history.push(
					newReceipt({
						action: "rollback",
						releaseId: release.id,
						requestedVersion: release.version,
						runningVersion: applied.observed.version,
						targetHome: homeId,
						ok: true,
						message,
					}),
				);
				await staged.commit();
				return actionResult("ok", message, homeId);
			}
			await staged.restore().catch(() => {});
			if (previous?.version) await control.applyAndVerify(previous.version).catch(() => {});
			const message = `Rollback failed on ${homeId}: state=${applied.observed.state}, version=${applied.observed.version ?? "none"}`;
			homeState.history.push(
				newReceipt({
					action: "rollback",
					releaseId: release.id,
					requestedVersion: release.version,
					runningVersion: previous?.version ?? null,
					targetHome: homeId,
					ok: false,
					message,
				}),
			);
			return actionResult("refused", message, homeId);
		}
	}

	async function readBody(req) {
		const chunks = [];
		let size = 0;
		for await (const chunk of req) {
			size += chunk.length;
			if (size > 64 * 1024) throw Object.assign(new Error("body too large"), { status: 413 });
			chunks.push(chunk);
		}
		if (size === 0) return {};
		try {
			const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
			return parsed;
		} catch {
			throw Object.assign(new Error("invalid JSON body"), { status: 400 });
		}
	}

	function sendJson(res, status, body) {
		const data = Buffer.from(JSON.stringify(body));
		res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": data.length, "cache-control": "no-store" });
		res.end(data);
	}

	const server = http.createServer(async (req, res) => {
		try {
			const auth = req.headers.authorization ?? "";
			const match = /^Bearer ([^\s]+)$/i.exec(auth);
			const homeId = match ? tokens.get(match[1]) : undefined;
			if (!homeId) return sendJson(res, 401, { error: "unauthorized" });
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			if (req.method === "GET" && url.pathname === "/status") {
				const observed = await refreshHome(homeId);
				return sendJson(res, 200, snapshotFor(homeId));
			}
			if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
			const body = await readBody(req);
			if (url.pathname === "/status") {
				await refreshHome(homeId);
				return sendJson(res, 200, snapshotFor(homeId));
			}
			if (url.pathname === "/validate") {
				if (typeof body.releaseId !== "string") return sendJson(res, 400, { error: "releaseId is required" });
				const result = await validateRelease(homeId, body.releaseId);
				return sendJson(res, 200, result);
			}
			if (url.pathname === "/approve") {
				if (typeof body.releaseId !== "string" || typeof body.artifactDigest !== "string" || typeof body.targetHome !== "string") {
					return sendJson(res, 400, { error: "releaseId, artifactDigest and targetHome are required" });
				}
				const answer = await approveRelease(homeId, body);
				return sendJson(res, answer.status, answer.body);
			}
			if (url.pathname === "/apply") {
				if (typeof body.approvalId !== "string") return sendJson(res, 400, { error: "approvalId is required" });
				const answer = await applyApproval(homeId, body);
				return sendJson(res, answer.status, answer.body);
			}
			if (url.pathname === "/rollback") {
				if (typeof body.releaseId !== "string" || typeof body.artifactDigest !== "string" || typeof body.targetHome !== "string") {
					return sendJson(res, 400, { error: "releaseId, artifactDigest and targetHome are required" });
				}
				const answer = await rollbackHome(homeId, body);
				return sendJson(res, answer.status, answer.body);
			}
			return sendJson(res, 404, { error: "not found" });
		} catch (error) {
			const status = error?.status ?? 500;
			return sendJson(res, status, { error: status === 500 ? "internal error" : error.message });
		}
	});

	await new Promise((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(port, host, resolveListen);
	});
	const address = server.address();
	const url = `http://${host}:${address.port}`;

	async function close() {
		await new Promise((resolveClose) => {
			server.close(() => resolveClose());
			server.closeAllConnections?.();
		});
		await saving.catch(() => {});
	}

	return {
		url,
		port: address.port,
		close,
		status: async (homeId) => {
			await refreshHome(homeId);
			return snapshotFor(homeId);
		},
		validate: async (homeId, releaseId) => await validateRelease(homeId, releaseId),
		approve: async (homeId, body) => (await approveRelease(homeId, body)).body,
		apply: async (homeId, body) => (await applyApproval(homeId, body)).body,
		rollback: async (homeId, body) => (await rollbackHome(homeId, body)).body,
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const configIndex = process.argv.indexOf("--config");
	if (configIndex === -1 || !process.argv[configIndex + 1]) {
		console.error("usage: node updater/service.mjs --config <config.json> [--port <n>]");
		process.exit(2);
	}
	const config = JSON.parse(await readFile(process.argv[configIndex + 1], "utf8"));
	const portIndex = process.argv.indexOf("--port");
	const port = portIndex !== -1 ? Number(process.argv[portIndex + 1]) : 0;
	const service = await startUpdater(config, { port });
	console.log(JSON.stringify({ url: service.url, port: service.port }));
	const stop = async () => {
		await service.close();
		process.exit(0);
	};
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
}
