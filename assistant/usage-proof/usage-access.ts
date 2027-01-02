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
import { usageSelection } from "./usage-directory.ts";
import { MAX_DIRECTORY, type usageReport, withUsageReportReader } from "./usage-server.ts";
import { buildSevenDayReport, renderReportHtml } from "./usage-report.ts";

function check(ok: unknown): asserts ok {
	if (!ok) throw forbidden("Usage unavailable");
}

// Pin only directory facts, not transient run/attention summaries. A move,
// rename or loss of visibility invalidates the entire report, even counters.
function directory(rows: readonly SelectionRow[]) {
	return JSON.stringify(rows.map(({ row, kind, parent, name }) => [row, kind, parent, name]));
}

type AuthorizedScan<Result> = (
	dir: string,
	owner: string,
	directory: readonly SelectionRow[],
	now?: number,
	beforeScan?: (session?: string) => void,
	scope?: { grids: ReadonlyMap<string, string>; sessions: ReadonlySet<string> },
	reader?: string | URL,
	signal?: AbortSignal,
) => Promise<Result>;

async function withinDeadline<T>(
	ctx: Ctx<PiRoamPrincipal>,
	admitted: PiRoamPrincipal,
	dir: string,
	scan: AuthorizedScan<T>,
) {
	const limit = new AbortController();
	const signal = ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, limit.signal]) : limit.signal;
	const until = performance.now() + 15_000;
	const timer = setTimeout(() => limit.abort(), 15_000);
	try {
		return await discover(ctx, admitted, dir, scan, signal, until);
	} finally {
		clearTimeout(timer);
	}
}

// Keep the signed caller's cumulative Selection followed through the scan.
// SessionAccess consults the server's agent index, never a worker or history.
/** Run the bounded accounting-only reader under the live signed-owner discovery and held guards. */
export async function authorizedUsageReport(
	ctx: Ctx<PiRoamPrincipal>,
	admitted: PiRoamPrincipal,
	dir: string,
	scan?: typeof usageReport,
) {
	return withUsageReportReader((reader) => withinDeadline(ctx, admitted, dir, scan ?? reader));
}

/** Issue the aggregate-only seven-day view for the same live signed-owner scope. */
export async function authorizedUsageReportDocument(
	ctx: Ctx<PiRoamPrincipal>,
	admitted: PiRoamPrincipal,
	dir: string,
) {
	const raw = await authorizedUsageReport(ctx, admitted, dir);
	// Raw accounting metadata stays in this server scope; only aggregate strings leave.
	const report = await buildSevenDayReport({
		host: {
			readAuthorizedUsageMetadata: async () => ({ records: raw.records, coverage: raw.coverage }),
		},
		now: raw.now,
	});
	return { json: JSON.stringify(report), html: renderReportHtml(report) };
}

async function discover<T>(
	ctx: Ctx<PiRoamPrincipal>,
	admitted: PiRoamPrincipal,
	dir: string,
	scan: AuthorizedScan<T>,
	signal: AbortSignal,
	until: number,
): Promise<T> {
	// Await each acquisition, not an orphaned discovery loop. Settling the
	// handler releases Chord's pending gets. Stop a late watch explicitly.
	const inTime = () => !signal.aborted && performance.now() < until;
	async function wait<T>(operation: Promise<T>, late?: (value: T) => void) {
		let cancel!: () => void;
		const ended = new Promise<never>((_, reject) => {
			cancel = () => reject(forbidden("Usage unavailable"));
			signal.addEventListener("abort", cancel, { once: true });
			if (signal.aborted) cancel();
		});
		try {
			return await Promise.race([operation, ended]);
		} catch (error) {
			if (late) void operation.then(late, () => {});
			throw error;
		} finally {
			signal.removeEventListener("abort", cancel);
		}
	}
	check(inTime());
	// Chord can share admission across two sign-ins of one person. Pin the
	// actual call's sign-in; the admission identifies only the person.
	const by = ctx.principal;
	check(by?.kind === "person" && by.signIn && admitted.kind === "person" && admitted.person === by.person);
	const { person, signIn } = by;
	const caller = callerKey(by);
	const owner = await wait(ctx.get(OwnerAccess, { callerKey: caller }));
	const signed = () =>
		inTime() &&
		ctx.principal?.kind === "person" &&
		ctx.principal.person === person &&
		ctx.principal.signIn === signIn &&
		!ctx.abortSignal?.aborted &&
		owner.state.value.kind === "live" &&
		owner.owner.value;
	check(signed());
	const selection = await wait(ctx.get(SelectionList, {
		...usageSelection,
		workspace: PI_WORKSPACE,
	}));
	check(signed());
	let denied = false;
	const authority = await wait(owner.owner.watch(ctx), (watch) => void watch.stop());
	authority.start(async (event) => {
		if (event.kind === "failed" || event.retired || !event.value) denied = true;
	});
	void authority.closed.then(() => {
		denied = true;
	});
	const followed = await wait(selection.list.watch(ctx), (watch) => void watch.stop()).catch(() => {
		void authority.stop();
		throw forbidden("Usage unavailable");
	});
	let pinned: string | undefined;
	followed.start(async (event) => {
		if (
			event.kind === "failed" ||
			event.retired ||
			event.value.rows.length > MAX_DIRECTORY ||
			(pinned !== undefined && (event.value.moreAfter || directory(event.value.rows) !== pinned))
		)
			denied = true;
	});
	void followed.closed.then(() => {
		denied = true;
	});
	try {
		let previous = -1;
		for (;;) {
			check(!denied && signed() && selection.state.value.kind === "live");
			const { rows, moreAfter } = selection.list.value;
			check(rows.length <= MAX_DIRECTORY && rows.length > previous);
			if (!moreAfter) break;
			check(rows.length < MAX_DIRECTORY);
			previous = rows.length;
			await wait(selection.more(ctx));
		}
		const rows = selection.list.value.rows;
		pinned = directory(rows);
		const projects = new Map<string, () => boolean>();
		const privateProjects = new Set<string>();
		const sessions = new Map<string, () => boolean>();
		const scope = { grids: new Map<string, string>(), sessions: new Set<string>() };
		for (const row of rows) {
			check(!denied && signed());
			if (row.kind !== Project.name && row.kind !== SessionWorkspace.name) continue;
			const workspace = row.row as WorkspaceId;
			const place = withTicks(await wait(ctx.get(Workspace, { workspace })), "present");
			check(place && place.info.value.present);
			check(!denied && signed());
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
				const access = await wait(ctx.get(SessionAccess, { session: sessionOf(workspace), callerKey: caller }));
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
				const rights = await wait(ctx.get(Gives, { workspace, callerKey: caller }));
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
			check(current.rows.length <= MAX_DIRECTORY && !current.moreAfter && (current.rows === rows || directory(current.rows) === pinned));
			if (session !== undefined) check(sessions.get(session)?.());
			else {
				for (const live of projects.values()) check(live());
				for (const live of sessions.values()) check(live());
			}
			denied = false;
		}
		guard();
		const result = await wait(scan(dir, person, rows, Date.now(), guard, scope, undefined, signal));
		guard();
		return result;
	} finally {
		void followed.stop();
		void authority.stop();
	}
}
