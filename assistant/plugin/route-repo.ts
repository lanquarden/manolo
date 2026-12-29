import { Machines } from "@earendil-works/pi-roam/v1/environments";
import { posix } from "node:path";
import {
	type Ctx,
	forbidden,
	type PiRoamPrincipal,
	type Self,
	type ThingId,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { callerOfPrincipal, type ExecutionEnv, Things } from "@earendil-works/pi-roam/v1/server";
import {
	MachineConnections,
	machineAnswer,
	machineAvailable,
	reachMachine,
} from "@earendil-works/pi-roam/v1/server/environments";

type Context = Ctx<PiRoamPrincipal>;
type Location = { machine: string; folder: string };
export const originPrefix = "Verified origin: ";
const markers = [
	"AGENTS.md",
	"README.md",
	"package.json",
	"pyproject.toml",
	"Cargo.toml",
	"go.mod",
	"Makefile",
	"assistant/plugin/tasks.tsx",
	"assistant/plugin/orchestration-server.ts",
	"assistant/route.browser.mjs",
	"test",
	"tests",
];
const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// No shell, inherited Git overrides, credentials, network transports or repository hooks.
// Only fixed labels and a validated commit leave this module, never Git diagnostics or file contents.
function commands(env: ExecutionEnv, cwd: string, ctx: Context) {
	return async (argv: string[], allowed = [0]) => {
		let stdout = "",
			stderr = "";
		const result = await env.exec(
			argv,
			{
				cwd,
				timeout: 15_000,
				inheritEnv: false,
				env: {
					PATH: "/usr/bin:/bin",
					LC_ALL: "C",
					GIT_OPTIONAL_LOCKS: "0",
					GIT_NO_LAZY_FETCH: "1",
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_TERMINAL_PROMPT: "0",
					GIT_ALLOW_PROTOCOL: "",
					GIT_NO_REPLACE_OBJECTS: "1",
				},
				onOutput(text, _context, info) {
					if (info.stream === "stderr") stderr += text.slice(0, 512 - stderr.length);
					else stdout += text.slice(0, 8192 - stdout.length);
				},
			},
			ctx,
		);
		if (!result.ok || !allowed.includes(result.value.exitCode)) throw forbidden("Project machine command failed");
		return { code: result.value.exitCode, stdout, stderr };
	};
}

function repository(env: ExecutionEnv, folder: string, ctx: Context) {
	const run = commands(env, folder, ctx);
	const git = (args: string[], allowed?: number[]) =>
		run(
			[
				"git",
				"--no-pager",
				"-c",
				"core.fsmonitor=false",
				"-c",
				"core.hooksPath=/dev/null",
				"-c",
				"submodule.recurse=false",
				"-c",
				"maintenance.auto=false",
				...args,
			],
			allowed,
		);
	async function inspect(expectedRepo?: string) {
		const root = await git(["rev-parse", "--show-toplevel"], [0, 128]);
		const evidence = ["Machine: Git available", "Machine: Use and agent Work"];
		if (root.code === 128 && root.stderr.startsWith("fatal: not a git repository (or any")) {
			if (expectedRepo) throw forbidden("Expected a Git project");
			return { head: "", dirty: false, evidence: [...evidence, "Repository: none"] };
		}
		if (root.code !== 0 || root.stdout !== `${folder}\n`) throw forbidden("Choose the repository root");
		// A checkout may select different conditional includes than its source. Refuse rather than run filters.
		const config = await git(["config", "--name-only", "--get-regexp", "^(filter|include|includeif)\\."], [0, 1]);
		if (config.code !== 1 || config.stderr) throw forbidden("Unsupported repository configuration");
		if (expectedRepo) {
			// Check locally, never return or send the configured URL. Reject alternate hosts and multiple origins.
			const origin = await git(["config", "--local", "--get-all", "remote.origin.url"]);
			const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9_.-]+\/[a-z0-9_.-]+?)(?:\.git)?\n$/i.exec(origin.stdout);
			if (!match || match[1].toLowerCase() !== expectedRepo.toLowerCase()) throw forbidden("Repository mismatch");
			evidence.push(originPrefix + expectedRepo);
		}
		const head = (await git(["rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim();
		if (!commit.test(head)) throw forbidden("Cannot verify repository revision");
		const status = await git([
			"status",
			"--porcelain=v1",
			"-z",
			"--untracked-files=normal",
			"--ignore-submodules=dirty",
		]);
		if (status.stderr) throw forbidden("Cannot verify repository status");
		const dirty = status.stdout !== "";
		evidence.push(dirty ? "Repository: dirty" : "Repository: clean");
		const tracked = (await git(["ls-tree", "-z", "--name-only", head, "--", ...markers])).stdout.split("\0");
		for (const name of markers) if (tracked.includes(name)) evidence.push(`Tracked: ${name}`);
		return { head, dirty, evidence };
	}
	return {
		inspect,
		async provision(head: string, id: string) {
			if (!commit.test(head) || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw forbidden("Invalid worktree request");
			const current = await inspect();
			if (head !== current.head) throw forbidden("Review the changed repository before starting");
			// Atomic reservation; never adopt or delete a pre-existing directory on retry.
			const target = posix.join(posix.dirname(folder), `.manolo-${id}`);
			await run(["mkdir", "-m", "700", target]);
			await git(["worktree", "add", "--detach", target, head]);
			const verified = await repository(env, target, ctx).inspect();
			if (verified.head !== head || verified.dirty) throw forbidden("Cannot verify isolated worktree");
			return target;
		},
	};
}

// The owner endpoint supplies the authorized private Coding project's fixed location, never a browser path.
export function routeRepo(self: Pick<Self, "get" | "registry">) {
	const things = self.get(Things, {});
	const keep = self.registry(MachineConnections);
	return (workspace: WorkspaceId) => {
		async function open(ctx: Context, { machine, folder }: Location) {
			if (ctx.principal?.kind !== "person" || !ctx.principal.signIn) throw forbidden("Sign in to Manolo");
			const caller = callerOfPrincipal(ctx.principal);
			const answer = await machineAnswer(things, workspace, machine as ThingId, caller, ctx);
			if (!machineAvailable(caller, answer)) throw forbidden("Machine Use required");
			const watch = await (await ctx.get(Machines, { workspace })).machines.watch(ctx);
			try {
				if (!watch.value.rows.some((row) => row.machine === machine && row.agentsWork))
					throw forbidden("New agents need Work on the machine");
			} finally {
				await watch.stop();
			}
			const host = await reachMachine(things, keep.value, workspace, machine as ThingId, ctx);
			if (host?.platform !== "posix" || !folder.startsWith("/") || folder === "/" || /[\0\r\n]/.test(folder)) {
				throw forbidden("A POSIX project folder is required");
			}
			const canonical = await host.env.canonicalPath(folder, ctx);
			if (!canonical.ok || canonical.value !== folder) throw forbidden("Project folder unavailable or redirected");
			return repository(host.env, folder, ctx);
		}
		return {
			async inspectRepo(ctx: Context, location: Location, expectedRepo?:string) {
				return (await open(ctx, location)).inspect(expectedRepo);
			},
			async provision(ctx: Context, location: Location, head: string, id: string) {
				return (await open(ctx, location)).provision(head, id);
			},
		};
	};
}
