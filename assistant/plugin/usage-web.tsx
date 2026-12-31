import { useAction, useHeld, useMe, PageConnection, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { useLayoutEffect, useEffectEvent, useState, useRef, useMemo } from "react";
import { Dashboard, type UsageSnapshot } from "./contract.ts";
import { type empty, dayOf, DAY, rank, report, type Row } from "./usage.ts";
import { compareUsage, dimensions, queryUsage, type Dimension, type Filters } from "./usage-query.ts";
import s from "./usage.module.css";

const noRead = [] as const;
const fmt = (n: number) => n.toLocaleString("en-US");
const money = (n: number) => (n && n < 0.01 ? "< $0.01" : `$${n.toFixed(2)}`);
const short = (n: number) => n.toLocaleString("en-US", { notation: "compact" });
const shift = (end: string, days: number) => dayOf(Date.parse(end) - (days - 1) * DAY);
const share = (n: number, total: number) => (total ? (n / total) * 100 : 0);

export function Usage() {
	const me = useMe();
	const connection = useRegistry(PageConnection);
	const owner = me?.kind === "person" && me.owner && connection === "connected" ? me.person : undefined;
	const hold = useHeld(Dashboard, owner ? {} : undefined, noRead);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const read = useAction(held);
	const serial = useRef(0);
	const [response, set] = useState<{ owner: typeof owner; held: typeof held; snapshot?: UsageSnapshot }>();
	// The previous view must disappear in the render that loses access. A
	// pending action may still settle after this visit or after a newer read.
	const current = held && owner && response?.owner === owner && response.held === held ? response : undefined;
	const snapshot = current?.snapshot;
	async function refresh() {
		if (!held || !owner) return;
		const id = ++serial.current;
		set(undefined);
		const result = await read.overlap((ctx) => held.plain.usage(ctx));
		if (serial.current === id) set({ owner, held, snapshot: result.kind === "done" ? result.value : undefined });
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
		!!(current && !snapshot);
	return (
		<div className={s.usage} data-usage="">
			<div className={s.line}>
				<h1>Usage</h1>
				<button disabled={read.pending || !held} onClick={refresh}>
					Refresh
				</button>
			</div>
			{failed && <p role="alert">Usage unavailable. Check owner access and try again.</p>}
			{!failed && (!snapshot || read.pending) && <p role="status">Reading local sessions…</p>}
			{snapshot && <Breakdown snapshot={snapshot} />}
		</div>
	);
}

function Breakdown({ snapshot }: { snapshot: UsageSnapshot }) {
	const today = dayOf(Date.now()),
		earliest = shift(today, 90);
	const [start, from] = useState(shift(today, 30));
	const [end, to] = useState(today);
	const [selected, select] = useState<string>();
	const valid = start.length === 10 && end.length === 10 && start >= earliest && start <= end && end <= today;
	const { totals: t, days, projects, rows } = report(snapshot, start, end);
	const peak = Math.max(0, ...days.values());
	const dates = valid
		? Array.from({ length: 1 + (Date.parse(end) - Date.parse(start)) / DAY }, (_, i) =>
				dayOf(Date.parse(start) + DAY * i),
			)
		: [];
	const active = projects.find((p) => p.first.workspace === selected) ?? projects[0];
	return (
		<>
			<div className={s.filters}>
				{[7, 30, 90].map((n) => (
					<button
						key={n}
						aria-pressed={end === today && start === shift(today, n)}
						onClick={() => {
							from(shift(today, n));
							to(today);
						}}
					>
						{n} days
					</button>
				))}
				<label>
					From · UTC
					<input type="date" min={earliest} max={today} value={start} onChange={(e) => from(e.target.value)} />
				</label>
				<label>
					Through · UTC
					<input type="date" min={earliest} max={today} value={end} onChange={(e) => to(e.target.value)} />
				</label>
			</div>
			<small>
				Partial coverage · {snapshot.sessions - snapshot.missing}/{snapshot.sessions} visible sessions readable ·
				last 90 days: {snapshot.unmetered} responses without counts, {snapshot.skipped} excluded entries
				(unfinished, duplicate or invalid). Archived sessions are unavailable. Other inaccessible or remote history
				may be missing. Home-visible usage, not personal spend. Actual spend and provider quota are unavailable.
			</small>
			<small>
				90-day coverage · Errors {snapshot.errors ?? "—"} · Aborted {snapshot.aborted ?? "—"} · Deferred{" "}
				{snapshot.deferred ?? "—"} · Compactions {snapshot.compactions ?? "—"} · Duplicates{" "}
				{snapshot.duplicates ?? "—"}. Missing counts are not zero.
			</small>
			<small data-usage-attempts="">
				{snapshot.attemptCoverage ? <>
					90-day attempt evidence · {snapshot.attemptCoverage.sessions}/{snapshot.sessions} sessions · {fmt(snapshot.attemptCoverage.attempts)} recorded attempts · {fmt(snapshot.attemptCoverage.generations)} linked generations · {fmt(snapshot.attemptCoverage.repeatedAttempts)} repeats · {fmt(snapshot.attemptCoverage.unlinkedAttempts)} unlinked.
				</> : "Attempt evidence unavailable."} These are not network retry counts. Active time is unknown.
			</small>
			{!valid ? (
				<p role="alert">Choose an ordered range within the last 90 days.</p>
			) : !t.requests ? (
				<p>No recorded responses in this range.</p>
			) : (
				<>
					<div className={s.tiles}>
						<div>
							<small>Recorded tokens</small>
							<strong>{t.tokens ? fmt(t.tokens) : "—"}</strong>
						</div>
						<div>
							<small>Answered requests</small>
							<strong>{fmt(t.requests)}</strong>
						</div>
						{t.estimates > 0 && (
							<div>
								<small>Estimated · {t.estimates} requests</small>
								<strong>{money(t.estimated)}</strong>
							</div>
						)}
						{t.bills > 0 && (
							<div>
								<small>Provider billed · {t.bills} requests</small>
								<strong>{money(t.billed)}</strong>
							</div>
						)}
					</div>
					<small>
						<Components c={t} /> · {t.requests - t.estimates - t.bills} unpriced
					</small>
					<div className={s.panel}>
						<div className={s.line}>
							<h2>Daily tokens</h2>
							<small>Peak {fmt(peak)}</small>
						</div>
						<div className={s.chart}>
							{dates.map((day) => {
								const n = days.get(day) ?? 0;
								const label = `${day}: ${fmt(n)} recorded tokens`;
								return (
									<button
										key={day}
										title={label}
										aria-label={`Filter to ${label}`}
										onClick={() => {
											from(day);
											to(day);
										}}
									>
										<i style={{ height: `${share(n, peak)}%` }} />
									</button>
								);
							})}
						</div>
						<div className={s.line}>
							<small>{start}</small>
							<small>{end}</small>
						</div>
					</div>
					<Explorer snapshot={snapshot} start={start} end={end} earliest={earliest} />
					<div className={s.panel} data-model-ranking="">
						<h2>Models across all projects</h2>
						<small>
							{fmt(t.reported)} of {fmt(t.requests)} responses specify the served model. Otherwise the recorded
							model ID may be an alias.
						</small>
						<List rows={rows} models overview />
					</div>
					<div className={s.columns}>
						<div className={s.panel}>
							<h2>Projects</h2>
							<small>Share of recorded tokens</small>
							{projects.map((p) => {
								const pct = share(p.counts.tokens, t.tokens);
								return (
									<button
										key={p.first.workspace}
										className={s.project}
										aria-pressed={p === active}
										onClick={() => select(p.first.workspace)}
									>
										<div className={s.line}>
											<b>
												{p.first.project}
												{projects.some((other) => other !== p && other.first.project === p.first.project) &&
													` · ${p.first.workspace.slice(-8)}`}
											</b>
											<span>
												{short(p.counts.tokens)} · {t.tokens ? `${pct.toFixed(1)}%` : "—"}
											</span>
										</div>
										<div className={s.track}>
											<i style={{ width: `${pct}%` }} />
										</div>
									</button>
								);
							})}
						</div>
						{active && (
							<div className={s.panel} aria-live="polite">
								<h2>{active.first.project}</h2>
								<small>
									{active.first.workspace.slice(-8)} · {fmt(active.counts.tokens)} tokens ·{" "}
									{fmt(active.counts.requests)} requests
								</small>
								<List rows={active.rows} models />
								<List rows={active.rows} />
							</div>
						)}
					</div>
				</>
			)}
		</>
	);
}
function Components({ c }: { c: ReturnType<typeof empty> }) {
	const parts = c.input + c.output + c.cacheRead + c.cacheWrite;
	if (!parts) return <>Token breakdown unavailable</>;
	const cache = (n: number) => (!n && c.partialCache ? "—" : fmt(n));
	return (
		<>
			Input {fmt(c.input)} · Output {fmt(c.output)} · Cache read {cache(c.cacheRead)} · Cache write{" "}
			{cache(c.cacheWrite)}
			{c.partialCache || c.tokens !== parts ? " · Partial breakdown" : ""}
		</>
	);
}
function List({ rows, models = false, overview = false }: { rows: Row[]; models?: boolean; overview?: boolean }) {
	const total = rows.reduce((sum, r) => sum + r.tokens, 0);
	return (
		<>
			{!overview && <h3>{models ? "Models" : "Tasks & sessions"}</h3>}
			{rank(rows, (r) => (models ? r.model : r.session)).map(({ first, counts: c, rows: members }) => (
				<details key={models ? first.model : first.session}>
					<summary>
						{models ? first.model : `Session · ${first.session.slice(-8)}`} — {fmt(c.tokens)} tokens
						{models && total > 0 && ` · ${share(c.tokens, total).toFixed(1)}%`}
						{models && c.reported !== c.requests && (
							<small>{c.reported ? " · includes fallback IDs" : " · recorded ID"}</small>
						)}
						{overview && (
							<span className={s.track}>
								<i style={{ width: `${share(c.tokens, total)}%` }} />
							</span>
						)}
					</summary>

					<small>
						{!models && `${first.session} · `}
						{fmt(c.requests)} requests · <Components c={c} />
						{c.estimates > 0 && ` · ${money(c.estimated)} est.`}
						{c.bills > 0 && ` · ${money(c.billed)} billed`} · {c.requests - c.estimates - c.bills} unpriced
					</small>
					{!models && <List rows={members} models />}
				</details>
			))}
		</>
	);
}

const labels: Record<Dimension, string> = {
	workspace: "Project",
	session: "Session",
	provider: "Provider",
	requested: "Requested model",
	served: "Served model",
	effort: "Provider effort",
	requestedEffort: "Requested effort",
	assignment: "Today session assignment",
	assignmentSource: "Today assignment source",
	initiative: "Initiative",
	grid: "Grid",
	sector: "Sector",
	agent: "Agent",
	task: "Task",
	trigger: "Trigger",
	activity: "Activity",
	deliverable: "Deliverable",
	outcome: "Verified outcome",
};
type Counts = ReturnType<typeof empty>;
function Figures({ counts: c }: { counts: Counts }) {
	if (!c.requests) return <>No matching records</>;
	return (
		<>
			{fmt(c.requests)} answered · {c.tokens ? `${fmt(c.tokens)} tokens` : "Tokens unavailable"}
			{c.bills > 0 && ` · ${money(c.billed)} billed (${fmt(c.bills)})`}
			{c.estimates > 0 && ` · ${money(c.estimated)} est. (${fmt(c.estimates)})`}
			{` · ${fmt(c.requests - c.bills - c.estimates)} unpriced`}
		</>
	);
}
function Explorer({
	snapshot,
	start,
	end,
	earliest,
}: {
	snapshot: UsageSnapshot;
	start: string;
	end: string;
	earliest: string;
}) {
	const [groupBy, group] = useState<Dimension>("requested");
	const [filters, filter] = useState<Filters>({});
	const [compare, toggle] = useState(false);
	const [limit, show] = useState(10);
	const selection = useMemo(
		() => queryUsage(snapshot, { start, end, groupBy, filters }),
		[snapshot, start, end, groupBy, filters],
	);
	const { groups, totals, rows } = selection;
	const previous = dayOf(Date.parse(start) - DAY);
	const since = shift(previous, 1 + (Date.parse(end) - Date.parse(start)) / DAY);
	const possible = since >= earliest;
	const comparison = useMemo(
		() =>
			compare && possible
				? compareUsage(snapshot, {
						baseline: { start: since, end: previous },
						current: { start, end },
						groupBy,
						filters,
					})
				: undefined,
		[snapshot, start, end, since, previous, groupBy, filters, compare, possible],
	);
	const projects = useMemo(() => new Map(snapshot.rows.map((row) => [row.workspace, row.project])), [snapshot]);
	function display(key: Dimension, value: string) {
		if (value === "Unknown") return value;
		if (key === "workspace") return `${projects.get(value) ?? "Unattributed"} · ${value.slice(-8)}`;
		return value;
	}
	function choose(key: Dimension, value?: string) {
		const next = { ...filters };
		if (value === undefined) delete next[key];
		else next[key] = value;
		filter(next);
		show(10);
	}
	const selected = dimensions.filter((key) => filters[key] !== undefined);
	const evidence = rows.reduce(
		(sum, row) => {
			sum.reasoning += row.reasoning ?? 0;
			if (row.effort && row.effort !== "Unknown") sum.effort += row.requests;
			if (row.requestedEffort && row.requestedEffort !== "Unknown") sum.requestedEffort += row.requests;
			if (row.outcome && row.outcome !== "Unknown") sum.outcomes += row.requests;
			sum.reports += row.reasoningReports ?? 0;
			sum.ms += row.elapsedMs ?? 0;
			sum.timed += row.elapsedReports ?? 0;
			return sum;
		},
		{ reasoning: 0, reports: 0, ms: 0, timed: 0, effort: 0, requestedEffort: 0, outcomes: 0 },
	);
	return (
		<section className={`${s.panel} ${s.explorer}`} aria-label="Usage and outcomes" data-usage-explorer="">
			<div className={s.line}>
				<h2>Explore usage &amp; outcomes</h2>
				<button
					disabled={!selected.length}
					onClick={() => {
						filter({});
						show(10);
					}}
				>
					Clear filters
				</button>
			</div>
			<small>
				Choose a row to filter, then group by another field. Filters apply here only. Unknown means the records
				don’t establish a value. Outcome counts are model calls, not distinct results. Filter by provider to
				distinguish shared model IDs. Requested effort is not proof of provider effort.
			</small>
			<small>
				Today assignments describe the session, not the cause of later calls. Task receipts are deliverables,
				not proof of success. Historical sectors, initiatives and verified outcomes have no linked source yet.
				Refresh to reflect moves or archives.
			</small>
			<div className={s.filters}>
				<label>
					Group by
					<select
						value={groupBy}
						onChange={(event) => {
							group(event.target.value as Dimension);
							show(10);
						}}
					>
						{dimensions.map((key) => (
							<option key={key} value={key}>
								{labels[key]}
							</option>
						))}
					</select>
				</label>
				<button aria-pressed={!!comparison} disabled={!possible} onClick={() => toggle(!compare)}>
					Compare previous period
				</button>
			</div>
			{!possible && <small>Choose a shorter range with an equal preceding period inside the 90-day window.</small>}
			{selected.length > 0 && (
				<div className={s.filters}>
					{selected.map((key) => {
						const text = `${labels[key]}: ${display(key, filters[key]!)}`;
						return (
							<button key={key} aria-label={`Remove ${text}`} onClick={() => choose(key)}>
								{text} ×
							</button>
						);
					})}
				</div>
			)}
			<div role="status" data-usage-selection="">
				{totals.requests ? (
					<Figures counts={totals} />
				) : (
					"No matching responses. Remove a filter or change the dates."
				)}
			</div>
			{!!totals.requests && (
				<small>
					Calls reporting a served model: {fmt(totals.reported)} of {fmt(totals.requests)} calls · Provider effort:{" "}
					{fmt(evidence.effort)} calls · Requested effort: {fmt(evidence.requestedEffort)} calls · Linked to
					verified outcomes: {fmt(evidence.outcomes)}
					<br />
					<Components c={totals} /> · Reasoning subset:{" "}
					{evidence.reports ? `${fmt(evidence.reasoning)} tokens (${fmt(evidence.reports)} calls)` : "Unknown"} ·
					Call durations (may overlap):{" "}
					{evidence.timed ? `${fmt(evidence.ms)} ms (${fmt(evidence.timed)} calls)` : "Unknown"}
				</small>
			)}
			<div className={s.ranks}>
				{groups.slice(0, limit).map(({ value, counts }) => {
					const title = display(groupBy, value),
						active = filters[groupBy] === value;
					return (
						<button
							key={value}
							className={s.project}
							aria-label={`Filter ${labels[groupBy]}: ${title}`}
							aria-pressed={active}
							onClick={() => choose(groupBy, active ? undefined : value)}
						>
							<b>{title}</b>
							<small>
								<Figures counts={counts} />
							</small>
						</button>
					);
				})}
			</div>
			{groups.length > limit && (
				<button onClick={() => show(limit + 10)}>
					Show more {labels[groupBy].toLowerCase()} groups ({fmt(groups.length - limit)} remaining)
				</button>
			)}
			{comparison && (
				<div className={s.comparison} data-usage-comparison="">
					<h3>Compare by {labels[groupBy].toLowerCase()} · UTC</h3>
					<small>
						Previous: {since} – {previous} · Selected: {start} – {end}. Same filters, equal calendar days. Today may
						be partial. Unknown is never matched. Model and effort matches require one common provider. These observations do not measure efficiency: workload and
						coverage can differ.
					</small>
					<div>
						All previous groups · <Figures counts={comparison.baseline.totals} />
					</div>
					<div>
						All selected groups · <Figures counts={comparison.current.totals} />
					</div>
					<small>
						{fmt(comparison.matched.length)} matched groups · Unmatched: {fmt(comparison.baselineOnly.length)}{" "}
						previous, {fmt(comparison.currentOnly.length)} selected
					</small>
					{comparison.matched.slice(0, limit).map((pair) => (
						<div key={pair.value}>
							<b>{display(groupBy, pair.value)}</b>
							<small>
								Previous · <Figures counts={pair.baseline} />
							</small>
							<small>
								Selected · <Figures counts={pair.current} />
							</small>
						</div>
					))}
				</div>
			)}
		</section>
	);
}
