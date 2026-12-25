import { useAction, useHeld } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useEffectEvent, useState } from "react";
import { Dashboard, type UsageSnapshot } from "./contract.ts";
import { type empty, dayOf, DAY, rank, report, type Row } from "./usage.ts";
import s from "./usage.module.css";

const noRead = [] as const;
const fmt = (n: number) => n.toLocaleString("en-US");
const money = (n: number) => (n && n < 0.01 ? "< $0.01" : `$${n.toFixed(2)}`);
const short = (n: number) => n.toLocaleString("en-US", { notation: "compact" });
const shift = (end: string, days: number) => dayOf(Date.parse(end) - (days - 1) * DAY);
const share = (n: number, total: number) => (total ? (n / total) * 100 : 0);

export function Usage() {
	const hold = useHeld(Dashboard, {}, noRead);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const read = useAction(held);
	const [snapshot, set] = useState<UsageSnapshot>();
	const [failed, fail] = useState(false);
	async function refresh() {
		if (!held) return;
		fail(false);
		const result = await read.overlap((ctx) => held.plain.usage(ctx));
		if (result.kind === "done") set(result.value);
		else if (result.kind === "failed") fail(true);
	}
	const load = useEffectEvent(refresh);
	useEffect(() => {
		if (held) void load();
	}, [held]);
	return (
		<div className={s.usage} data-usage="">
			<div className={s.line}>
				<h1>Usage</h1>
				<button disabled={read.pending || !held} onClick={refresh}>
					Refresh
				</button>
			</div>
			{failed && <p role="alert">Couldn’t read usage. Any figures below are stale.</p>}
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
				Partial coverage · {snapshot.sessions - snapshot.missing}/{snapshot.sessions} visible sessions readable · last
				90 days: {snapshot.unmetered} responses without counts, {snapshot.skipped} excluded entries (unfinished,
				duplicate or invalid). Local records only; not a provider invoice.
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
					<div className={s.panel} data-model-ranking="">
						<h2>Models across all projects</h2>
						<small>
							{fmt(t.reported)} of {fmt(t.requests)} responses specify the served model. Otherwise the recorded model ID
							may be an alias.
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
