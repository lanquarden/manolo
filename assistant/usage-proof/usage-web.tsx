import { useAction, useHeld, useMe, PageConnection, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { useLayoutEffect, useEffectEvent, useState, useRef } from "react";
import { Report as ReportRpc, type UsageFailure } from "./contract.ts";
import s from "./usage.module.css";

const unavailable = "Usage unavailable. Try again.";
const failureText: Record<UsageFailure, string> = {
	directory_limit: "Usage unavailable: the visible workspace list exceeds the report limit.",
	scan_budget: "Usage unavailable: local accounting data exceeds the report scan limit.",
	busy: "Usage unavailable: another report is still running or finishing. Try again shortly.",
	deadline: "Usage unavailable: the report did not finish in time. Try again.",
	other: "Usage unavailable: the report could not be completed. Try again.",
};

const noRead = [] as const;
const fmt = (n: number) => n.toLocaleString("en-US");
const usd = (n: number | null) => (n === null ? "Unknown" : `$${n.toFixed(4)}`);

type Counts = {
	requests: number;
	meteredRecords: number;
	unmeteredRecords: number;
	tokens: number | null;
	componentRecords: number;
	totalOnlyRecords: number;
	input: number | null;
	output: number | null;
	cacheRead: number | null;
	cacheWrite: number | null;
	residualTokens: number | null;
	partialCacheRecords: number;
	servedModelRecords: number;
	providerChargeRecords: number;
	providerChargesUsd: number | null;
	providerChargeUnreportedRecords: number;
	estimateRecords: number;
	estimatesUsd: number | null;
};
type Group = Counts & { label: string };
type SevenDayReport = {
	schema: string;
	generatedAt: string;
	window: { days: number; startDay: string; endDay: string; startUtc: string; endExclusiveUtc: string };
	totals: Counts;
	byModel: Group[];
	byProject: Group[];
	byAgent: Group[];
	byDay: Group[];
	coverage: {
		visibleSessions: number;
		readSessions: number;
		missingSessions: number;
		incompatibleSessions: number;
		unreadableSessions: number;
		sessionsWithAcceptedCalls: number;
		earliestRecordAt: string | null;
		earliestBeforeReportingStart: boolean | null;
		recordsSupplied: number;
		malformedRecords: number;
		acceptedCalls: number;
		excluded: {
			outsideWindow: number;
			invalidOrFutureTimestamp: number;
			errors: number;
			aborted: number;
			deferred: number;
			otherStopReason: number;
			duplicateResponseId: number;
		};
		unmeteredRecords: number;
		componentRecords: number;
		totalOnlyRecords: number;
		partialCacheRecords: number;
		servedModelRecords: number;
		providerChargeRecords: number;
		providerChargeUnreportedRecords: number;
		estimateRecords: number;
		elapsedReports: number;
		elapsedMs: number | null;
	};
};

function parseReport(value: { json: string; html: string }): SevenDayReport | undefined {
	try {
		const parsed = JSON.parse(value.json) as SevenDayReport;
		if (
			parsed?.schema !== "owner-private-usage-7d/v1" ||
			typeof parsed.window?.startDay !== "string" ||
			typeof parsed.window?.endDay !== "string" ||
			!parsed.totals ||
			!Array.isArray(parsed.byModel) ||
			!Array.isArray(parsed.byProject) ||
			!Array.isArray(parsed.byAgent) ||
			!Array.isArray(parsed.byDay) ||
			!parsed.coverage?.excluded
		)
			return undefined;
		return parsed;
	} catch {
		return undefined;
	}
}

export function Usage() {
	const me = useMe();
	const connection = useRegistry(PageConnection);
	const owner = me?.kind === "person" && me.owner && connection === "connected" ? me.person : undefined;
	const hold = useHeld(ReportRpc, owner ? {} : undefined, noRead);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const read = useAction(held);
	const serial = useRef(0);
	const [response, set] = useState<{
		owner: typeof owner;
		held: typeof held;
		report?: SevenDayReport;
		failure?: string;
	}>();
	// The previous view must disappear in the render that loses access. A
	// pending action may still settle after this visit or after a newer read.
	const current = held && owner && response?.owner === owner && response.held === held ? response : undefined;
	const report = current?.report;
	async function refresh() {
		if (!held || !owner) return;
		const id = ++serial.current;
		set(undefined);
		const result = await read.overlap((ctx) => held.plain.report(ctx));
		if (serial.current !== id) return;
		const value = result.kind === "done" ? result.value : undefined;
		const parsed = value && "json" in value ? parseReport(value) : undefined;
		const failure = value && "failure" in value ? failureText[value.failure] : undefined;
		set({ owner, held, report: parsed, failure: parsed ? undefined : (failure ?? unavailable) });
	}
	const load = useEffectEvent(refresh);
	useLayoutEffect(() => {
		set(undefined);
		if (held && owner) void load();
		return () => {
			++serial.current;
		};
	}, [held, owner]);
	const failed =
		(me?.kind === "person" && !me.owner) ||
		hold.kind === "failed" ||
		hold.kind === "unavailable" ||
		current?.failure !== undefined;
	return (
		<div className={s.usage} data-usage="">
			<div className={s.line}>
				<div>
					<h1>Usage · last seven UTC days</h1>
					<small>Owner-only aggregate of currently visible local sessions. No prompts, transcript text or raw identifiers.</small>
				</div>
				<button disabled={read.pending || !held} onClick={refresh}>
					Refresh
				</button>
			</div>
			{failed && <p role="alert">{current?.failure ?? unavailable}</p>}
			{!failed && (!report || read.pending) && <p role="status">Reading local accounting metadata…</p>}
			{report && <SevenDayReportView report={report} />}
		</div>
	);
}

function charges(g: Counts) {
	return g.providerChargeRecords > 0 ? usd(g.providerChargesUsd) : "Unknown";
}
function estimates(g: Counts) {
	return g.estimateRecords > 0 ? usd(g.estimatesUsd) : "Not recorded";
}
function tokens(g: Counts) {
	if (g.requests === 0) return "—";
	if (g.tokens === null) return "Unknown";
	return `${fmt(g.tokens)}${g.unmeteredRecords > 0 ? ` + ${fmt(g.unmeteredRecords)} unknown` : ""}`;
}
function gaps(g: Counts) {
	const parts: string[] = [];
	if (g.unmeteredRecords > 0) parts.push(`${fmt(g.unmeteredRecords)} unmetered`);
	if (g.totalOnlyRecords > 0)
		parts.push(`${fmt(g.totalOnlyRecords)} total-only (${fmt(g.residualTokens ?? 0)} residual tokens)`);
	if (g.partialCacheRecords > 0) parts.push(`${fmt(g.partialCacheRecords)} missing cache fields`);
	if (g.requests > 0 && g.providerChargeRecords < g.requests)
		parts.push(`provider cost unknown for ${fmt(g.requests - g.providerChargeRecords)}`);
	return parts.length ? parts.join(" · ") : "No field gaps in this group";
}
function GroupTable({ title, label, groups }: { title: string; label: string; groups: Group[] }) {
	return (
		<section className={s.panel} aria-label={title} data-usage-group={title}>
			<h2>{title}</h2>
			{groups.length === 0 ? (
				<small>No answered calls recorded.</small>
			) : (
				<div className={s.scroll}>
					<table>
						<thead>
							<tr>
								<th scope="col">{label}</th>
								<th scope="col" className={s.num}>Answered calls</th>
								<th scope="col" className={s.num}>Known tokens</th>
								<th scope="col" className={s.num}>Provider charges · USD</th>
								<th scope="col" className={s.num}>Catalogue estimates · USD</th>
								<th scope="col">Coverage gaps</th>
							</tr>
						</thead>
						<tbody>
							{groups.map((group) => (
								<tr key={group.label}>
									<th scope="row">{group.label}</th>
									<td className={s.num}>
										{fmt(group.requests)}
										{group.unmeteredRecords > 0 ? ` (${fmt(group.unmeteredRecords)} unmetered)` : ""}
									</td>
									<td className={s.num}>{tokens(group)}</td>
									<td className={s.num}>{charges(group)}</td>
									<td className={s.num}>{estimates(group)}</td>
									<td className={s.notes}>{gaps(group)}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
		</section>
	);
}

function SevenDayReportView({ report }: { report: SevenDayReport }) {
	const { totals: t, window: w, coverage: c } = report;
	const earliest = c.earliestRecordAt
		? `${c.earliestRecordAt} (${c.earliestBeforeReportingStart ? "before" : "within"} reporting start)`
		: "No dated accounting record supplied";
	const excluded = c.excluded;
	return (
		<div data-usage-report="" className={s.usage}>
			<section className={s.panel} aria-label="Reporting window" data-usage-window="">
				<div className={s.line}>
					<h2>Reporting window · {w.startDay} to {w.endDay}</h2>
					<small>{w.days} inclusive UTC days · {w.startUtc} to {w.endExclusiveUtc} exclusive</small>
				</div>
				<small>Generated {report.generatedAt}. Earliest dated record supplied: {earliest}.</small>
			</section>
			<div className={s.tiles}>
				<div>
					<small>Answered calls</small>
					<strong>{fmt(t.requests)}</strong>
					<small>{fmt(t.unmeteredRecords)} unmetered · {fmt(t.requests - t.providerChargeRecords)} without provider charges</small>
				</div>
				<div>
					<small>Known tokens</small>
					<strong>{t.tokens === null ? "Unknown" : fmt(t.tokens)}</strong>
					<small>{fmt(t.componentRecords)} component-recorded · {fmt(t.totalOnlyRecords)} total-only · {fmt(t.residualTokens ?? 0)} residual tokens</small>
				</div>
				<div>
					<small>Recorded provider charges · USD</small>
					<strong>{charges(t)}</strong>
					<small>{fmt(t.providerChargeRecords)} provider-billed calls · measured only when reported</small>
				</div>
				<div>
					<small>Catalogue estimates · not spend</small>
					<strong>{estimates(t)}</strong>
					<small>{fmt(t.estimateRecords)} estimated calls · never added to provider charges</small>
				</div>
			</div>
			<section className={s.panel} aria-label="Coverage and missing fields" data-usage-coverage="">
				<h2>Coverage and gaps</h2>
				<small>
					Sessions: {fmt(c.visibleSessions)} visible · {fmt(c.readSessions)} read · {fmt(c.missingSessions)} missing ·{" "}
					{fmt(c.incompatibleSessions)} incompatible · {fmt(c.unreadableSessions)} unreadable ·{" "}
					{fmt(c.sessionsWithAcceptedCalls)} contributed answered calls.
				</small>
				<small>
					Records supplied: {fmt(c.recordsSupplied)} · accepted: {fmt(c.acceptedCalls)} · malformed:{" "}
					{fmt(c.malformedRecords)}. Excluded: {fmt(excluded.outsideWindow)} outside window ·{" "}
					{fmt(excluded.invalidOrFutureTimestamp)} invalid/future timestamp · {fmt(excluded.errors)} error ·{" "}
					{fmt(excluded.aborted)} aborted · {fmt(excluded.deferred)} deferred · {fmt(excluded.otherStopReason)} other
					non-final · {fmt(excluded.duplicateResponseId)} duplicate replay.
				</small>
				<small>
					Fields: {fmt(c.unmeteredRecords)} unmetered · {fmt(c.componentRecords)} component-recorded ·{" "}
					{fmt(c.totalOnlyRecords)} total-only · {fmt(c.partialCacheRecords)} missing cache fields ·{" "}
					{fmt(c.servedModelRecords)} served-model IDs recorded · provider charges unknown for{" "}
					{fmt(c.providerChargeUnreportedRecords)} accepted calls · {fmt(c.estimateRecords)} catalogue estimates.
				</small>
				<small>
					Archived, deleted, remote, inaccessible or incompatible stores may be missing. Unknown is not zero. These
					are answered local model calls, not an invoice or proof of delivery, acceptance or outcome.
				</small>
			</section>
			<GroupTable title="By model" label="Provider / served or requested model" groups={report.byModel} />
			<GroupTable title="By project" label="Safe project label" groups={report.byProject} />
			<GroupTable title="By agent, where recorded" label="Safe agent label" groups={report.byAgent} />
			<GroupTable title="By UTC day" label="UTC date" groups={report.byDay} />
		</div>
	);
}
