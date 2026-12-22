// Materialize the pinned release artifacts and registry from one base fixture plus small version deltas.
// Usage: node scripts/build-releases.mjs --out <directory>
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const updatesDir = resolve(here, "..");
const fixtureDir = join(updatesDir, "fixture", "shopping");

const RELEASES = [
	{
		id: "1.0.0",
		version: "1.0.0",
		title: "Household shopping list",
		summary: "Baseline pilot plugin, contract API v1, storage schema v1.",
		apiVersion: 1,
		storageVersion: 1,
		capabilities: ["shopping app", "owner-only server facet", "shared household service reads and writes"],
		tests: ["artifact digest and dependency closure verified", "stock apply on disposable Roam 1.11.0 home", "running manifest version matches 1.0.0"],
		rollback: null,
		diffFrom: null,
		deltas: [],
	},
	{
		id: "2.0.0",
		version: "2.0.0",
		title: "Household shopping update",
		summary: "Adds the item count summary without changing the contract or stored schema.",
		apiVersion: 1,
		storageVersion: 1,
		capabilities: ["shopping app", "owner-only server facet", "shared list state", "item count summary"],
		tests: ["artifact digest and dependency closure verified", "stock apply on disposable Roam 1.11.0 home", "running manifest version matches 2.0.0", "open page and new session keep list state"],
		rollback: "1.0.0",
		diffFrom: "1.0.0",
		description: "A shared shopping list with an item count summary.",
		changelog: "Add an item count summary while keeping contract version 1 and storage schema version 1.",
		deltas: [
			["web", "heading", (text) =>
				text.replace(
					'\t\t\t<h1 style={{ fontSize: 22, fontWeight: 600, margin: "0 0 16px" }}>Shopping list {PLUGIN_VERSION}</h1>\n',
					'\t\t\t<h1 style={{ fontSize: 22, fontWeight: 600, margin: "0 0 16px" }}>Shopping list {PLUGIN_VERSION}</h1>\n\t\t\t<p aria-label="Item count" style={{ margin: "0 0 12px" }}>{snapshot ? snapshot.items.length : 0} items</p>\n',
				)],
		],
	},
	{
		id: "2.1.0",
		version: "2.1.0",
		title: "Household candidate with runtime regression",
		summary: "Builds and validates on an empty disposable list, but answers unavailable once a list has an item.",
		apiVersion: 1,
		storageVersion: 1,
		capabilities: ["shopping app", "shared list state", "regression fixture"],
		tests: ["artifact digest and dependency closure verified", "stock apply on disposable Roam 1.11.0 home", "empty-list disposable home loads 2.1.0"],
		rollback: "2.0.0",
		diffFrom: "2.0.0",
		description: "Candidate shopping update with a runtime regression on non-empty lists.",
		changelog: "Runtime-regression fixture: empty lists load, but non-empty lists answer unavailable.",
		deltas: [
			["server", "regression", (text) =>
				text.replace(
					'\t\t\tif (response.ok) {\n\t\t\t\tconst snapshot = await response.json();\n\t\t\t\tif (!checkValue(ShoppingSnapshot, snapshot)) return { kind: "ok", snapshot };\n\t\t\t}\n',
					'\t\t\tif (response.ok) {\n\t\t\t\tconst snapshot = await response.json();\n\t\t\t\tif (!checkValue(ShoppingSnapshot, snapshot)) {\n\t\t\t\t\t// Deliberate runtime regression: it only appears once the shared list has an item.\n\t\t\t\t\tif (snapshot.items.length > 0) return { kind: "unavailable" };\n\t\t\t\t\treturn { kind: "ok", snapshot };\n\t\t\t\t}\n\t\t\t}\n',
				)],
		],
	},
	{
		id: "2.2.0-broken",
		version: "2.2.0",
		title: "Household broken-build fixture",
		summary: "A candidate whose web facet does not compile; it must be refused before canary activation.",
		apiVersion: 1,
		storageVersion: 1,
		capabilities: ["shopping app", "broken build fixture"],
		tests: ["artifact digest and dependency closure verified", "stock apply must fail and keep last-good code"],
		rollback: "2.0.0",
		diffFrom: "2.0.0",
		description: "Broken-build fixture for update validation.",
		changelog: "Broken-build fixture: the web facet has a syntax error and must not become the active release.",
		deltas: [
			["web", "broken", (text) =>
				text.replace('import { PLUGIN_VERSION } from "./version.ts";\n', 'import { PLUGIN_VERSION } from "./version.ts";\n\nconst brokenBuild = ;\n')],
		],
	},
	{
		id: "3.0.0-incompatible",
		version: "3.0.0",
		title: "Household incompatible migration fixture",
		summary: "Requires storage schema version 2, outside the supported range, so it must be refused before activation.",
		apiVersion: 1,
		storageVersion: 2,
		capabilities: ["shopping app", "incompatible storage migration fixture"],
		tests: ["artifact digest and dependency closure verified", "storage compatibility refusal before staging"],
		rollback: "2.0.0",
		diffFrom: "2.0.0",
		description: "Incompatible migration fixture: requires storage schema version 2.",
		changelog: "Incompatible migration fixture: its release metadata requires storage schema version 2.",
		deltas: [],
	},
];

