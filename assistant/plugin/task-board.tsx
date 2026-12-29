import { useEffect, useRef, useState } from "react";
import type { Project } from "./contract.ts";
import type { TaskDetail, TaskSummary } from "./supervision.ts";
import { ReportView, ReportText } from "./report-view.tsx";
import s from "./task-board.module.css";

type Review = "close" | "reopen";
type Props = {
	tasks: TaskSummary[];
	detail: TaskDetail | undefined;
	projects: Project[];
	coding: (id: string) => string;
	select: (id: string) => void;
	review: (op: Review, revision: number, note: string) => void;
	more: () => void;
	older: () => void;
	hasMore: boolean;
	busy: boolean;
	goToday: (feedback?: string) => void;
	steer: (t: TaskSummary) => void;
	wake: (op: "enable" | "cancel", revision: number) => void;
};

const lanes = [
	{ id: "attention", name: "Waiting on you", empty: "Nothing needs your attention." },
	{ id: "working", name: "Working", empty: "No observed work in progress." },
	{ id: "open", name: "Other open tasks", empty: "No other open tasks." },
	{ id: "closed", name: "Closed", empty: "No closed tasks in this view." },
] as const;

type Lane = (typeof lanes)[number]["id"];
function lane(task: TaskSummary): Lane {
	switch (task.posture) {
		case "waiting":
		case "blocked":
		case "review":
			return "attention";
		case "working":
			return "working";
		case "closed":
			return "closed";
		default:
			return "open";
	}
}

