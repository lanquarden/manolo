// Run with harness/run.sh. All homes, databases, releases and browsing state are disposable and offline.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { materializeReleases } from "../scripts/build-releases.mjs";
import { startUpdater } from "../updater/service.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const nodeModules = process.env.MANOLO_NODE_MODULES ?? resolve(here, "../../node_modules");
const nodeBin = join(nodeModules, "node-linux-x64/bin/node");
const cliPath = join(nodeModules, "@earendil-works/pi-roam/dist/pi-roam.js");
const operatorPluginDir = resolve(here, "../operator-plugin");
const householdModule =
	process.env.MANOLO_HOUSEHOLD_MODULE ?? resolve(here, "../../../pilots/roam/household.mjs");
const { startHousehold } = await import(pathToFileURL(householdModule).href);

const CANARY_PORT = 18890;
const PINNED_PORT = 18891;
const VALIDATION_PORT = 18892;
const runRoot = mkdtempSync(join(tmpdir(), "u1-proof-"));
const homesRoot = process.env.MANOLO_HOMES_ROOT ?? join(runRoot, "homes");
mkdirSync(homesRoot, { recursive: true });
const homeTmp = join(runRoot, "home");
mkdirSync(homeTmp, { recursive: true });
const built = join(runRoot, "built");
const { releasesDir, registryPath, registry } = materializeReleases(built);

const tokens = {
	canary: randomBytes(18).toString("hex"),
	pinned: randomBytes(18).toString("hex"),
	validation: randomBytes(18).toString("hex"),
};
const children = [];
const browserContexts = [];
const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
const cliEnv = {
	...process.env,
	HOME: homeTmp,
	PATH: `/updates/node_modules/node-linux-x64/bin:/updates/node_modules/.bin:/usr/bin:/bin`,
};

function cli(piDir, args) {
	return spawnSync(nodeBin, [cliPath, "--dir", piDir, ...args], {
		encoding: "utf8",
		env: cliEnv,
		timeout: 90_000,
		maxBuffer: 16 * 1024 * 1024,
	});
}

function readStock(piDir) {
	const listJson = cli(piDir, ["plugin", "list", "--json"]);
	const parsed = listJson.status === 0 ? JSON.parse(listJson.stdout) : { plugins: [] };
	const row = (parsed.plugins ?? []).find((plugin) => plugin.name === "manolo.household");
	const listText = cli(piDir, ["plugin", "list"]);
	const line = (listText.stdout ?? "").split("\n").find((entry) => entry.includes(" manolo.household")) ?? "";
	const match = line.match(/(\d+\.\d+\.\d+(?:[-+][^\s]+)?)/);
	return { state: row?.state ?? "missing", version: match?.[1] ?? null, line, stderr: listJson.stderr };
}

async function waitStock(piDir, { state, version }, timeoutMs = 30_000) {
	const deadline = Date.now() + timeoutMs;
	let last = null;
	while (Date.now() < deadline) {
		last = readStock(piDir);
		if ((state === undefined || last.state === state) && (version === undefined || last.version === version)) return last;
		await delay(200);
	}
	throw new Error(`home ${piDir} did not reach ${JSON.stringify({ state, version })}; last=${JSON.stringify(last)}`);
}

async function startHome(name, port, envExtra) {
	const dir = join(homesRoot, name);
	const piDir = join(dir, "pi");
	const activeDir = join(dir, "active", "shopping");
	mkdirSync(join(piDir, "plugins"), { recursive: true });
	mkdirSync(join(dir, "active"), { recursive: true });
	cpSync(join(releasesDir, "1.0.0"), activeDir, { recursive: true });
	return {
		name,
		port,
		dir,
		piDir,
		activeDir,
		envExtra,
		async start() {
			const child = spawn(nodeBin, [cliPath, "--dir", piDir, "server", "--port", String(port)], {
				stdio: ["ignore", "pipe", "inherit"],
				env: { ...cliEnv, ...envExtra },
			});
			children.push(child);
			const lines = createInterface({ input: child.stdout });
			const link = await new Promise((resolveLink, rejectLink) => {
				const timer = setTimeout(() => rejectLink(new Error(`${name}: timed out waiting for owner sign-in`)), 30_000);
				child.once("error", (error) => {
					clearTimeout(timer);
					rejectLink(error);
				});
				child.once("exit", (code) => {
					clearTimeout(timer);
					rejectLink(new Error(`${name}: Roam exited before login (${code})`));
				});
				lines.on("line", (line) => {
					const found = line.match(/http:\/\/127\.0\.0\.1:\d+\/_pi-roam\/sign-in\/owner\/\S+/)?.[0];
					if (found && new URL(found).port === String(port)) {
						clearTimeout(timer);
						resolveLink(found);
					}
				});
			});
			this.child = child;
			this.link = link;
			return link;
		},
	};
}

