import {
	checkValue,
	type Ctx,
	idOf,
	MovePreview,
	NO_THING,
	type PiRoamPrincipal,
	ShareList,
	ThingsList,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { SessionSummary, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import type { BoardView, Project as Group } from "./contract.ts";
import type { Ledger } from "./ledger.ts";
import { Feedback } from "./requests.ts";

type Context = Ctx<PiRoamPrincipal>;
async function ownerOnly(ctx: Context, workspace: WorkspaceId) {
	const list = await ctx.get(ShareList, { workspace, thing: NO_THING });
	const watch = await list.list.watch(ctx);
	try {
		return watch.value.rows.every((row) => row.owner);
	} finally {
		await watch.stop();
	}
}

// Native moves keep the session, location, tools and transcript. A durable intent
// bridges the two commits; a seen destination only finishes a matching intent.
export async function organize(
	ctx: Context,
	owner: string,
	main: BoardView["main"],
	general: string,
	ledger: Ledger,
	groups: Group[],
) {
	const parent = main.workspace as WorkspaceId,
		to = general as WorkspaceId;
	if (main.state !== "ready" || !to || parent === to) return;
	const source = withTicks(await ctx.get(Workspace, { workspace: parent }), "present", "move");
	const target = withTicks(await ctx.get(Workspace, { workspace: to }), "present", "move");
	if (!source || !target) return;
	const privateProjects = () =>
		[source, target].every((p) => {
			const info = p.info.value;
			return info.present && info.private && info.kind === Project.name;
		});
	if (!privateProjects() || !(await ownerOnly(ctx, to))) return;
	let remaining = 8;
	for (const project of groups) {
		if (project.workspace !== parent && project.workspace !== to) continue;
		for (const row of project.sessions) {
			if (row.session === main.session || row.busy || row.run !== "idle") continue;
			const task = ledger.find(owner, row.session);
			if (!task || task.workspace !== parent || task.status !== "sent") continue;
			const workspace = row.session as WorkspaceId;
			const own = withTicks(await ctx.get(Workspace, { workspace }), "present", "share");
			if (!own) continue;
			const child = (at: string) => {
				const info = own.info.value;
				return info.present && info.private && info.kind === SessionWorkspace.name && info.parent === at;
			};
			if (child(to)) {
				ledger.move(owner, workspace, parent, to, "finish");
				continue;
			}
			if (
				!child(parent) ||
				task.review !== "closed" ||
				task.lastReport?.kind !== "completed" ||
				task.feedback === "pending"
			)
				continue;
			const list = await ctx.get(ThingsList, { workspace, kind: Feedback.name, from: "here" });
			const boxes = await list.list.watch(ctx);
			try {
				if (boxes.value.rows.length !== 1) continue;
				const thing = idOf(Feedback, boxes.value.rows[0]);
				if (!thing) continue;
				const inbox = withTicks(await ctx.get(Feedback.contract, { workspace, thing }), "respondFeedback");
				if (!inbox || (await inbox.pending(ctx))) continue;
			} finally {
				await boxes.stop();
			}
			const preview = await ctx.get(MovePreview, { parent, workspace, to });
			try {
				const r = preview.report.value;
				if (
					r.things.length ||
					r.unseenThings ||
					r.parties.length ||
					r.unseenParties ||
					r.groupUses.roles ||
					r.groupUses.invites ||
					r.choices.length ||
					r.archivedLeftOut
				)
					continue;
			} finally {
				preview.release();
			}
			const activity = await own.activity.watch(ctx);
			try {
				const summary = activity.value.summary;
				if (checkValue(SessionSummary.schema, summary)) continue;
				const { run, busy } = summary as SessionSummary;
				if (
					busy ||
					run !== "idle" ||
					!child(parent) ||
					!privateProjects() ||
					!ledger.move(owner, workspace, parent, to, "reserve")
				)
					continue;
				await source.moveWorkspace({ workspace, to }, ctx);
				if (!child(to) || !privateProjects()) return;
				ledger.move(owner, workspace, parent, to, "finish");
				if (!--remaining) return;
			} finally {
				await activity.stop();
			}
		}
	}
}