const postureLabel: Record<TaskSummary["posture"], string> = {
	waiting: "Feedback pending",
	working: "Running",
	blocked: "Blocked",
	review: "Review requested",
	idle: "Idle",
	unknown: "Unconfirmed",
	closed: "Closed by owner",
};
const dispatchLabel: Record<TaskSummary["status"], string> = {
	claimed: "Claimed · session not confirmed",
	bound: "Session linked · submission not confirmed",
	sent: "Brief submitted",
	failed: "Could not confirm dispatch",
};
const reportLabel = { progress: "Progress reported", blocked: "Blocker reported", completed: "Completion reported" };
const when = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function TaskBoard({
	tasks,
	detail,
	projects,
	coding,
	select,
	review,
	more,
	older,
	hasMore,
	busy,
	goToday,
	steer,
	wake,
}: Props) {
	const [query, search] = useState("");
	const [project, setProject] = useState("");
	const [pages, setPages] = useState<Partial<Record<Lane, number>>>({});
	const selected = detail?.task.id;
	const source = useRef<HTMLButtonElement>(null);
	const detailTitle = useRef<HTMLHeadingElement>(null);
	const lastTile = useRef<HTMLButtonElement | null>(null);
	useEffect(() => {
		if (selected) detailTitle.current?.focus();
	}, [selected]);
	const projectNames = new Map(projects.map((row) => [row.workspace, row.name]));
	const projectIds = [...new Set(tasks.map((task) => task.workspace))].sort((a, b) =>
		(projectNames.get(a) ?? "Unavailable project").localeCompare(projectNames.get(b) ?? "Unavailable project"),
	);
	const filter = query.trim().toLocaleLowerCase();
	const visible = tasks.filter(
		(task) =>
			(!project || task.workspace === project) &&
			(!filter || task.title.toLocaleLowerCase().includes(filter) || task.id.toLocaleLowerCase().includes(filter) || task.taskId?.toLocaleLowerCase().includes(filter)),
	);
	const clear = () => {
		select("");
		(lastTile.current?.isConnected ? lastTile.current : source.current)?.focus();
	};

	return (
		<section className={s.board} data-task-board="" aria-label="Task board">
			<div className={s.intro}>
				<div>
					<p className={s.kicker}>Supervisor view</p>
					<h2>Tasks</h2>
				</div>
				<p className={s.hint}>Follow task sessions, review reports, and open the original work in Coding.</p>
			</div>
			<div className={s.filters}>
				<label>
					Find tasks
					<input
						type="search"
						value={query}
						placeholder="Task title or ID"
						onChange={(event) => {
							search(event.target.value);
							setPages({});
						}}
					/>
				</label>
				<label>
					Project
					<select
						value={project}
						onChange={(event) => {
							setProject(event.target.value);
							setPages({});
						}}
					>
						<option value="">All projects</option>
						{projectIds.map((id) => (
							<option key={id} value={id}>
								{projectNames.get(id) ?? `Unavailable project · ${id.slice(-6)}`}
							</option>
						))}
					</select>
				</label>
				<button className={s.subtle} ref={source} type="button" onClick={() => goToday()}>
					Go to Today
				</button>
			</div>
			<p className={s.caption}>
				{visible.length} {visible.length === 1 ? "task" : "tasks"}
				{filter || project ? ` match among ${tasks.length} loaded` : " loaded"}
				{hasMore ? " · more available" : ""}. Upcoming schedules are in Schedule.
			</p>
			{detail && (
				<TaskRecord
					key={detail.task.id}
					detail={detail}
					titleRef={detailTitle}
					projectName={projectNames.get(detail.task.workspace)}
					coding={coding}
					clear={clear}
					review={review}
					older={older}
					busy={busy}
					goToday={goToday}
					steer={steer}
					wake={wake}
				/>
			)}
			<div className={s.lanes}>
				{lanes.map(({ id, name, empty }) => {
					const rows = visible.filter((task) => lane(task) === id);
					const size = id === "attention" ? 3 : 5;
					const last = Math.max(0, Math.ceil(rows.length / size) - 1);
					const page = Math.min(pages[id] ?? 0, last);
					const offset = page * size;
					const move = (delta: number) =>
						setPages((prev) => ({ ...prev, [id]: Math.max(0, Math.min(last, page + delta)) }));
					return (
						<section className={s.lane} data-lane={id} key={id} aria-label={name}>
							<div className={s.laneHead}>
								<h3>{name}</h3>
								<span aria-label={`${rows.length} loaded`}>{rows.length}</span>
							</div>
							{rows.length ? (
								<ul className={s.tiles}>
									{rows.slice(offset, offset + size).map((task) => (
										<li key={task.id} className={s.tile} data-selected={selected === task.id ? "yes" : undefined}>
											<span className={s.state} data-posture={task.posture}>
												{postureLabel[task.posture]}
											</span>
											<strong dir="auto">{task.title}</strong>
											<span className={s.faint} dir="auto">
												{projectNames.get(task.workspace) ?? "Unavailable project"}
											</span>
											{task.reason && (
												<span className={s.tileReason} dir="auto">
													{task.reason}
												</span>
											)}
											<button
												type="button"
												className={s.subtle}
												aria-label={`Inspect task: ${task.title}`}
												aria-pressed={selected === task.id}
												onClick={(event) => {
													lastTile.current = event.currentTarget;
													select(task.id);
												}}
											>
												Inspect task
											</button>
										</li>
									))}
								</ul>
							) : (
								<p className={s.empty}>{empty}</p>
							)}
							{last > 0 && (
								<div className={s.pager}>
									<button
										className={s.subtle}
										type="button"
										onClick={() => move(-1)}
										disabled={page === 0}
										aria-label={`Previous ${name} tasks`}
									>
										Previous
									</button>
									<span>
										{offset + 1}–{Math.min(rows.length, offset + size)} of {rows.length}
									</span>
									<button
										className={s.subtle}
										type="button"
										onClick={() => move(1)}
										disabled={page === last}
										aria-label={`Next ${name} tasks`}
									>
										Next
									</button>
								</div>
							)}
						</section>
					);
				})}
			</div>
			{hasMore && (
				<button className={s.subtle} type="button" disabled={busy} onClick={more}>
					Load more tasks
				</button>
			)}
		</section>
	);
}