async function stopHome(home) {
	if (!home?.child) return;
	const child = home.child;
	home.child = null;
	try {
		child.kill("SIGTERM");
	} catch {}
	await Promise.race([
		new Promise((resolveExit) => child.once("close", resolveExit)),
		delay(5000),
	]);
	if (child.exitCode === null) {
		try {
			child.kill("SIGKILL");
		} catch {}
	}
}

async function openOwner(context, port, link) {
	const page = await context.newPage();
	page.setDefaultTimeout(25_000);
	try {
		await page.goto(link);
		await page.waitForURL(`http://127.0.0.1:${port}/`);
	} catch {
		throw new Error(`owner sign-in failed on port ${port}`);
	}
	return page;
}

async function openShop(context, port) {
	const page = await context.newPage();
	page.setDefaultTimeout(25_000);
	await page.goto(`http://127.0.0.1:${port}/?app=manolo.household.shopping`);
	return page;
}

async function openOperator(context, port) {
	const page = await context.newPage();
	page.setDefaultTimeout(25_000);
	await page.goto(`http://127.0.0.1:${port}/?app=manolo.home.start`);
	await page.locator('[data-home-link="updates"]').click();
	return page;
}

const shared = await startHousehold({
	file: join(runRoot, "shared.sqlite"),
	members: { canary: tokens.canary, pinned: tokens.pinned },
});
const validationHouse = await startHousehold({
	file: join(runRoot, "validation.sqlite"),
	members: { validation: tokens.validation },
});
const canaryMemberFile = join(runRoot, "canary-member.json");
const pinnedMemberFile = join(runRoot, "pinned-member.json");
const validationMemberFile = join(runRoot, "validation-member.json");
const canaryUpdaterFile = join(runRoot, "canary-updater.json");
writeFileSync(canaryMemberFile, JSON.stringify({ url: shared.url, token: tokens.canary }), { mode: 0o600 });
writeFileSync(pinnedMemberFile, JSON.stringify({ url: shared.url, token: tokens.pinned }), { mode: 0o600 });
writeFileSync(validationMemberFile, JSON.stringify({ url: validationHouse.url, token: tokens.validation }), {
	mode: 0o600,
});

const canary = await startHome("canary", CANARY_PORT, {
	MANOLO_MEMBER_FILE: canaryMemberFile,
	MANOLO_UPDATER_FILE: canaryUpdaterFile,
});
const pinned = await startHome("pinned", PINNED_PORT, { MANOLO_MEMBER_FILE: pinnedMemberFile });
const validation = await startHome("validation", VALIDATION_PORT, {
	MANOLO_MEMBER_FILE: validationMemberFile,
});
cpSync(operatorPluginDir, join(canary.piDir, "plugins", "manolo-updates"), { recursive: true });
cpSync('/home-plugin', join(canary.piDir, 'plugins', 'manolo-home'), { recursive: true });

const config = {
	releasesDir,
	registryPath,
	stateDir: join(runRoot, "updater-state"),
	roam: { node: nodeBin, cli: cliPath, version: "1.11.0" },
	pluginName: "manolo.household",
	supported: registry.supported,
	homes: {
		canary: { piDir: canary.piDir, activeSourceDir: canary.activeDir, token: tokens.canary, role: "canary" },
		pinned: { piDir: pinned.piDir, activeSourceDir: pinned.activeDir, token: tokens.pinned, role: "pinned" },
		validation: {
			piDir: validation.piDir,
			activeSourceDir: validation.activeDir,
			token: tokens.validation,
			role: "validation",
		},
	},
};
const updater = await startUpdater(config);
writeFileSync(
	canaryUpdaterFile,
	JSON.stringify({ url: updater.url, home: "canary", token: tokens.canary }),
	{ mode: 0o600 },
);

