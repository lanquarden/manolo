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
import type { UsageDocument, UsageFailure } from "./contract.ts";
import { usageSelection } from "./usage-directory.ts";
import { MAX_DIRECTORY, readerBusy, scanBudget, type usageReport, type UsageReportScan, withUsageReportReader } from "./usage-server.ts";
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

type Complete<Raw, Result> = (raw: Raw) => Result | Promise<Result>;
type Diagnose<Result> = (code: UsageFailure) => Result;

async function withinDeadline<Raw, Result>(
	ctx: Ctx<PiRoamPrincipal>,
	admitted: PiRoamPrincipal,
	dir: string,
	scan: AuthorizedScan<Raw>,
	complete: Complete<Raw, Result>,
	diagnose?: Diagnose<Result>,
) {
	const limit = new AbortController();
	const signal = ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, limit.signal]) : limit.signal;
	const until = performance.now() + 15_000;
	const timer = setTimeout(() => limit.abort(), 15_000);
	try {
		return await discover(ctx, admitted, dir, scan, signal, until, complete, diagnose);
	} finally {
		clearTimeout(timer);
	}
}

function signedCaller(ctx: Ctx<PiRoamPrincipal>, admitted: PiRoamPrincipal) {
	// Chord can share admission across sign-ins. Pin this call's sign-in.
	const by = ctx.principal;
	check(by?.kind === "person" && by.signIn && admitted.kind === "person" && admitted.person === by.person);
	const { person, signIn } = by;
	return {
		person,
		caller: callerKey(by),
		current: () =>
			ctx.principal?.kind === "person" && ctx.principal.person === person && ctx.principal.signIn === signIn &&
			!ctx.abortSignal?.aborted,
	};
}

/** Run the bounded accounting-only reader under the live signed-owner discovery and held guards. */
export async function authorizedUsageReport(
	ctx: Ctx<PiRoamPrincipal>,
	admitted: PiRoamPrincipal,
	dir: string,
	scan?: typeof usageReport,
) {
	return withUsageReportReader((reader) => withinDeadline(ctx, admitted, dir, scan ?? reader, (raw) => raw));
}

/** Return only an aggregate or a fixed diagnosis under live signed-owner authority. */
export async function authorizedUsageReportDocument(
	ctx: Ctx<PiRoamPrincipal>,
	admitted: PiRoamPrincipal,
	dir: string,
): Promise<UsageDocument> {
	try {
		try {
			return await withUsageReportReader((reader) => withinDeadline<UsageReportScan, UsageDocument>(
				ctx, admitted, dir, reader, async (raw) => {
					const report = await buildSevenDayReport({
						host: { readAuthorizedUsageMetadata: async () => ({ records: raw.records, coverage: raw.coverage }) },
						now: raw.now,
					});
					return { json: JSON.stringify(report), html: renderReportHtml(report) };
				}, (failure) => ({ failure }),
			));
		} catch (error) {
			if (error !== readerBusy) throw error;
			// Busy is decided before discovery. Recheck only this call's live
			// owner grant; never queue or start a parallel scan/discovery.
			const { caller, current } = signedCaller(ctx, admitted);
			check(current());
			const deadline = AbortSignal.timeout(15_000);
			const signal = ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, deadline]) : deadline;
			const owner = await waitForUsage(ctx.get(OwnerAccess, { callerKey: caller }), signal);
			check(current() && !signal.aborted && owner.state.value.kind === "live" && owner.owner.value);
			return { failure: "busy" };
		}
	} catch {
		// No classification (or underlying error) on denial or uncertain access.
		throw forbidden("Usage unavailable");
	}
}

// Settling the handler releases Chord's pending gets. Stop a late watch explicitly.
async function waitForUsage<T>(operation: Promise<T>, signal: AbortSignal, late?: (value: T) => void) {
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

async function discover<Raw, Result>(
	ctx: Ctx<PiRoamPrincipal>,
	admitted: PiRoamPrincipal,
	dir: string,
	scan: AuthorizedScan<Raw>,
	signal: AbortSignal,
	until: number,
	complete: Complete<Raw, Result>,
	diagnose?: Diagnose<Result>,
): Promise<Result> {
	const inTime = () => !signal.aborted && performance.now() < until;
	const wait = <T>(operation: Promise<T>, late?: (value: T) => void) => waitForUsage(operation, signal, late);
	check(inTime());
	const { person, caller, current } = signedCaller(ctx, admitted);
	const owner = await wait(ctx.get(OwnerAccess, { callerKey: caller }));
	const stillOwner = () => current() && owner.state.value.kind === "live" && owner.owner.value;
	const signed = () => inTime() && stillOwner();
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
	let exceeded = false;
	followed.start(async (event) => {
		if (event.kind === "failed" || event.retired) denied = true;
		else {
			if (event.value.rows.length > MAX_DIRECTORY) exceeded = true;
			if (pinned !== undefined && (event.value.moreAfter || directory(event.value.rows) !== pinned)) denied = true;
		}
	});
	void followed.closed.then(() => {
		denied = true;
	});
	try {
		let previous = -1;
		for (;;) {
			check(!denied && signed() && selection.state.value.kind === "live");
			const { rows, moreAfter } = selection.list.value;
			if (rows.length > MAX_DIRECTORY || (rows.length === MAX_DIRECTORY && moreAfter)) {
				if (diagnose && !denied && signed() && selection.state.value.kind === "live")
					return diagnose("directory_limit");
				check(false);
			}
			check(!exceeded && rows.length > previous);
			if (!moreAfter) break;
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
			check(!denied && !exceeded && signed());
			if (row.kind !== Project.name && row.kind !== SessionWorkspace.name) continue;
			const workspace = row.row as WorkspaceId;
			const place = withTicks(await wait(ctx.get(Workspace, { workspace })), "present");
			check(place && place.info.value.present);
			check(!denied && !exceeded && signed());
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
		function guard(session?: string, requireTime = true) {
			// The scanner treats individual store errors as missing. Latch any
			// denial so it can never turn into a partial or empty success.
			check(!requireTime || inTime());
			check(!denied && !exceeded);
			denied = true;
			check(stillOwner() && selection.state.value.kind === "live");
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
		try {
			const raw = await wait(scan(dir, person, rows, Date.now(), guard, scope, undefined, signal));
			guard();
			const result = await wait(Promise.resolve(complete(raw)));
			guard();
			return result;
		} catch (error) {
			if (!diagnose) throw error;
			// Ignore the report's own deadline here, not caller cancellation or
			// any lost/changed authorization. Never issue a diagnosis on stale holds.
			guard(undefined, false);
			return diagnose(!inTime() ? "deadline" : error === scanBudget ? "scan_budget" : "other");
		}
	} finally {
		void followed.stop();
		void authority.stop();
	}
}