export function OwnerReview({ task, busy, review, inline = false }: {
	task: TaskSummary;
	busy: boolean;
	review: Props["review"];
	inline?: boolean;
}) {
	const [confirm, setConfirm] = useState<{ op: Review; revision: number }>();
	const [note, setNote] = useState("");
	const closeButton = useRef<HTMLButtonElement>(null);
	const op = task.review === "closed" ? "reopen" : "close";
	const closeBlock =
		task.busy > 0 || task.activity === "busy"
			? "Wait for the session to finish working, or stop it in Coding."
			: task.feedback === "pending"
				? "Review the pending feedback in Today before closing."
				: "";
	const allowed = op === "reopen" || !closeBlock;
	const outdated = confirm && (confirm.revision !== task.revision || confirm.op !== op || !allowed);
	const begin = () => {
		setConfirm({ op, revision: task.revision });
		setNote("");
	};
	const reject = () => {
		setConfirm(undefined);
		setNote("");
		requestAnimationFrame(() => closeButton.current?.focus());
	};
	const trigger = (
		<button ref={closeButton} className={s.subtle} type="button" onClick={begin} disabled={busy || !allowed}>
			{inline ? "Close" : op === "close" ? "Close task" : "Reopen task"}
		</button>
	);
	if (inline && !confirm && allowed) return trigger;
	return (
		<section className={s.review} aria-label="Owner review">
			{!inline && <h4>Owner review</h4>}
			<p className={s.hint}>
				{op === "reopen"
					? "Reopening changes the review record only. It does not start a session."
					: closeBlock || "Closing cancels unclaimed background updates. It does not stop the session or approve follow-ups."}
			</p>
			{confirm ? (
				<form
					onSubmit={(event) => {
						event.preventDefault();
						if (busy || outdated || !allowed) return;
						review(confirm.op, confirm.revision, note.trim());
						setConfirm(undefined);
						setNote("");
					}}
				>
					<label>
						Owner note (optional)
						<textarea value={note} maxLength={500} rows={2} onChange={(event) => setNote(event.target.value)} />
					</label>
					{outdated && (
						<p role="status" className={s.hint}>
							The task changed. Cancel and check the latest record before confirming.
						</p>
					)}
					<div className={s.links}>
						<button className={s.primary} type="submit" disabled={busy || Boolean(outdated)}>
							Confirm {confirm.op}
						</button>
						<button className={s.subtle} type="button" onClick={reject}>
							Cancel review
						</button>
					</div>
				</form>
			) : (
				<div className={s.links}>{trigger}</div>
			)}
		</section>
	);
}