async function api(path, token, body) {
	const response = await fetch(`${updater.url}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: {
			...(token ? { authorization: `Bearer ${token}` } : {}),
			"content-type": "application/json",
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	let data = null;
	try {
		data = await response.json();
	} catch {}
	return { status: response.status, data };
}

let browser;
try {
	await Promise.all([canary.start(), pinned.start(), validation.start()]);
	for (const home of [canary, pinned, validation]) {
		const install = cli(home.piDir, ["plugin", "install", home.activeDir, "--yes"]);
		if (install.status !== 0) {
			throw new Error(`${home.name}: stock install failed: ${install.stdout}\n${install.stderr}`);
		}
		await waitStock(home.piDir, { state: "loaded", version: "1.0.0" });
	}
	console.log("PASS three disposable stock Roam 1.11.0 homes start with pinned 1.0.0 shopping source");

	browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN });
	const canaryCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	browserContexts.push(canaryCtx);
	const login = await canaryCtx.newPage();
	await login.goto(canary.link);
	await login.waitForURL(`http://127.0.0.1:${CANARY_PORT}/`);
	await login.close();

	const shopPage = await openShop(canaryCtx, CANARY_PORT);
	await shopPage.getByRole("heading", { name: /Shopping list 1\.0\.0/ }).waitFor();
	await shopPage.getByLabel("Item", { exact: true }).fill("Milk");
	await shopPage.getByRole("button", { name: "Add", exact: true }).click();
	await shopPage.getByRole("checkbox", { name: "Milk", exact: true }).waitFor();
	await shopPage.getByLabel("Item", { exact: true }).fill("Rice");
	await shopPage.getByRole("button", { name: "Add", exact: true }).click();
	await shopPage.getByRole("checkbox", { name: "Rice", exact: true }).waitFor();

	const opPage = await openOperator(canaryCtx, CANARY_PORT);
	await opPage.getByRole("heading", { name: "Manolo plugin updates" }).waitFor();
	await opPage.locator('main[data-updates-home="canary"][data-running-version="1.0.0"]').waitFor();

	const card20 = opPage.locator('section[data-release-id="2.0.0"]');
	await card20.waitFor();
	const cardText = await card20.textContent();
	for (const expected of [
		"Target home: canary",
		"Rollback version: 1.0.0",
		"Required restart: no (live plugin apply)",
		"Capabilities:",
		"Tests:",
		"item count summary",
	]) {
		assert.ok(cardText.includes(expected), `release card missing: ${expected}`);
	}
	await card20.locator("summary").click();
	const diffText = await card20.locator('pre[aria-label="Diff 2.0.0"]').textContent();
	assert.ok(diffText.includes("Item count"), "release card diff does not show item count change");
	console.log("PASS desktop owner UI shows release card diff, capabilities, tests, restart, target home and rollback version");

	await card20.getByRole("button", { name: "Validate 2.0.0" }).click();
	await opPage.locator('section[data-release-id="2.0.0"][data-validation="passed"]').waitFor({ timeout: 40_000 });
	const afterValidate = (await api("/status", tokens.canary)).data;
	const rel20 = afterValidate.releases.find((release) => release.id === "2.0.0");
	assert.equal(rel20.validationKind, "passed");

	const approved = await api("/approve", tokens.canary, {
		releaseId: "2.0.0",
		artifactDigest: rel20.artifactDigest,
		targetHome: "canary",
	});
	assert.equal(approved.data.kind, "ok");
	const approvalId = approved.data.snapshot.pendingApproval.approvalId;
	const webFile = join(releasesDir, "2.0.0", "web.tsx");
	const originalWeb = readFileSync(webFile);
	writeFileSync(webFile, Buffer.concat([originalWeb, Buffer.from("\n// tampered artifact\n")]));
	const tampered = await api("/apply", tokens.canary, { approvalId });
	assert.equal(tampered.data.kind, "refused");
	assert.match(tampered.data.message, /Artifact changed/i);
	assert.equal(readStock(canary.piDir).version, "1.0.0");
	assert.ok(await shopPage.getByRole("heading", { name: /Shopping list 1\.0\.0/ }).isVisible());
	await opPage.waitForFunction(() => !document.querySelector('[aria-label="Apply approved 2.0.0"]'));
	writeFileSync(webFile, originalWeb);
	console.log("PASS changed artifact after approval is refused before activation; canary stays on 1.0.0");

	await card20.getByRole("button", { name: "Approve 2.0.0" }).click();
	await opPage.getByRole("button", { name: "Apply approved 2.0.0" }).waitFor();
	await opPage.getByRole("button", { name: "Apply approved 2.0.0" }).click();
	await opPage.locator('main[data-running-version="2.0.0"]').waitFor({ timeout: 40_000 });
	await shopPage.getByRole("heading", { name: /Shopping list 2\.0\.0/ }).waitFor({ timeout: 25_000 });
	await shopPage.getByRole("checkbox", { name: "Milk", exact: true }).waitFor();
	await shopPage.getByRole("checkbox", { name: "Rice", exact: true }).waitFor();
	await shopPage.getByLabel("Item count", { exact: true }).waitFor();
	assert.match(await shopPage.getByLabel("Item count", { exact: true }).textContent(), /2 items/);
	assert.equal(readStock(canary.piDir).version, "2.0.0");

	const phoneCtx = await browser.newContext({
		viewport: { width: 390, height: 844 },
		storageState: await canaryCtx.storageState(),
	});
	browserContexts.push(phoneCtx);
	const shopPhone = await openShop(phoneCtx, CANARY_PORT);
	await shopPhone.getByRole("heading", { name: /Shopping list 2\.0\.0/ }).waitFor();
	await shopPhone.getByRole("checkbox", { name: "Milk", exact: true }).waitFor();
	await shopPhone.getByRole("checkbox", { name: "Rice", exact: true }).waitFor();
	assert.match(await shopPhone.getByLabel("Item count", { exact: true }).textContent(), /2 items/);
	const opPhone = await openOperator(phoneCtx, CANARY_PORT);
	await opPhone.locator('main[data-updates-home="canary"][data-running-version="2.0.0"]').waitFor();

	const pinnedStatus = (await api("/status", tokens.pinned)).data;
	assert.equal(pinnedStatus.runningVersion, "1.0.0");
	console.log("PASS canary 2.0.0 updates already-open page and new phone session with list state; pinned home stays 1.0.0");

	const card22 = opPage.locator('section[data-release-id="2.2.0-broken"]');
	await card22.getByRole("button", { name: "Validate 2.2.0" }).click();
	await opPage.locator('section[data-release-id="2.2.0-broken"][data-validation="failed"]').waitFor({ timeout: 40_000 });
	const lines22 = await card22.locator('pre[aria-label="Validation lines 2.2.0"]').textContent();
	assert.match(lines22, /failed|Unexpected|syntax/i);
	assert.equal(await card22.getByRole("button", { name: "Approve 2.2.0" }).isDisabled(), true);
	assert.equal(readStock(validation.piDir).state, "failed");
	const validationCtx = await browser.newContext();
	browserContexts.push(validationCtx);
	const valLogin = await openOwner(validationCtx, VALIDATION_PORT, validation.link);
	const valShop = await openShop(validationCtx, VALIDATION_PORT);
	await valLogin.close();
	await valShop.getByRole("heading", { name: /Shopping list 2\.0\.0/ }).waitFor({ timeout: 25_000 });
	await valShop.getByLabel("Item", { exact: true }).waitFor();
	assert.equal(readStock(canary.piDir).version, "2.0.0");
	assert.match(await shopPage.getByRole("heading", { name: /Shopping list 2\.0\.0/ }).textContent(), /2\.0\.0/);
	console.log("PASS broken build fails disposable validation while last-good code still serves and canary stays 2.0.0");

	const card21Phone = opPhone.locator('section[data-release-id="2.1.0"]');
	await card21Phone.getByRole("button", { name: "Validate 2.1.0" }).click();
	await opPhone.locator('section[data-release-id="2.1.0"][data-validation="passed"]').waitFor({ timeout: 40_000 });
	await card21Phone.getByRole("button", { name: "Approve 2.1.0" }).click();
	await opPhone.getByRole("button", { name: "Apply approved 2.1.0" }).waitFor();
	await opPhone.getByRole("button", { name: "Apply approved 2.1.0" }).click();
	await opPhone.locator('main[data-running-version="2.1.0"]').waitFor({ timeout: 40_000 });
	await shopPage.getByText("Reconnecting…", { exact: true }).waitFor({ timeout: 20_000 });
	await shopPhone.getByText("Reconnecting…", { exact: true }).waitFor({ timeout: 20_000 });
	console.log("PASS runtime regression 2.1.0 activates on canary from phone UI and is visible in open pages");

	await opPhone.getByRole("button", { name: "Roll back to 2.0.0" }).click();
	await opPhone.locator('main[data-running-version="2.0.0"]').waitFor({ timeout: 40_000 });
	await opPhone.getByText(/Rolled back to 2\.0\.0/).first().waitFor({ timeout: 20_000 });
	await shopPage.getByText("Reconnecting…", { exact: true }).waitFor({ state: "hidden", timeout: 20_000 });
	await shopPage.getByRole("checkbox", { name: "Milk", exact: true }).waitFor();
	await shopPage.getByRole("checkbox", { name: "Rice", exact: true }).waitFor();
	const shopPhoneAfter = await openShop(phoneCtx, CANARY_PORT);
	await shopPhoneAfter.getByRole("heading", { name: /Shopping list 2\.0\.0/ }).waitFor();
	await shopPhoneAfter.getByRole("checkbox", { name: "Milk", exact: true }).waitFor();
	await shopPhoneAfter.getByRole("checkbox", { name: "Rice", exact: true }).waitFor();
	assert.equal(readStock(canary.piDir).version, "2.0.0");
	console.log("PASS out-of-band rollback from phone UI recovers 2.0.0 and preserved list state");

	const card30 = opPage.locator('section[data-release-id="3.0.0-incompatible"]');
	assert.equal(await card30.getAttribute("data-compatible"), "false");
	await card30.getByRole("button", { name: "Validate 3.0.0" }).click();
	await opPage.locator('section[data-release-id="3.0.0-incompatible"][data-validation="failed"]').waitFor({ timeout: 25_000 });
	const lines30 = await card30.locator('pre[aria-label="Validation lines 3.0.0"]').textContent();
	assert.match(lines30, /storage migration version 2/);
	assert.equal(await card30.getByRole("button", { name: "Approve 3.0.0" }).isDisabled(), true);
	const statusFinal = (await api("/status", tokens.canary)).data;
	const rel30 = statusFinal.releases.find((release) => release.id === "3.0.0-incompatible");
	const approve30 = await api("/approve", tokens.canary, {
		releaseId: rel30.id,
		artifactDigest: rel30.artifactDigest,
		targetHome: "canary",
	});
	assert.equal(approve30.data.kind, "refused");
	assert.match(approve30.data.message, /incompatible|storage migration/i);
	assert.equal((await api("/status", tokens.canary)).data.runningVersion, "2.0.0");
	console.log("PASS incompatible storage migration refused before activation; canary stays 2.0.0");

	const noAuth = await fetch(`${updater.url}/status`);
	assert.equal(noAuth.status, 401);
	const mismatch = await api("/approve", tokens.canary, {
		releaseId: "2.0.0",
		artifactDigest: statusFinal.releases.find((release) => release.id === "2.0.0").artifactDigest,
		targetHome: "pinned",
	});
	assert.equal(mismatch.status, 403);
	const receipts = statusFinal.receipts;
	assert.ok(receipts.some((receipt) => receipt.action === "apply" && receipt.releaseId === "2.0.0" && receipt.ok && receipt.runningVersion === "2.0.0"));
	assert.ok(receipts.some((receipt) => receipt.action === "apply" && receipt.releaseId === "2.0.0" && !receipt.ok));
	assert.ok(receipts.some((receipt) => receipt.action === "rollback" && receipt.releaseId === "2.0.0" && receipt.ok && receipt.runningVersion === "2.0.0"));
	console.log("PASS owner binding rejects missing auth and wrong target; receipts record requested and running versions");
} finally {
	for (const context of browserContexts) {
		try {
			await context.close();
		} catch {}
	}
	try {
		await browser?.close();
	} catch {}
	await updater.close().catch(() => {});
	for (const home of [validation, pinned, canary]) await stopHome(home);
	for (const child of children) {
		try {
			child.kill("SIGKILL");
		} catch {}
	}
	await shared.close().catch(() => {});
	await validationHouse.close().catch(() => {});
}
