import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useAction, useHeld } from "@earendil-works/pi-roam/v1/web";
import { Supervision, type TaskSummary, type Inbox, type TaskPage, type TaskDetail } from "./supervision.ts";
import { OwnerReview, TaskBoard } from "./task-board.tsx";
import type { Project } from "./contract.ts";
import { ReportView } from "./report-view.tsx";
import s from "./web.module.css";

const empty = [] as const;
type Props = {
	tab: string;
	projects: Project[];
	coding: (id: string) => string;
	reports: boolean;
	dismissReports: () => void;
	focusTask: string;
	steer: (t: TaskSummary) => void;
	onSky: (sky: Inbox["sky"] | undefined) => void;
	setAttention: (n: number) => void;
	goToday: (feedback?: string) => void;
	openTask: (id: string) => void;
};

export function TaskTracking({
	tab,
	projects,
	coding,
	focusTask,
	reports,
	dismissReports,
	steer,
	setAttention,
	onSky,
	goToday,
	openTask,
}: Props) {
	const hold = useHeld(Supervision, {}, empty);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const read = useAction(held),
		write = useAction(held);
	const [inbox, setInbox] = useState<Inbox>();
	const [page, setPage] = useState<TaskPage>();
	const [detail, setDetail] = useState<TaskDetail>();
	const [error, setError] = useState(false);
	const [pages, setPages] = useState(1);
	const [eventPages, setEventPages] = useState(1);
	const [refreshKey, bump] = useState(0);
	const epoch = useRef(0);
	const today = tab === "Today";
	const active = today || tab === "Tasks";
	const selected = tab === "Tasks" ? focusTask : "";
	// Always re-read each requested window from the head so paginated cards cannot outlive a close.
	const poll = useEffectEvent(async () => {
		if (!held || write.pending || document.hidden) return;
		const n = epoch.current;
		const result = await read.overlap(async (ctx) => {
			if (today)
				return {
					inbox: await held.plain.inbox(ctx),
					list: reports ? await held.plain.list({ before: 0, state: "all" }, ctx) : undefined,
					full: undefined,
				};
			const state = "all";
			let list = await held.plain.list({ before: 0, state }, ctx);
			for (let i = 1; i < pages && list.next; i++) {
				const next = await held.plain.list({ before: list.next, state }, ctx);
				list = { tasks: [...list.tasks, ...next.tasks], next: next.next };
			}
			let full: TaskDetail | undefined;
			if (selected) {
				full = await held.plain.detail({ id: selected, before: 0 }, ctx);
				for (let i = 1; i < eventPages && full.next; i++) {
					const next = await held.plain.detail({ id: selected, before: full.next }, ctx);
					if (next.task.revision !== full.task.revision) break;
					full = { ...full, events: [...full.events, ...next.events], next: next.next };
				}
			}
			return { list, full, inbox: undefined };
		});
		if (n !== epoch.current) return;
		if (result.kind === "done") {
			setError(false);
			setPage(result.value.list);
			setDetail(result.value.full);
			setInbox(result.value.inbox);
			onSky(result.value.inbox?.sky);
			if (result.value.inbox) {
				const { blocked, review, followUp } = result.value.inbox.counts;
				setAttention(blocked + review + followUp);
			}
		} else if (result.kind === "failed") {
			onSky(undefined);
			setError(true);
		}
	});
	useEffect(() => {
		setPage(undefined);
		setPages(1);
	}, [tab]);
	useEffect(() => {
		setDetail(undefined);
		setEventPages(1);
	}, [selected]);
	useEffect(() => {
		if (!active || !held) return;
		const reset = () => {
			epoch.current++;
			onSky(undefined);
		};
		document.addEventListener("visibilitychange", reset);
		let closed = false,
			timer: ReturnType<typeof setTimeout>;
		async function tick() {
			await poll();
			if (!closed) timer = setTimeout(tick, 5000);
		}
		void tick();
		return () => {
			document.removeEventListener("visibilitychange", reset);
			reset();
			closed = true;
			clearTimeout(timer);
		};
	}, [held, active, tab, selected, pages, eventPages, refreshKey, reports]);
	async function wake(op: "enable" | "cancel", revision: number) {
		if (!held || !selected || write.pending || error) return;
		const n = ++epoch.current;
		const answer = await write.run((ctx) =>
			held.plain.wake({ id: selected, revision, op: op === "enable" ? "enableSuggestions" : op }, ctx),
		);
		if (n !== epoch.current) return;
		if (answer.kind === "done") setDetail(answer.value);
		bump((v) => v + 1);
	}
	async function review(id: string, op: "close" | "reopen", revision: number, note: string) {
		if (!held || !id || write.pending || error) return;
		const n = ++epoch.current;
		const answer = await write.run((ctx) => held.plain.review({ id, revision, op, note }, ctx));
		if (n !== epoch.current) return;
		if (answer.kind === "done") {
			if (today) {
				setInbox((prev) => prev && { ...prev, cards: prev.cards.filter((card) => card.id !== id) });
				setPage((prev) => prev && { ...prev, tasks: prev.tasks.map((t) => t.id === id ? answer.value.task : t) });
			} else setDetail(answer.value);
		}
		bump((v) => v + 1);
	}
	if (!active) return null;
	if (!held) return <small>Task history unavailable.</small>;
	const attention = reports
		? page?.tasks.filter((task) => task.lastReport).sort((a, b) => b.lastReport!.at - a.lastReport!.at)
		: inbox?.cards;
	async function pause(id: string, revision: number) {
		if (!held || write.pending) return;
		epoch.current++;
		await write.run((ctx) => held.plain.pause({ id, revision }, ctx));
		bump((v) => v + 1);
	}
	return (
		<>
			{error && <p role="alert">Task status may be out of date. Refreshing…</p>}
			{write.error && (
				<p role="alert">Could not confirm the change. Check for changes or pending work before retrying.</p>
			)}
			{today ? (
				<>
					{reports && (
						<div className={s.bar}>
							<h2>Recent reports</h2>
							<button onClick={dismissReports}>Back to Today</button>
						</div>
					)}
					{reports && attention?.length === 0 && <p>No reports in the latest 50 tasks.</p>}
					{attention?.slice(0, reports ? 50 : 4).map((task) => (
						<article data-card={(reports?"recent:":"attention:")+task.id} key={task.id} className={s.card}>
							<small>
								{reports
									? task.lastReport?.kind
									: task.posture === "blocked"
										? "Blocked"
										: task.posture === "review"
											? "Ready to review"
											: "Check in"}{" "}
								· {projects.find((p) => p.workspace === task.workspace)?.name ?? "Task"}
							</small>
							{task.taskId && <small>{task.taskId}</small>}
							<h3>{task.title}</h3>
							<p>{task.reason}</p>
							{task.lastReport && <ReportView key={`${task.id}:${task.revision}:${task.lastReport.id}`} task={task} />}
							<div className={s.actions}>
								<button onClick={() => openTask(task.id)}>Inspect task</button>
								{task.status === "sent" && task.review === "open" && (
									<>
										<button disabled={write.pending || error} onClick={() => steer(task)}>Steer</button>
										{task.lastReport?.kind === "completed" && (
											<OwnerReview
												inline
												task={task}
												busy={write.pending || error}
												review={(op, revision, note) => review(task.id, op, revision, note)}
											/>
										)}
									</>
								)}
								{!reports && (
									<button disabled={write.pending} onClick={() => pause(task.id, task.revision)}>
										Remind in 1 hour
									</button>
								)}
								{task.session && <a href={coding(task.session)}>Open in Coding ↗</a>}
							</div>
						</article>
					))}
					{!reports && inbox && inbox.counts.blocked + inbox.counts.review + inbox.counts.followUp > 4 && (
						<button onClick={() => openTask("")}>View all tasks</button>
					)}
				</>
			) : page ? (
				<TaskBoard
					tasks={page.tasks}
					detail={detail?.task.id === selected ? detail : undefined}
					projects={projects}
					coding={coding}
					select={openTask}
					review={(op, revision, note) => review(selected, op, revision, note)}
					wake={wake}
					steer={steer}
					more={() => setPages((n) => n + 1)}
					older={() => setEventPages((n) => n + 1)}
					hasMore={!!page.next}
					busy={write.pending || error}
					goToday={goToday}
				/>
			) : (
				<p role="status">Reading tasks…</p>
			)}
		</>
	);
}