function TaskRecord({
	detail,
	titleRef,
	projectName,
	coding,
	clear,
	review,
	older,
	busy,
	goToday,
	steer,
	wake,
}: {
	detail: TaskDetail;
	titleRef: React.RefObject<HTMLHeadingElement | null>;
	projectName: string | undefined;
	coding: Props["coding"];
	clear: () => void;
	review: Props["review"];
	older: Props["older"];
	busy: boolean;
	goToday: (feedback?: string) => void;
	steer: (t: TaskSummary) => void;
	wake: (op: "enable" | "cancel", revision: number) => void;
}) {
	const { task, initial, events, next } = detail;
	const armed = ["armed", "queued"].includes(detail.wake.state);
	const [arming, setArming] = useState<number>();

	return (
		<section className={s.record} aria-label="Task details">
			<div className={s.recordHead}>
				<div>
					<p className={s.kicker}>Task details {task.taskId}</p>
					<h3 ref={titleRef} tabIndex={-1} dir="auto">
						{task.title}
					</h3>
				</div>
				<button className={s.subtle} type="button" onClick={clear}>
					Back to board
				</button>
			</div>
			{detail.links.map((l) => {
				const outgoing = l.source === task.id;
				const session = outgoing ? l.targetSession : l.sourceSession;
				const name = outgoing ? l.targetTitle : l.sourceTitle;
				return (
					<p key={JSON.stringify([l.source, l.proposal, l.target, l.item, l.suggestion.goal])}>
						{l.suggestion.relationship === "blocking"
							? outgoing
								? "Depends on"
								: "Blocks"
							: outgoing
								? "Suggested"
								: "Suggested by"}{" "}
						{session ? <a href={coding(session)}>{name}</a> : name} ·{" "}
						{l.state === "cycle" ? "Circular dependency · not applied; review with the source task" :
							l.state === "ready" ? "Ready for reassessment (unverified)" : l.state}
						<br />
						Proposed project: {l.suggestion.project} · {l.suggestion.rationale}
					</p>
				);
			})}
			<div className={s.links}>
				{task.status === "sent" && task.review === "open" && (
					<button type="button" className={s.primary} onClick={() => steer(task)}>
						Steer task
					</button>
				)}
				{task.session && <a href={coding(task.session)}>Open task in Coding ↗</a>}
				{task.workspace && projectName !== undefined && (
					<a href={coding(task.workspace)}>Open {projectName || "project"} ↗</a>
				)}
				{task.feedback === "pending" && (
					<button className={s.primary} type="button" onClick={() => goToday(task.session)}>
						Open feedback in Today
					</button>
				)}
			</div>
			<dl className={s.facts}>
				<div>
					<dt>Posture</dt>
					<dd className={s.state} data-posture={task.posture}>
						{postureLabel[task.posture]}
					</dd>
				</div>
				<div>
					<dt>Dispatch</dt>
					<dd>{dispatchLabel[task.status]}</dd>
				</div>
				<div>
					<dt>Source</dt>
					<dd>{task.itemId ? "Scheduled occurrence" : "Immediate task"}</dd>
				</div>
				<div>
					<dt>Recorded</dt>
					<dd>{when(task.at)}</dd>
				</div>
				<div>
					<dt>Session activity</dt>
					<dd>
						{activityLabel(task.activity)}
						{task.busy > 0 ? ` · ${task.busy} active` : ""}
					</dd>
				</div>
				<div>
					<dt>Last answer observed</dt>
					<dd>{task.answeredAt > 0 ? when(task.answeredAt) : "None recorded"}</dd>
				</div>
			</dl>
			{task.reason && (
				<p className={s.prose} dir="auto">
					{task.reason}
				</p>
			)}
			{task.lastReport && (
				<section className={s.report} aria-label="Latest session report">
					<h4>{reportLabel[task.lastReport.kind]}</h4>
					<p className={s.hint}>
						The task agent reported this {when(task.lastReport.at)}. It is not owner verification.
					</p>
					<ReportView key={`${task.id}:${task.revision}:${task.lastReport.id}`} task={task} />
				</section>
			)}
			<details className={s.initial}>
				<summary>Initial brief and model</summary>
				{initial ? (
					<>
						<p className={s.hint}>
							{initial.model || "Project default"}
							{initial.provider ? ` · ${initial.provider}` : ""}
							{initial.thinking ? ` · ${initial.thinking}` : ""}
						</p>
						<p className={s.prose} dir="auto">
							{initial.brief}
						</p>
						{initial.approval && <details>
							<summary>Approved plan · v{initial.approval.revision}</summary>
							<p className={s.prose}>Original input · {initial.approval.original}</p>
							{initial.approval.context && <p className={s.prose}>Context · {initial.approval.context}</p>}
							<ol>{initial.approval.steps.map(step=><li key={step}>{step}</li>)}</ol>
							<p className={s.hint}>{initial.approval.risk}</p>
						</details>}
					</>
				) : (
					<p className={s.hint}>No initial brief or model recorded for this task.</p>
				)}
			</details>
			{task.status === "sent" && task.review === "open" && (
				<section className={s.review} aria-label="Background update">
					<h4>Background update · {detail.wake.state}</h4>
					{armed ? (
						<>
							<p>
								Until {when(detail.wake.expires)}. Waiting for a report and a private, idle Manolo conversation with a
								model. Cancelling won't stop an already claimed update.
							</p>
							<button className={s.subtle} disabled={busy} onClick={() => wake("cancel", task.revision)}>
								Cancel background update
							</button>
						</>
					) : arming === task.revision ? (
						<>
							<p>
								Allow one automatic turn in your main Manolo conversation on this task’s next suggestion, blocker or
								completion report within 24 hours. It uses your main model and its usual tools, may cost money, and can
								run while you’re away. At most three background turns per rolling day, at least 15 minutes apart.
							</p>
							<button
								className={s.primary}
								disabled={busy}
								onClick={() => {
									setArming(undefined);
									wake("enable", task.revision);
								}}
							>
								Allow one background turn
							</button>
							<button className={s.subtle} onClick={() => setArming(undefined)}>
								Not now
							</button>
						</>
					) : (
						<>
							{["claimed", "uncertain", "submitted"].includes(detail.wake.state) && (
								<p>
									Check the main conversation in Coding. Submission is not a result; uncertain sends are never retried.
								</p>
							)}
							<button className={s.subtle} disabled={busy} onClick={() => setArming(task.revision)}>
								Set up background update
							</button>
						</>
					)}
				</section>
			)}
			<OwnerReview task={task} busy={busy} review={review} />
			<section className={s.history} aria-label="Task timeline">
				<h4>Timeline</h4>
				{events.length ? (
					<ol>
						{events.map((event) => (
							<TimelineEvent key={event.seq} event={event} />
						))}
					</ol>
				) : (
					<p className={s.hint}>No timeline events recorded.</p>
				)}
				{next > 0 && (
					<button className={s.subtle} type="button" onClick={older} disabled={busy}>
						Load older events
					</button>
				)}
			</section>
		</section>
	);
}

