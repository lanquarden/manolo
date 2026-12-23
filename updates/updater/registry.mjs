// Release registry and artifact-closure verification for the restricted updater.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export function sha256(data) {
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

/** The canonical artifact digest over every file path and content hash. */
export function computeArtifact(releaseDir) {
	const files = walk(releaseDir).map((path) => ({ path, sha256: sha256(readFileSync(join(releaseDir, path))) }));
	const recipe = files.map((file) => `${file.path}\0${file.sha256}\n`).join("");
	return { files, artifactDigest: `sha256:${sha256(Buffer.from(recipe))}` };
}

export function loadRegistry({ registryPath, releasesDir }) {
	const registry = JSON.parse(readFileSync(registryPath, "utf8"));
	if (registry.schemaVersion !== 1 || !Array.isArray(registry.releases)) {
		throw new Error("updater: unsupported release registry");
	}
	const byId = new Map();
	for (const release of registry.releases) {
		if (typeof release.id !== "string" || !/^[a-z0-9][a-z0-9._-]*$/i.test(release.id)) {
			throw new Error(`updater: invalid release id ${release.id}`);
		}
		if (byId.has(release.id)) throw new Error(`updater: duplicate release id ${release.id}`);
		byId.set(release.id, release);
	}
	return { registry, releasesDir, byId };
}

export function releaseDirOf(releasesDir, release) {
	return join(releasesDir, release.id);
}

/** Check every file, digest and pinned dependency of a release against the registry. */
export function verifyReleaseArtifact(release, releasesDir) {
	const dir = releaseDirOf(releasesDir, release);
	let computed;
	try {
		computed = computeArtifact(dir);
	} catch (error) {
		return { ok: false, reason: `release ${release.id} is unreadable: ${error.message}` };
	}
	if (computed.artifactDigest !== release.artifactDigest) {
		return {
			ok: false,
			reason: `release ${release.id} artifact changed: expected ${release.artifactDigest}, found ${computed.artifactDigest}`,
		};
	}
	const expected = new Map(release.files.map((file) => [file.path, file.sha256]));
	if (expected.size !== computed.files.length) {
		return { ok: false, reason: `release ${release.id} file set changed` };
	}
	for (const file of computed.files) {
		if (expected.get(file.path) !== file.sha256) {
			return { ok: false, reason: `release ${release.id} file changed: ${file.path}` };
		}
	}
	let hostPinned = false;
	for (const entry of release.dependencyClosure ?? []) {
		if (entry.kind === "bundled") {
			if (expected.get(entry.path) !== entry.sha256) {
				return { ok: false, reason: `release ${release.id} dependency hash changed: ${entry.path}` };
			}
		} else if (entry.kind === "host" || entry.kind === "peer") {
			if (
				entry.name !== "@earendil-works/pi-roam" ||
				entry.version !== release.requiresRoam ||
				entry.version !== "1.11.0" ||
				entry.pinned !== true
			) {
				return { ok: false, reason: `release ${release.id} host dependency is not pinned` };
			}
			hostPinned = true;
		} else {
			return { ok: false, reason: `release ${release.id} has an unknown dependency entry` };
		}
	}
	if (!hostPinned) return { ok: false, reason: `release ${release.id} does not pin the Roam host version` };
	return { ok: true, computed };
}

export function compatibilityIssue(release, supported, roamVersion) {
	if (release.requiresRoam !== roamVersion) {
		return `requires Roam ${release.requiresRoam}, this home runs ${roamVersion}`;
	}
	if (!supported.apiVersions.includes(release.apiVersion)) {
		return `contract API version ${release.apiVersion} is outside supported ${supported.apiVersions.join(", ")}`;
	}
	if (!supported.storageVersions.includes(release.storageVersion)) {
		return `storage migration version ${release.storageVersion} is outside supported ${supported.storageVersions.join(", ")}`;
	}
	return null;
}
