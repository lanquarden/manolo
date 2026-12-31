import {
	type Ctx,
	forbidden,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	SelectionList,
	type SelectionRow,
	sessionOf,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { callerKey, Gives, OwnerAccess, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ChannelRows } from "./channels.ts";
import { assistant } from "./plugin.ts";
import { usage } from "./usage-server.ts";

function check(ok: unknown): asserts ok {
	if (!ok) throw forbidden("Usage unavailable");
}

// Pin only directory facts, not transient run/attention summaries. A move,
// rename or loss of visibility invalidates the entire report, even counters.
function directory(rows: readonly SelectionRow[]) {
	return JSON.stringify(rows.map(({ row, kind, parent, name }) => [row, kind, parent, name]));
}

// Keep the signed caller's cumulative Selection followed through the scan.
// SessionAccess consults the server's agent index, never a worker or history.
export async function authorizedUsage(
	ctx: Ctx<PiRoamPrincipal>,
	admitted: PiRoamPrincipal,
	dir: string,
	scan = usage,
) {
	// Chord can share admission across two sign-ins of one person. Pin the
	// actual call's sign-in; the admission identifies only the person.
	const by = ctx.principal;
	check(by?.kind === "person" && by.signIn && admitted.kind === "person" && admitted.person === by.person);
	const { person, signIn } = by;
	const caller = callerKey(by);
	const owner = await ctx.get(OwnerAccess, { callerKey: caller });
	const signed = () =>
		ctx.principal?.kind === "person" &&
		ctx.principal.person === person &&
		ctx.principal.signIn === signIn &&
		!ctx.abortSignal?.aborted &&
		owner.state.value.kind === "live" &&
		owner.owner.value;
	check(signed());
	const selection = await ctx.get(SelectionList, {
		screen: assistant.id("directory"),
		selection: ChannelRows.name,
		workspace: PI_WORKSPACE,
	});
	let denied = false;
	const authority = await owner.owner.watch(ctx);
	authority.start(async (event) => {
		if (event.kind === "failed" || event.retired || !event.value) denied = true;
	});
	void authority.closed.then(() => {
		denied = true;
	});
	const followed = await selection.list.watch(ctx).catch(() => {
		void authority.stop();
		throw forbidden("Usage unavailable");
	});
	let pinned: string | undefined;
	followed.start(async (event) => {
		if (
			event.kind === "failed" ||
			event.retired ||
			(pinned !== undefined && (event.value.moreAfter || directory(event.value.rows) !== pinned))
		)
			denied = true;
	});
	void followed.closed.then(() => {
		denied = true;
	});
	try {
		while (selection.list.value.moreAfter) {
			check(!denied && signed() && selection.state.value.kind === "live");
			await selection.more(ctx);
		}
		const rows = selection.list.value.rows;
		pinned = directory(rows);
		const projects = new Map<string, () => boolean>();
		const privateProjects = new Set<string>();
		const sessions = new Map<string, () => boolean>();
		const scope = { grids: new Map<string, string>(), sessions: new Set<string>() };
		for (const row of rows) {
			if (row.kind !== Project.name && row.kind !== SessionWorkspace.name) continue;
			const workspace = row.row as WorkspaceId;
			const place = withTicks(await ctx.get(Workspace, { workspace }), "present");
			check(place && place.info.value.present);
			const info = place.info.value;
			const present = () =>
				place.state.value.kind === "live" &&
				place.granted.has("present") &&
				place.info.value === info &&
				info.workspace === workspace &&
				info.kind === row.kind &&
				info.parent === row.parent &&
				info.name === row.name;
			if (row.kind === SessionWorkspace.name) {
				const access = await ctx.get(SessionAccess, { session: sessionOf(workspace), callerKey: caller });
				const answer = access.answer.value;
				check(answer?.agentThing && answer.ticks.includes("read"));
				sessions.set(
					workspace,
					() =>
						present() &&
						(projects.get(row.parent)?.() ?? true) &&
						access.state.value.kind === "live" &&
						access.answer.value === answer &&
						answer.ticks.includes("read"),
				);
				if (info.private) scope.sessions.add(workspace);
			} else {
				const rights = await ctx.get(Gives, { workspace, callerKey: caller });
				const answers = rights.answers.value;
				projects.set(
					workspace,
					() => present() && rights.state.value.kind === "live" && rights.answers.value === answers,
				);
				if (!info.private) continue;
				privateProjects.add(workspace);
				if (!answers[workspace]?.ticks.includes("share")) continue;
				for (const [grid, grant] of Object.entries(answers)) {
					if (grant.depth !== 0 || grant.kind !== "manolo.kurowire.grid" || !grant.ticks.includes("edit"))
						continue;
					check(!scope.grids.has(grid));
					scope.grids.set(grid, workspace);
				}
			}
		}
		// Owner-specific Today tasks need no grid. Kurowire also checks grid and project identity.
		for (const row of rows) if (!privateProjects.has(row.parent)) scope.sessions.delete(row.row);
		function guard(session?: string) {
			// The scanner treats individual store errors as missing. Latch any
			// denial so it can never turn into a partial or empty success.
			check(!denied);
			denied = true;
			check(signed() && selection.state.value.kind === "live");
			const current = selection.list.value;
			check(!current.moreAfter && (current.rows === rows || directory(current.rows) === pinned));
			if (session !== undefined) check(sessions.get(session)?.());
			else {
				for (const live of projects.values()) check(live());
				for (const live of sessions.values()) check(live());
			}
			denied = false;
		}
		guard();
		const result = await scan(dir, person, rows, Date.now(), guard, scope);
		guard();
		return result;
	} finally {
		void followed.stop();
		void authority.stop();
	}
}