function activityLabel(value: string) {
	switch (value) {
		case "idle":
			return "Idle";
		case "busy":
			return "Working";
		case "failed":
			return "Failed";
		case "stopped":
			return "Stopped";
		default:
			return "Unknown";
	}
}

function TimelineEvent({ event }: { event: TaskDetail["events"][number] }) {
	const dispatch = event.dispatch;
	let label: string;
	let info = "";
	switch (event.kind) {
		case "dispatch":
			label = "Dispatch recorded";
			info = dispatchLabel[dispatch as TaskSummary["status"]] ?? "";
			break;
		case "observed":
			label = "Session activity observed";
			info = `${activityLabel(event.activity)}${event.busy > 0 ? ` · ${event.busy} active` : ""}${event.answeredAt > 0 ? ` · answer ${when(event.answeredAt)}` : ""}`;
			break;
		case "feedback":
			label =
				event.feedback === "pending"
					? "Feedback requested"
					: event.feedback === "clear"
						? "Feedback no longer pending"
						: "Feedback state changed";
			break;
		case "report":
			label = event.report ? reportLabel[event.report.kind] : "Agent report";
			info = event.report?.summary ?? "";
			break;
		case "closed":
			label = "Closed by owner";
			break;
		case "reopened":
			label = "Reopened by owner";
			break;
	}
	return (
		<li>
			<div className={s.eventLine}>
				<strong>{label}</strong>
				<time dateTime={new Date(event.at).toISOString()}>{when(event.at)}</time>
			</div>
			{event.report ? <ReportText text={event.report.summary} /> : info && (
				<p className={s.prose} dir="auto">{info}</p>
			)}
			{event.report?.detail && <ReportText text={event.report.detail} />}
			{event.note && (
				<p className={s.prose} dir="auto">
					{event.note}
				</p>
			)}
		</li>
	);
}
