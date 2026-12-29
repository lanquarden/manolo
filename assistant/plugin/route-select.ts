import {
	type Ctx,
	type PiRoamPrincipal,
	type WorkspaceId,
	forbidden,
	withAbortSignal,
	awaitWithContext,
} from "@earendil-works/pi-roam/v1";
import type { Command, Model } from "./contract.ts";
import { channels } from "./channels.ts";
import { projectDefaults } from "./dispatch.ts";
import type { PolicyVersion } from "./route-policy.ts";
import { candidates, hints, summary, evidencePlan, type Probe, type Target } from "./route-plan.ts";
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
	inspect: (ctx: Context, workspace: string, location: { machine: string; folder: string }) => Promise<Probe>,
) {
	const ctx = parent;
	const deadline = withAbortSignal(AbortSignal.timeout(25000), parent);
	const { policy, version } = current;
	const auto = input.workspace === "@auto";
	let hint: ReturnType<typeof hints>;
	try {
		hint = hints(auto ? input.brief : "");
	} catch (error) {
		throw forbidden((error as Error).message);
	}
	const projects = await awaitWithContext(channels(ctx), deadline);
	const matched = projects.filter((p) =>
		!auto ? p.workspace === input.workspace : !hint.project || p.name === hint.project || p.workspace === hint.project,
	);
	if (hint.project && matched.length !== 1) throw forbidden("Which private project should be used?");
	const eligible = matched.filter(
		(p) => p.workspace !== reserved && p.task === "ready" && (!auto || allows(policy.projects, p.workspace)),
	);
	if (!eligible.length || eligible.length > 12) throw forbidden("Which private project should be used?");
	const rows: Target[] = [];
	let offered = false;
	for (const { workspace, name } of eligible) {
		deadline.abortSignal?.throwIfAborted();
		try {
			const defaults = await awaitWithContext(projectDefaults(ctx, workspace as WorkspaceId), deadline);
			if (defaults.location?.kind !== "folder") continue;
			const location = defaults.location.location;
			if (hint.machine && hint.machine !== location.machine) continue;
			const models = (await awaitWithContext(catalog(ctx, workspace), deadline)).filter((m) =>
				input.model || input.provider
					? m.model === input.model && m.provider === input.provider
					: (!hint.model || m.model === hint.model) && allows(policy.models, `${m.provider}/${m.model}`),
			);
			if (!models.length) continue;
			offered = true;
			const probe = await awaitWithContext(inspect(ctx, workspace, location), deadline);
			if ((input.worktree ?? hint.worktree) && !probe.head) continue;
			for (const model of models) rows.push({ workspace, name, ...location, model, probe });
		} catch {
			/* Missing access, capability or fixed folder excludes this target. */
		}
	}
	if (deadline.abortSignal?.aborted) throw forbidden("Which private project should be checked first?");
	if (!rows.length)
		throw forbidden(
			hint.machine && !offered
				? "Which available machine should be used?"
				: offered
					? "Which accessible project folder should be used?"
					: "Which available model should be used?",
		);
	if (rows.length > 24) throw forbidden("Which model should be used? Narrow the routing policy to 24 choices.");
	const isolation = input.worktree ?? hint.worktree;
	let index = 0,
		worktree = isolation ?? false,
		reason = "Owner constraints resolved to one eligible route.";
	if (rows.length !== 1 || isolation === undefined || (!input.model && !hint.model && auto)) {
		const options = candidates(current, rows);
		if (new Set(options.map((o) => JSON.stringify(o))).size !== options.length)
			throw forbidden("Which route? Give similar targets distinct descriptions in Schedule.");
		try {
			const decision = await decide(ctx, (reserved || rows[0].workspace) as WorkspaceId, {
				prompt: policy.prompt,
				worktree: policy.worktree,
				goal: summary(input.brief) || "task",
				candidates: options,
			});
			index = decision.index;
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
