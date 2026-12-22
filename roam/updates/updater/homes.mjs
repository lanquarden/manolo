// Stock Roam home controls used by the restricted updater: only fixed pi-roam commands, no shell.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

const MAX_OUTPUT = 8 * 1024 * 1024;

function runProcess(command, args, { timeoutMs = 90_000, env } = {}) {
	return new Promise((resolveRun) => {
		const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"], shell: false });
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, timeoutMs);
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			if (stdout.length < MAX_OUTPUT) stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			if (stderr.length < MAX_OUTPUT) stderr += chunk;
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			resolveRun({ ok: false, code: null, stdout, stderr: `${stderr}${error.message}`, timedOut });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolveRun({ ok: code === 0 && !timedOut, code, stdout, stderr, timedOut });
		});
	});
}

function safeJoin(root, relativePath) {
	const full = resolve(root, relativePath);
	const base = resolve(root) + sep;
	if (full !== resolve(root) && !full.startsWith(base)) throw new Error("path escapes release root");
	return full;
}

export class HomeControl {
	constructor({ id, config, roam, pluginName }) {
		this.id = id;
		this.config = config;
		this.roam = roam;
		this.pluginName = pluginName;
		this.activeSourceDir = config.activeSourceDir;
	}

	async roamCli(args) {
		return await runProcess(this.roam.node, [this.roam.cli, "--dir", this.config.piDir, ...args], {
			trace: false,
			env: process.env,
		});
	}

	async pluginListJson() {
		const result = await this.roamCli(["plugin", "list", "--json"]);
		if (!result.ok) return { error: result, plugins: [] };
		try {
			return { result, ...JSON.parse(result.stdout) };
		} catch (error) {
			return { error: { ...result, parse: error.message }, plugins: [] };
		}
	}

	async pluginSourcesJson() {
		const result = await this.roamCli(["plugin", "sources", "--json"]);
		if (!result.ok) return { error: result, sources: [] };
		try {
			return { result, ...JSON.parse(result.stdout) };
		} catch (error) {
			return { error: { ...result, parse: error.message }, sources: [] };
		}
	}

	async pluginListText() {
		const result = await this.roamCli(["plugin", "list"]);
		return result.ok ? result.stdout : "";
	}

	/** Read the running plugin version and state through stock `pi-roam plugin list` and `plugin sources`. */
	async observe() {
		const list = await this.pluginListJson();
		const sources = await this.pluginSourcesJson();
		const text = await this.pluginListText();
		const row = (list.plugins ?? []).find((plugin) => plugin.name === this.pluginName) ?? null;
		const source = (sources.sources ?? []).find((entry) => (entry.plugins ?? []).includes(this.pluginName)) ?? null;
		const line = text.split("\n").find((each) => each.includes(` ${this.pluginName}`)) ?? "";
		let version = null;
		let notes = "";
		if (source?.label && line) {
			const index = line.indexOf(source.label);
			if (index !== -1) {
				const tail = line.slice(index + source.label.length).trim();
				const parts = tail.split(/\s+/).filter(Boolean);
				version = parts[0] ?? null;
				notes = parts.slice(1).join(" ");
			}
		}
		if (!version && line) {
			const match = line.match(/(\d+\.\d+\.\d+(?:[-+][^\s]+)?)/);
			version = match?.[1] ?? null;
		}
		return {
			state: row?.state ?? (row === null ? "missing" : "unknown"),
			origin: row?.origin ?? null,
			version,
			notes,
			sourceKey: source?.source ?? null,
			sourceLabel: source?.label ?? null,
			sourceState: source?.state?.kind ?? null,
			sourceRunning: source?.running ?? null,
			rawList: text,
		};
	}

	async ensureSourceInstalled() {
		const sources = await this.pluginSourcesJson();
		const key = `dir:${this.activeSourceDir}`;
		const listed = (sources.sources ?? []).some((entry) => entry.source === key || entry.label === this.activeSourceDir);
		if (listed) return { ok: true, installed: false };
		const result = await this.roamCli(["plugin", "install", this.activeSourceDir, "--yes"]);
		return { ok: result.ok, installed: true, result };
	}

	/** Stage a registry release into the fixed active source folder, atomically swapping directories. */
	async stageRelease(release, releasesDir) {
		const sourceDir = join(releasesDir, release.id);
		const parent = dirname(this.activeSourceDir);
		await mkdir(parent, { recursive: true });
		const tag = `${release.id}-${randomUUID().slice(0, 8)}`;
		const stageDir = join(parent, `.staging-${tag}`);
		const backupDir = join(parent, `.previous-${tag}`);
		await rm(stageDir, { recursive: true, force: true });
		await rm(backupDir, { recursive: true, force: true });
		await mkdir(stageDir, { recursive: true });
		for (const file of release.files) {
			const from = safeJoin(sourceDir, file.path);
			const to = safeJoin(stageDir, file.path);
			await mkdir(dirname(to), { recursive: true });
			await copyFile(from, to);
			const bytes = await readFile(to);
			const hash = createHash("sha256").update(bytes).digest("hex");
			if (hash !== file.sha256) throw new Error(`staged file changed while copying: ${file.path}`);
		}
		let hadOld = false;
		try {
			await stat(this.activeSourceDir);
			await rename(this.activeSourceDir, backupDir);
			hadOld = true;
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
		try {
			await rename(stageDir, this.activeSourceDir);
		} catch (error) {
			if (hadOld) await rename(backupDir, this.activeSourceDir);
			throw error;
		}
		const self = this;
		return {
			hadOld,
			backupDir,
			async commit() {
				await rm(backupDir, { recursive: true, force: true });
			},
			async restore() {
				await rm(self.activeSourceDir, { recursive: true, force: true });
				if (hadOld) await rename(backupDir, self.activeSourceDir);
				await rm(stageDir, { recursive: true, force: true });
			},
		};
	}

	/** Build/reload through stock Apply and verify the running state and version from stock controls. */
	async applyAndVerify(expectedVersion) {
		const installed = await this.ensureSourceInstalled();
		if (!installed.ok) {
			return { ok: false, observed: await this.observe(), output: `${installed.result?.stdout ?? ""}${installed.result?.stderr ?? ""}`, stage: "install" };
		}
		const apply = await this.roamCli(["apply"]);
		const output = `${apply.stdout}${apply.stderr}`;
		const observed = await this.observe();
		const failedOutput = /\bfailed\b/i.test(output);
		const ok = apply.ok && !failedOutput && observed.state === "loaded" && observed.sourceState === "ready" && observed.version === expectedVersion;
		return { ok, apply, output, observed };
	}
}