function sha256(data) {
	return createHash("sha256").update(data).digest("hex");
}

function walk(root, dir = root, out = []) {
	for (const name of readdirSync(dir).sort()) {
		const full = join(dir, name);
		const stat = statSync(full);
		if (stat.isDirectory()) walk(root, full, out);
		else if (stat.isFile()) out.push(relative(root, full).split(sep).join("/"));
	}
	return out;
}

function setVersion(dir, release) {
	const pluginPath = join(dir, "plugin.json");
	const plugin = JSON.parse(readFileSync(pluginPath, "utf8"));
	plugin.version = release.version;
	if (release.description) plugin.description = release.description;
	writeFileSync(pluginPath, `${JSON.stringify(plugin, null, 2)}\n`);
	const versionPath = join(dir, "version.ts");
	const versionText = readFileSync(versionPath, "utf8");
	if (!/PLUGIN_VERSION = "[^"]+"/.test(versionText)) throw new Error(`could not find version in ${versionPath}`);
	const nextVersion = versionText.replace(/PLUGIN_VERSION = "[^"]+"/, `PLUGIN_VERSION = "${release.version}"`);
	writeFileSync(versionPath, nextVersion);
	const changelogPath = join(dir, "CHANGELOG.md");
	if (release.changelog) {
		const changelog = readFileSync(changelogPath, "utf8");
		const entry = `## [${release.version}]\n\n${release.changelog}\n\n`;
		writeFileSync(changelogPath, changelog.replace("# Changelog\n\n", `# Changelog\n\n${entry}`));
	}
}

function applyDeltas(dir, release) {
	const files = { web: join(dir, "web.tsx"), server: join(dir, "server.ts") };
	for (const [key, name, change] of release.deltas) {
		const path = files[key];
		const before = readFileSync(path, "utf8");
		const after = change(before);
		if (after === before) throw new Error(`${release.id}: delta ${name} did not apply`);
		writeFileSync(path, after);
	}
}

function verifyFixtureBase() {
	if (readdirSync(fixtureDir).includes("package.json")) {
		throw new Error("base fixture must not declare npm dependencies; the closure is the bundled files and Roam 1.11.0");
	}
}

function closureOf(files) {
	return [
		{ kind: "host", name: "@earendil-works/pi-roam", version: "1.11.0", pinned: true },
		...files.map((file) => ({ kind: "bundled", path: file.path, sha256: file.sha256 })),
	];
}

/** Build releases and registry into outDir/releases and outDir/release-registry.json. */
export function materializeReleases(outDir) {
	verifyFixtureBase();
	const releasesDir = join(outDir, "releases");
	rmSync(releasesDir, { recursive: true, force: true });
	mkdirSync(releasesDir, { recursive: true });
	const releases = [];
	for (const release of RELEASES) {
		const dir = join(releasesDir, release.id);
		cpSync(fixtureDir, dir, { recursive: true });
		setVersion(dir, release);
		applyDeltas(dir, release);
		const paths = walk(dir);
		const files = paths.map((path) => ({ path, sha256: sha256(readFileSync(join(dir, path))) }));
		const recipe = files.map((file) => `${file.path}\0${file.sha256}\n`).join("");
		const artifactDigest = `sha256:${sha256(Buffer.from(recipe))}`;
		const manifest = JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8"));
		if (manifest.version !== release.version) throw new Error(`${release.id}: manifest version drifted`);
		let diff;
		if (release.diffFrom === null) {
			diff = `Initial release (${manifest.version}), files: ${paths.join(", ")}\n`;
		} else {
			const result = spawnSync("diff", ["-ruN", release.diffFrom, release.id], { cwd: releasesDir, encoding: "utf8" });
			if (result.status !== 0 && result.status !== 1) throw new Error(`${release.id}: diff failed: ${result.stderr}`);
			diff = result.stdout;
		}
		releases.push({
			id: release.id,
			version: release.version,
			title: release.title,
			summary: release.summary,
			artifactDigest,
			files,
			dependencyClosure: closureOf(files),
			apiVersion: release.apiVersion,
			storageVersion: release.storageVersion,
			requiresRoam: "1.11.0",
			capabilities: release.capabilities,
			tests: release.tests,
			requiredRestart: false,
			rollback: release.rollback,
			diff,
		});
	}
	const registry = {
		schemaVersion: 1,
		roamVersion: "1.11.0",
		pluginName: "manolo.household",
		supported: { apiVersions: [1], storageVersions: [1] },
		releases,
	};
	const registryPath = join(outDir, "release-registry.json");
	writeFileSync(registryPath, `${JSON.stringify(registry, null, 2)}\n`);
	return { releasesDir, registryPath, registry };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const index = process.argv.indexOf("--out");
	if (index === -1 || !process.argv[index + 1]) {
		console.error("usage: node scripts/build-releases.mjs --out <directory>");
		process.exit(2);
	}
	const outDir = resolve(process.argv[index + 1]);
	const { releasesDir, registryPath } = materializeReleases(outDir);
	console.log(JSON.stringify({ releasesDir, registryPath }));
}
