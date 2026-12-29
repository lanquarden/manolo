import {
	type Ctx,
	type PiRoamPrincipal,
	type WorkspaceId,
	forbidden,
	withAbortSignal,
	awaitWithContext,
} from "@earendil-works/pi-roam/v1";
import { Machines } from "@earendil-works/pi-roam/v1/environments";
import type { Command, Model } from "./contract.ts";
import { channels } from "./channels.ts";
import { projectDefaults } from "./dispatch.ts";
import type { PolicyVersion } from "./route-policy.ts";
import { matchesMachine, candidates, hints, summary, evidencePlan, type Probe, type Target } from "./route-plan.ts";
import { decide } from "./route-decision.ts";

type Context = Ctx<PiRoamPrincipal>;
type Prepare = Extract<Command, { op: "prepare" }>;
const allows = (entries: Record<string, string>, id: string) =>
	!Object.keys(entries).length || Object.hasOwn(entries, id);
export async function selectRoute(
	parent: Context,
	input: Prepare,
	current: PolicyVersion,
	reserved: string,
	catalog: (ctx: Context, workspace: string) => Promise<Model[]>,
	inspect: (ctx: Context, workspace: string, location: { machine: string; folder: string }, expectedRepo?:string) => Promise<Probe>,
	handoff = false,
	previousOrigin?: string,
) {
	const ctx = parent;
	const deadline = withAbortSignal(AbortSignal.timeout(25000), parent);
	const { policy, version } = current;
	const auto = input.workspace === "@auto";
	let hint: ReturnType<typeof hints>;
	try {
		hint = hints(auto || handoff ? input.brief : "");
	} catch (error) {
		throw forbidden((error as Error).message);
	}
	const projects = await awaitWithContext(channels(ctx), deadline);
	const named = projects.filter(p => !hint.project || p.name === hint.project || p.workspace === hint.project);
	if (hint.project && named.length !== 1) throw forbidden("Which private project should be used?");
	const matched = named.filter(p => auto || p.workspace === input.workspace);
	if (hint.model && input.model && hint.model !== input.model) throw forbidden("Which available model should be used?");
	if (hint.project && matched.length !== 1) throw forbidden("Which private project should be used?");
	const eligible = matched.filter(
		(p) => p.workspace !== reserved && p.task === "ready" && (!auto || allows(policy.projects, p.workspace)),
	);
	if (!eligible.length || eligible.length > 12) throw forbidden("Which private project should be used?");
	const rows: Target[] = [];
	let offered = false, machineMatched = false;
	for (const { workspace, name } of eligible) {
		deadline.abortSignal?.throwIfAborted();
		try {
			const defaults = await awaitWithContext(projectDefaults(ctx, workspace as WorkspaceId), deadline);
			if (defaults.location?.kind !== "folder") continue;
			const location = defaults.location.location;
			if (hint.machine) {
				const machines = await awaitWithContext(ctx.get(Machines, {workspace:workspace as WorkspaceId}), deadline);
				const watch = await machines.machines.watch(deadline);
				try {
					if (!matchesMachine(watch.value.rows, hint.machine, location.machine)) continue;
				} finally { await watch.stop(); }
			}
			machineMatched = true;
			const models = (await awaitWithContext(catalog(ctx, workspace), deadline)).filter((m) =>
				input.model || input.provider
					? m.model === input.model && m.provider === input.provider
					: (!hint.model || m.model === hint.model) && allows(policy.models, `${m.provider}/${m.model}`),
			);
			if (!models.length) continue;
			offered = true;
			const probe = await awaitWithContext(inspect(ctx, workspace, location, hint.repository ?? previousOrigin), deadline);
			if ((input.worktree ?? hint.worktree) && !probe.head) continue;
			for (const model of models) rows.push({ workspace, name, ...location, model, probe });
		} catch {
			/* Missing access, capability or fixed folder excludes this target. */
		}
	}
	if (deadline.abortSignal?.aborted) throw forbidden("Which private project should be checked first?");
	if (!rows.length)
		throw forbidden(
			hint.machine && !machineMatched
				? "Which available machine should be used?"
				: offered
					? hint.repository ? "Which private project has the requested GitHub origin on that machine?" : "Which accessible project folder should be used?"
					: "Which available model should be used?",
		);
	if (rows.length > 24) throw forbidden("Which model should be used? Narrow the routing policy to 24 choices.");
	// Normalize provider enumeration and directory ties before assigning decision indices.
	const key = (r:Target) => JSON.stringify([r.workspace,r.machine,r.model.provider,r.model.model]);
	rows.sort((a,b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
	const isolation = input.worktree ?? hint.worktree;
	let index = 0,
		worktree = isolation ?? false,
		reason = "Owner constraints resolved to one eligible route.";
	if (rows.length !== 1 || isolation === undefined || (!input.model && !hint.model && auto)) {
		// Equivalent model descriptions on the same fixed project have no distinct policy signal.
		// Use stable ordering only within that project; never break ties across destinations.
		const seen = new Set<string>();
		const indices:number[] = [];
		const options = candidates(current, rows).filter((option,i) => {
			const label = JSON.stringify([rows[i].workspace,option]);
			if (seen.has(label)) {
				if (hint.model) throw forbidden("Which provider offers the requested model?");
				return false;
			}
			seen.add(label);
			indices.push(i);
			return true;
		});
		if (new Set(options.map((o) => JSON.stringify(o))).size !== options.length)
			throw forbidden("Which route? Give similar targets distinct descriptions in Schedule.");
		try {
			const decision = await decide(ctx, (reserved || rows[0].workspace) as WorkspaceId, {
				prompt: policy.prompt,
				worktree: policy.worktree,
				goal: summary(input.brief) || "task",
				candidates: options,
			});
			index = indices[decision.index];
			worktree = isolation ?? decision.worktree;
			reason = decision.reason + (isolation === undefined ? "" : " Owner set isolation.");
		} catch (error) {
			if (error instanceof Error && error.message === "Should this task use a new isolated worktree?")
				throw forbidden(error.message);
			throw forbidden(
				rows.length === 1 && isolation === undefined
					? "Should this task use a new isolated worktree?"
					: new Set(rows.map((r) => r.workspace)).size > 1
						? "Which private project should be used?"
						: "Which available model should be used?",
			);
		}
	}
	const target = rows[index];
	if (!target) throw forbidden("Which route should be used?");
	if (worktree && !target.probe.head) throw forbidden("Which Git project should host the worktree?");
	if (!worktree && target.probe.dirty && isolation === undefined)
		throw forbidden("Local edits exist. Use an isolated worktree?");
	return { target, route: evidencePlan(version, input.brief, target.probe, worktree, reason) };
}
