import { RouteEditor } from "./route-editor.tsx";
import type { PolicyVersion } from "./route-policy.ts";
import { dependencyGroups } from "./dependencies.ts";
import { createPortal } from "react-dom";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { useHeld, useAction } from "@earendil-works/pi-roam/v1/web";
import { Orchestration, type BuildPlan, type BoardView, type Command, type Model, type Project } from "./contract.ts";
import { eligible, taskTargetState, taskAccessLabel, taskAccessProblem, targetReasonText, type TaskReason } from "./build-plan.ts";
import type { Proposal } from "./coordinator.ts";
import type { ReminderDraft } from "./prompt.ts";
import { Chat, type Destination } from "./chat.tsx";
import s from "./web.module.css";

const noRead = [] as const;
const date = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const local = (ms: number) => new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
const field = (data: FormData, key: string) => String(data.get(key) ?? "").trim();
type Editor =
	| { kind: "new"; title: string; brief: string }
	| { kind: "review"; proposal: Proposal }
	| { kind: "run"; item: BoardView["items"][number] };
type Props = {
	dock: HTMLDivElement | null;
	tab: string;
	projects: Project[];
	coding: (id: string) => string;
	onSteer: (id: string) => void;
	onCounts: (waiting: number, scheduled: number, main: string, running: number) => void;
	reports: () => void;
	remind: (draft: ReminderDraft) => void;
	goToday: () => void;
	target?: Destination;
	cancel: () => void;
};

export function Tasks({
	dock,
	tab,
	projects,
	coding,
	onSteer,
	onCounts,
	reports,
	remind,
	goToday,
	target,
	cancel,
}: Props) {
	const hold = useHeld(Orchestration, {}, noRead);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const read = useAction(held),
		write = useAction(held);
	const [history, setHistory] = useState<PolicyVersion[]>([]);
	const policyAction = useAction(held);
	const epoch = useRef(0);
	const [view, setView] = useState<BoardView>();
	useEffect(() => {
		if (!held || tab !== "Schedule") return;
		let closed = false;
		void policyAction.overlap(ctx => held.plain.policies(ctx)).then(answer => {
			if (!closed && answer.kind === "done") setHistory(answer.value);
		});
		return () => { closed = true; };
	}, [held,tab,view?.routing]);
	const [editor, setEditor] = useState<Editor>();
	const [preparing, prepare] = useState("");

	// Polls and mutation responses are complete snapshots, never append events.
	const writing = useRef(false);
	function reconcile(next: BoardView) {
		const proposals = new Map(next.proposals.map((p) => [p.id, p]));
		setView({ ...next, proposals: [...proposals.values()] });
		setEditor((open) => {
			if (
				open?.kind === "review" &&
				(!proposals.has(open.proposal.id) || next.plans.some((p) => p.proposal === open.proposal.id))
			)
				return undefined;
			if (open?.kind === "run" && !next.items.some((i) => i.id === open.item.id && i.revision === open.item.revision))
				return undefined;
			return open;
		});
	}
	const [stale, setStale] = useState(false);
	const [message, setMessage] = useState("");
	const refresh = useEffectEvent(async () => {
		if (!held || writing.current || write.pending || document.hidden) return;
		const n = epoch.current;
		const result = await read.overlap((ctx) => held.plain.read(ctx));
		if (n !== epoch.current) return;
		if (result.kind === "done") {
			reconcile(result.value);
			setStale(false);
		} else if (result.kind === "failed") setStale(true);
	});
	useEffect(() => {
		if (!held) return;
		let closed = false;
		let timer: ReturnType<typeof setTimeout>;
		async function tick() {
			await refresh();
			if (!closed) timer = setTimeout(tick, 5000);
		}
		void tick();
		return () => {
			closed = true;
			clearTimeout(timer);
			epoch.current++;
		};
	}, [held]);
	useEffect(() => {
		setMessage("");
	}, [tab]);
	const sessions = projects.flatMap((p) => p.sessions);
	const running = (view?.runs ?? []).filter(
		(run) =>
			run.status === "sent" &&
			sessions.some(
				(row) => row.session === run.session && (row.run === "busy" || (row.busy > 0 && row.run !== "failed")),
			),
	);
	const groups = dependencyGroups(view?.links ?? []);
	const due = view?.items.filter((task) => task.state === "due").length ?? 0;
	useEffect(() => {
		onCounts(
			due +
				(view?.proposals.length ?? 0) +
				(view?.plans.filter((p) => !p.item && !p.proposal).length ?? 0) +
				(view?.guidance.length ?? 0) +
				groups.filter((g) => g.ready || g.cycle).length,
			(view?.items.length ?? 0) - due,
			view?.main.state === "ready" ? view.main.session : "",
			running.length,
		);
	}, [view, due, onCounts, running.length]);
	async function act(command: Command): Promise<boolean> {
		if (!held || writing.current || write.pending || stale) return false;
		// Two submit events can arrive before React commits the disabled button.
		writing.current = true;
		try {
			return await send(command, held);
		} finally {
			writing.current = false;
		}
	}
	async function send(command: Command, board: NonNullable<typeof held>): Promise<boolean> {
		const n = ++epoch.current;
		setMessage("");
		const answer = await write.run((ctx) => board.plain.act(command, ctx));
		if (n !== epoch.current) return false;
		if (answer.kind !== "done") {
			if (command.op === "planHandoff") {
				setMessage(answer.kind === "failed" && answer.error ? "" : "Review the handoff destination.");
				return false;
			}
			if (command.op === "prepare" && command.workspace === "@auto") {
				setEditor({kind:"new",title:command.title,brief:command.brief});
				setMessage(answer.kind === "failed" && answer.error ? "" : "Which private destination should be used?");
				return true;
			}
			if (command.op === "prepare" && command.routing !== undefined && answer.kind === "failed") return false;
			const detail = answer.kind === "failed" && answer.error ? ` ${answer.error}` : "";
			setMessage(
				command.op === "prepare"
					? `Plan not confirmed.${detail} Check Today for an existing plan. Otherwise reopen this task and choose a Coding project and available model.`
					: command.op === "approve" && /Project sharing changed/.test(detail)
						? "Project sharing changed. Reload Today and revise this plan."
						: "Could not confirm the change. Inspect Schedule and Coding before trying again.",
			);
			return false;
		}
		reconcile(answer.value);
		if (command.op === "prepare" || command.op === "schedule") setEditor(undefined);
		if (command.op === "steer" || command.op === "steerImages") {
			onSteer(command.id);
			setMessage("Guidance sent to the task session.");
		}
		if (command.op === "schedule") setMessage("Saved in Schedule. You choose when to run it.");
		if (command.op === "approve") {
			const receipt = answer.value.runs.find((r) => r.id === command.id);
			setMessage(
				receipt?.status === "sent"
					? "See Tasks for progress and Schedule for the dispatch receipt. Verify submission before retrying."
					: "Submission not confirmed. Inspect the receipt in Schedule and the session in Coding. Do not retry.",
			);
		}
		return true;
	}
	const [pageVisible, setPageVisible] = useState(!document.hidden);
	useEffect(() => {
		const update = () => setPageVisible(!document.hidden);
		document.addEventListener("visibilitychange", update);
		return () => document.removeEventListener("visibilitychange", update);
	}, []);
	const attempted = useRef(new Set<string>());
	useEffect(() => {
		if (tab !== "Today" || view?.routing === undefined || stale || editor || write.pending || writing.current || document.hidden) return;
		const pending = view.proposals.find(p => !p.when && p.repeat === "once" && !view.attempted?.includes(p.id) &&
			!attempted.current.has(p.id) && !view.plans.some(plan=>plan.proposal === p.id));
		if (!pending) return;
		attempted.current.add(pending.id);
		prepare(pending.title);
		void act({op:"planHandoff",id:pending.id,routing:view.routing}).finally(()=>prepare(""));
	},[view,tab,stale,editor,write.pending,pageVisible]);
	if (!held || !view)
		return <small>{stale || hold.kind === "failed" ? "Task board unavailable." : "Connecting to Manolo…"}</small>;
	const { main, items, plans, runs, links, guidance } = view;
	const targets = projects.filter((p) => p.workspace !== main.workspace);
	const resolve = (hint: string) => taskTargetState(projects, hint, view.routing === undefined ? view.general : "", main.workspace);
	const general = taskTargetState(projects, "", view.general, main.workspace).workspace;
	const proposalProject = (hint: string) => {
		const state = resolve(hint);
		if (state.reason === "ok") return `${state.project?.name || state.workspace}${state.project?.task === "shared" ? " · shared" : ""}`;
		if (state.reason === "ambiguous") return `${hint} · matches multiple projects`;
		if (state.reason === "empty") return "Choose project";
		if (state.reason === "missing") return `${hint} · project unavailable`;
		return `${state.project?.name || hint} · ${state.reason === "reserved" ? "reserved for conversations" : taskAccessLabel[state.reason]}`;
	};
	const targetState = !editor
		? undefined
		: editor.kind === "review"
			? resolve(editor.proposal.project)
			: editor.kind === "run"
				? resolve(editor.item.workspace)
				: resolve("");
	const proposals = view.proposals.filter((p) => (view.routing === undefined || p.when || p.repeat !== "once" || view.attempted?.includes(p.id) ||
			(attempted.current.has(p.id) && !preparing)) && !plans.some((plan) => plan.proposal === p.id));
	const rationale = (id: string) =>
		links
			.filter((l) => l.proposal === id)
			.map((l) => (
				<p key={l.source}>
					Unverified {l.suggestion.relationship} suggestion from <a href={coding(l.sourceSession)}>{l.sourceTitle}</a> ·{" "}
					{l.suggestion.rationale}
				</p>
			));
	const busy = stale || write.pending;
	const today = tab === "Today";
	const visible = items.filter(
		(i) =>
			!plans.some((p) => p.item === i.id) &&
			(tab === "Schedule" || (today && i.state === "due")) &&
			!(editor?.kind === "run" && editor.item.id === i.id),
	);
	const projectName = (id: string) => projects.find((p) => p.workspace === id)?.name ?? "Unavailable project";
	return (
		<>
			{stale && <p role="alert">Task board may be out of date. Reconnecting…</p>}
			{main.state === "incomplete" ? (
				<p role="alert">Check the private Manolo project in Coding. Setup incomplete.</p>
			) : (
				dock &&
				createPortal(
					<Chat
						active={today}
						reports={reports}
						session={main.session}
						href={main.session ? coding(main.session) : ""}
						busy={busy}
						setup={(first, images) => act({ op: "setup", ...(first ? { first } : {}), ...(images ? { images } : {}) })}
						remind={(draft) => {
							goToday();
							remind(draft);
						}}
						task={async (title, brief, requestId) => {
							if (editor) {
								setMessage("Finish or close the open task editor first.");
								return false;
							}
							if (!general && view.routing === undefined) {
								setEditor({ kind: "new", title, brief });
								return true;
							}
							prepare(title);
							try {
								return await act({
									op: "prepare",
									title,
									brief,
									original: brief,
									requestId,
									workspace: view.routing !== undefined ? "@auto" : general,
									...(view.routing !== undefined ? {routing:view.routing} : {}),
									provider: "",
									model: "",
									proposal: "",
								});
							} finally {
								prepare("");
							}
						}}
						target={target}
						cancel={cancel}
						steer={(text, requestId, images) =>
							target
								? images
									? act({ op: "steerImages", id: target.id, revision: target.revision, text, requestId, images })
									: act({ op: "steer", id: target.id, revision: target.revision, text, requestId })
								: Promise.resolve(false)
						}
						onChat={goToday}
					/>,
					dock,
				)
			)}
			{today &&
				guidance.map((g) => (
					<form
						className={s.card}
						key={g.id}
						data-card={"guidance:" + g.id}
						onSubmit={(e) => {
							e.preventDefault();
							void act({
								op: "steer",
								id: g.run,
								draft: g.id,
								revision: g.revision,
								text: field(new FormData(e.currentTarget), "text"),
								requestId: crypto.randomUUID(),
							});
						}}
					>
						<h3>Proposed guidance · {g.title}</h3>
						<label>
							Review Manolo’s draft
							<textarea name="text" required maxLength={4000} defaultValue={g.text} />
						</label>
						<small>Sending can start a model turn. Discard stale drafts if the task has changed.</small>
						<div className={s.actions}>
							<button disabled={busy}>Send guidance</button>
							<button disabled={busy} type="button" onClick={() => void act({ op: "discardGuidance", id: g.id })}>
								Dismiss
							</button>
						</div>
					</form>
				))}
			{today && groups.map(({ source, rows, ready, cycle }) => (
				<article data-card={"link:" + source} key={source} className={s.card}>
					<h3><a href={coding(rows[0].sourceSession)}>{rows[0].sourceTitle}</a></h3>
					{cycle && <strong role="alert">Circular dependency not applied. Review the tasks and clarify the order before steering.</strong>}
					{ready && <strong role="status">Ready to reassess · verify each prerequisite. No work resumed automatically.</strong>}
					{rows.map((l) => (
						<p key={JSON.stringify([l.target, l.proposal, l.item, l.suggestion.goal])}>
							{l.state === "cycle" ? "Circular request" : l.suggestion.relationship === "blocking" ? "Prerequisite" : "Optional"} · {" "}
							{l.targetSession ? <a href={coding(l.targetSession)}>{l.targetTitle}</a> : l.targetTitle} · {l.state}
							<br /><small>Task rationale (unverified) · {l.suggestion.rationale}</small>
						</p>
					))}
				</article>
			))}
			{today && running.length > 0 && (
				<small role="status">
					Running ·{" "}
					{running.map((run) => (
						<a key={run.id} href={coding(run.session)}>
							{run.title} · Inspect or stop in Coding ↗{" "}
						</a>
					))}
				</small>
			)}
			{!today && (
				<div className={s.bar}>
					<small>
						{proposals.length
							? `${proposals.length} awaiting handoff review · not started`
							: "Feedback records a preference, not a task. Ask Manolo on Today to propose a handoff."}
					</small>
					<button
						onClick={() => {
							goToday();
							if (proposals.length)
								requestAnimationFrame(() => document.querySelector<HTMLElement>("[data-manolo-handoff]")?.focus());
						}}
					>
						{proposals.length ? "Review handoffs on Today" : "Ask Manolo on Today"}
					</button>
				</div>
			)}
			{tab === "Schedule" && <RouteEditor history={history} projects={targets.filter(p=>p.task === "ready")}
				models={async workspace => {
					const answer = await policyAction.overlap(ctx => held.plain.models({workspace},ctx));
					if (answer.kind !== "done") throw Error("Model list unavailable.");
					return answer.value;
				}}
				save={async (expected,policy) => {
					const answer = await policyAction.run(ctx => held.plain.savePolicy({expected,policy},ctx));
					if (answer.kind !== "done") throw Error("Policy not saved. Reload and check the version.");
					setHistory(answer.value);
					setView(v => v && {...v,routing:policy.enabled ? answer.value[0].version : undefined});
				}} />}
			{preparing && <p role="status">Preparing plan · {preparing}</p>}
			{message && <p role="status">{message}</p>}
			{write.error && <p role="alert">{write.error}</p>}
			{tab !== "Conversations" && (
				<>
					{tab === "Schedule" && visible.length > 0 && <h2>Task schedule</h2>}
					{plans
						.filter((p) => today || (tab === "Schedule" && p.item))
						.map((plan) => (
							<Review routing={view.routing}
								key={plan.id}
								plan={plan}
								overlaps={view.overlaps.filter((o) => o.plan === plan.id)}
								coding={coding}
								projects={targets}
								general={general}
								resolve={resolve}
								act={act}
								disabled={busy}
								rationale={rationale(plan.proposal)}
							/>
						))}
					{today && editor?.kind === "new" && main.state === "new" && !targets.length ? (
						<article data-card="setup" data-present="" className={s.card}>
							<h3>{editor.title}</h3>
							<p>{editor.brief}</p>
							<button
								disabled={busy}
								onClick={() =>
									void act({ op: "setup" }).then((ok) => {
										if (ok) setEditor(editor);
									})
								}
							>
								Set up Manolo and General for review
							</button>
							<button onClick={() => setEditor(undefined)}>Cancel</button>
						</article>
					) : null}
					{(today || (tab === "Schedule" && editor?.kind === "run")) &&
						editor &&
						(editor.kind !== "new" || main.state !== "new" || targets.length > 0) && (
							<TaskForm routing={view.routing}
								key={editor.kind === "new" ? "new" : editor.kind === "review" ? editor.proposal.id : editor.item.id}
								editor={editor}
								projects={targets}
								general={general}
								target={targetState?.workspace || ""}
								targetReason={targetState?.reason || "empty"}
								targetProjectName={targetState?.project?.name}
								rationale={editor.kind === "review" && rationale(editor.proposal.id)}
								disabled={busy}
								act={act}
								close={() => setEditor(undefined)}
							/>
						)}
					{today &&
						proposals
							.filter((p) => editor?.kind !== "review" || editor.proposal.id !== p.id)
							.map((p) => (
								<article
									data-card={"proposal:" + p.id}
									key={p.id}
									data-manolo-handoff={p.id}
									tabIndex={-1}
									className={s.card}
								>
									<small>Awaiting handoff review · not started</small>
									<h3>{p.title}</h3>
									{rationale(p.id)}
									<p>{p.brief}</p>
									<small>
										{proposalProject(p.project)} ·{" "}
										{p.model || "Auto"} · {p.when ? date(p.when) : "Now"} · {p.repeat}
									</small>
									<div className={s.actions}>
										<button
											disabled={busy}
											className={s.primary}
											onClick={() => setEditor({ kind: "review", proposal: p })}
										>
											{view.routing !== undefined && !p.when && p.repeat === "once" ? "Edit route" : "Review task"}
										</button>
										{view.routing !== undefined && !p.when && p.repeat === "once" && view.retryable?.includes(p.id) &&
											<button disabled={busy} onClick={() => void act({op:"planHandoff",id:p.id,routing:view.routing!,retry:true})}>Retry planning</button>}
										<button disabled={busy} onClick={() => void act({ op: "decline", id: p.id })}>
											Decline
										</button>
									</div>
								</article>
							))}
					{visible.map((item) => {
						const { id, revision } = item;
						return (
							<article data-card={"due:" + id} className={s.card} key={id}>
								<small>
									{projectName(item.workspace)} · {date(item.due)} · {item.repeat}
								</small>
								<h3>{item.title}</h3>
								<p>{item.brief}</p>
								<div className={s.actions}>
									{item.state === "due" && (
										<>
											<button className={s.primary} disabled={busy} onClick={() => setEditor({ kind: "run", item })}>
												Review run
											</button>
											<button
												disabled={busy}
												onClick={() => void act({ op: "postpone", id, revision, until: Date.now() + 3600000 })}
											>
												Postpone 1 hour
											</button>
											{item.repeat !== "once" && (
												<button disabled={busy} onClick={() => void act({ op: "skip", id, revision })}>
													Skip
												</button>
											)}
										</>
									)}
									<button disabled={busy} onClick={() => void act({ op: "cancel", id, revision })}>
										Cancel schedule
									</button>
								</div>
							</article>
						);
					})}
					{tab === "Schedule" && runs.length > 0 && (
						<section className={s.card}>
							<h3>Task sessions</h3>
							{runs.slice(0, today ? 4 : 100).map((run) => {
								const row = sessions.find((r) => r.session === run.session);
								return (
									<div key={run.id} className={s.row}>
										<div>
											{run.session ? <a href={coding(run.session)}>{run.title} ↗</a> : run.title}
											<br />
											<small>
												{projectName(run.workspace)} · {date(run.at)}
											</small>
										</div>
										<small>
											{run.status === "sent"
												? `Submitted · ${row?.run ?? "unknown"}`
												: `${run.status} · verify in Coding`}
										</small>
									</div>
								);
							})}
						</section>
					)}
				</>
			)}
		</>
	);
}

type TargetState = ReturnType<typeof taskTargetState>;
type ReviewProps = {
	routing?: number;
	overlaps: BoardView["overlaps"];
	coding: Props["coding"];
	plan: BuildPlan;
	general: string;
	projects: Project[];
	resolve: (hint: string) => TargetState;
	act: (cmd: Command) => Promise<boolean>;
	disabled: boolean;
	rationale: ReactNode;
};
function keyOf({ id, revision, digest }: BuildPlan) {
	return { id, revision, digest };
}
function SharedNotice() {
	return (
		<p>
			<strong>Shared project.</strong> The session is private, but administrators can read it. Collaborators may
			change files, tools and inherited instructions. Keep sensitive information out of this task.
		</p>
	);
}

function Review({ routing, plan, overlaps, coding, general, projects, resolve, act, disabled, rationale }: ReviewProps) {
	const [editing, edit] = useState<BuildPlan>();
	const [steering, steer] = useState(false);
	const [requestId] = useState(() => crypto.randomUUID());
	const [seen, mark] = useState(plan.digest);
	const changed = seen !== plan.digest;
	const expired = plan.expires <= Date.now();
	const policyChanged = routing !== plan.route?.version;
	const state = resolve(plan.workspace);
	const project = state.project;
	const [accepted, accept] = useState("");
	const sharingChanged = state.reason === "ok" && !!plan.shared !== (project?.task === "shared");
	const confirmed = accepted === plan.digest;
	if (editing) {
		const target = resolve(editing.workspace);
		return (
			<TaskForm routing={routing}
				editor={{ kind: "new", title: editing.title, brief: editing.brief }}
				steering={steering}
				projects={projects}
				general={general}
				target={target.workspace}
				targetReason={target.reason}
				targetProjectName={target.project?.name}
				rationale={
					changed ? <p role="alert">Another tab revised the plan. Copy your draft before closing.</p> : rationale
				}
				base={editing}
				disabled={disabled || changed}
				act={async (cmd) => {
					const ok = await act(cmd);
					if (ok) edit(undefined);
					return ok;
				}}
				close={() => edit(undefined)}
			/>
		);
	}
	return (
		<article data-card={"plan:" + plan.id} data-manolo-handoff={plan.proposal || undefined} className={s.card}>
			<small>
				{plan.taskId && `${plan.taskId} · `}Plan · v{plan.revision} · {project?.name || "Unavailable project"} ·{" "}
				{state.reason === "ok" ? "Not started" : "Project unavailable for tasks"}
			</small>
			<h3>{plan.title}</h3>
			{rationale}
			<p style={{whiteSpace:"pre-wrap"}}>{plan.brief}</p>
			{plan.route && <>
				<p><strong>Route · policy v{plan.route.version}</strong> · {plan.machine} · {plan.folder} · {plan.route.worktree ? "New isolated worktree" : "Existing folder"}<br/>{plan.route.reason}</p>
				<p><strong>Evidence</strong> · {plan.route.evidence.join(" · ")} {plan.route.head.slice(0,12)}</p>
				<p><strong>Checks</strong> · {plan.route.checks.join(" ")}</p>
			</>}
			{plan.context && (
				<p>
					<strong>Context</strong> · {plan.context}
				</p>
			)}
			<ol>
				{plan.steps.map((step) => (
					<li key={step}>{step}</li>
				))}
			</ol>
			<p>
				<strong>Risk</strong> · {plan.risk}
			</p>
			<details className={s.options}>
				<summary>Original {plan.proposal ? "proposal" : plan.item ? "schedule" : "prompt"} & context</summary>
				<p style={{whiteSpace:"pre-wrap"}}>{plan.original}</p>
				<small>
					{plan.route ? "Bounded preflight · no chat history read." : "Local outline only · no files or chat history read."} The approved scope and outline go to the session. Project:{" "}
					{plan.workspace} · {plan.folder} on {plan.machine}. Expires {date(plan.expires)}.
				</small>
			</details>
			<small>
				{plan.automatic ? "Auto" : "Override"} · {plan.model} · {plan.providerName} ·{" "}
				{plan.reasoning ? "medium reasoning" : "standard"} · Change via Revise
			</small>
			<small>Starts a private session with this project’s tools and permissions. Model charges may apply.</small>
			{overlaps.length > 0 && (
				<section role="status">
					<strong>Check for overlapping work before approval</strong>
					<ul>{overlaps.map((o) => (
						<li key={o.run}>
							{o.session ? <a href={coding(o.session)}>{o.title} · Inspect in Coding ↗</a> : <strong>{o.title}</strong>}
							{ " · " }{o.match === "folder" ? "Same machine and folder" : o.match === "unknown"
								? "Same project, previous folder unknown" : "Same project, different destination"}
							{ " · " }{o.status === "sent" ? `Submitted · ${o.posture}` : o.status === "claimed"
								? "Claimed · no session recorded; inspect setup in Schedule"
								: `${o.status === "bound" ? "Bound" : "Failed"} · submission uncertain; inspect before retrying`}
						</li>
					))}</ul>
					<small>Blocked tasks may still share files. If both tasks could edit them, minimize this plan and wait. Approval remains your choice.</small>
				</section>
			)}
			{state.reason !== "ok" && <p role="alert">{targetReasonText(state.reason, project?.name)}</p>}
			{sharingChanged && <p role="alert">Project sharing changed. Revise this plan before approval.</p>}
			{plan.shared && !sharingChanged && (
				<>
					<SharedNotice />
					<small>{plan.workspace} · {plan.folder} on {plan.machine}</small>
					<label className={s.consent}>
						<input type="checkbox" checked={confirmed} disabled={disabled || changed || expired || !state.workspace}
							onChange={(event) => accept(event.target.checked ? plan.digest : "")} />
						I agree to run this plan in the shared project.
					</label>
				</>
			)}
			{policyChanged && <p role="alert">Routing policy changed. Revise this plan before approval.</p>}
			{expired && <p role="alert">Expired. Revise to refresh.</p>}
			<div className={s.actions}>
				<button disabled={disabled} onClick={() => void act({ op: "abandon", ...keyOf(plan) })}>
					Cancel plan
				</button>
				<button disabled={disabled} onClick={() => { accept(""); steer(false); edit(plan); }}>
					Revise
				</button>
				{plan.route && !plan.item && <button disabled={disabled || changed} onClick={() => { accept(""); steer(true); edit(plan); }}>Steer plan</button>}
				{changed ? (
					<button onClick={() => mark(plan.digest)}>Review updated v{plan.revision}</button>
				) : (
					<button
						className={s.primary}
						disabled={disabled || expired || policyChanged || !state.workspace || sharingChanged || (!!plan.shared && !confirmed)}
						onClick={() => void act({
							op: "approve", ...keyOf(plan), requestId: requestId + ":" + plan.revision,
							...(plan.shared ? { acceptShared: confirmed } : {}),
						})}
					>
						Approve &amp; Build
					</button>
				)}
			</div>
		</article>
	);
}

function modelCheckError(error?: string) {
	const text = error ?? "";
	if (/cannot create sessions|reserved for conversations|Project unavailable|Choose a Coding project/i.test(text))
		return text;
	return "Could not check this project’s models right now. Try again, or check project access in Coding.";
}
function TaskForm({
	steering,
	routing,
	base,
	editor,
	projects,
	general,
	target,
	targetReason,
	targetProjectName,
	rationale,
	disabled,
	act,
	close,
}: {
	editor: Editor;
	routing?: number;
	steering?: boolean;
	base?: BuildPlan;
	projects: Project[];
	general: string;
	target: string;
	targetReason: TaskReason;
	targetProjectName?: string;
	rationale: ReactNode;
	disabled: boolean;
	act: (cmd: Command) => Promise<boolean>;
	close: () => void;
}) {
	const hold = useHeld(Orchestration, {}, noRead);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const { overlap } = useAction(held);
	const proposal = editor.kind === "review" ? editor.proposal : undefined;
	const original = editor.kind === "new" ? editor : editor.kind === "run" ? editor.item : editor.proposal;
	const [title, rename] = useState(original.title),
		[brief, revise] = useState(original.brief);
	const item = editor.kind === "run" ? editor.item : undefined;
	const destination = item?.workspace ?? target;
	// Never silently retarget an open draft after a rename, duplicate or directory refresh.
	const [initial] = useState(destination);
	const [initialReason] = useState(targetReason);
	const [initialProjectName] = useState(targetProjectName);
	const [explicit, setWorkspace] = useState<string>();
	const selected = explicit ?? (initial === destination ? initial : "");
	const chosen = projects.find((p) => p.workspace === selected);
	const access = chosen?.task ?? "ready";
	const permitted = (status: Project["task"]) => routing === undefined ? eligible(status) : status === "ready";
	const workspace = chosen && permitted(access) ? chosen.workspace : "";
	const problem = chosen
		? permitted(access)
			? ""
			: access === "shared" ? "Automatic planning requires a private Coding project. Shared projects are shown for reference only." : taskAccessProblem(access, chosen.name)
		: explicit
			? "Project unavailable. Choose another Coding project where you can create sessions."
			: (initial === destination ? initialReason : targetReason) === "ok"
				? "Choose a Coding project where you can create sessions."
				: targetReasonText(
						initial === destination ? initialReason : targetReason,
						initial === destination ? initialProjectName : targetProjectName,
					) || "Choose a Coding project where you can create sessions.";
	const [schedule, setSchedule] = useState(Boolean(proposal?.when || (proposal && proposal.repeat !== "once")));
	const [result, setResult] = useState<{ workspace: string; rows?: Model[]; error?: string }>();
	const [attempt, setAttempt] = useState(0);
	const current = result?.workspace === workspace ? result : undefined;
	const catalog = current?.rows;
	const failure = current?.error;
	const checking = !!workspace && !current && !schedule;
	// Model discovery must not collapse the editor while the owner is choosing a project.
	const [expanded, setExpanded] = useState(routing !== undefined || !!base || !workspace || !!proposal?.model || schedule);
	const unavailable = !workspace ? "Choose a project first"
		: checking ? "Checking models…"
		: failure ? "Model check failed"
		: !catalog?.length ? "No models available" : "";
	const [pick, setPick] = useState("");
	const [requestId] = useState(() => crypto.randomUUID());
	useEffect(() => {
		setResult(undefined);
		setPick("");
		if (!held || !workspace || schedule) return;
		let closed = false;
		void overlap((ctx) => held.plain.models({ workspace }, ctx)).then((answer) => {
			if (closed) return;
			if (answer.kind !== "done") {
				setResult({ workspace, error: modelCheckError(answer.kind === "failed" ? answer.error : "") });
				return;
			}
			const rows = answer.value;
			setResult({ workspace, rows });
			const preferred = base?.automatic && !base.route ? undefined : (base ?? proposal);
			const suggested = rows.findIndex((m) => m.provider === preferred?.provider && m.model === preferred?.model);
			setPick(suggested >= 0 ? String(suggested) : preferred?.model ? "" : "default");
		});
		return () => {
			closed = true;
		};
	}, [held, workspace, overlap, schedule, proposal?.provider, proposal?.model, base, attempt]);
	const retry = () => {
		setResult(undefined);
		setPick("");
		setAttempt((n) => n + 1);
	};
	const model = catalog?.[Number.parseInt(pick, 10)];
	const enabled =
		!!title.trim() &&
		!!brief.trim() &&
		!!workspace &&
		(schedule || !!model || (pick === "default" && !!catalog?.length));
	return (
		<form
			data-card={base ? "plan:" + base.id : proposal ? "proposal:" + proposal.id : item ? "due:" + item.id : "new-task"}
			data-present=""
			data-manolo-handoff={proposal?.id || base?.proposal || undefined}
			tabIndex={-1}
			className={s.card}
			onSubmit={(event) => {
				event.preventDefault();
				if (!enabled || disabled) return;
				const data = new FormData(event.currentTarget);
				const selection = { provider: model?.provider ?? "", model: model?.model ?? "", requestId };
				const input = {
					title: title.trim(),
					brief,
					...(base ? { base: keyOf(base) } : {}),
					workspace,
					proposal: proposal?.id ?? base?.proposal ?? "",
					requestId,
				};
				if (schedule)
					void act({
						op: "schedule",
						...input,
						due: new Date(field(data, "due")).getTime(),
						repeat: field(data, "repeat") as "once" | "daily" | "weekly",
					});
				else
					void act({
						op: "prepare",
						...input,
						...selection,
						...(routing !== undefined ? {routing} : {}),
						original: base?.original ?? original.brief,
						context: String(data.get("context") ?? ""),
						...(data.has("isolation") && field(data,"isolation") !== "auto" ? {worktree:field(data,"isolation") === "yes"} : {}),
						...(item
							? { scheduled: { id: item.id, revision: item.revision } }
							: base?.item
								? { scheduled: { id: base.item, revision: base.occurrence } }
								: {}),
					});
			}}
		>
			<small>{item ? "Scheduled task" : "Task for approval"} · Not started</small>
			<h3>{title}</h3>
			{rationale}
			{title !== brief && <p>{brief}</p>}
			{problem && (
				<p role="alert">
					{problem}
					{item || base?.item ? " Check project access in Coding, then reopen this run." : ""}
				</p>
			)}
			{access === "shared" && <SharedNotice />}
			{checking && <p role="status">Checking this project’s available models…</p>}
			{failure && (
				<div role="alert">
					<p>{failure}</p>
					<button type="button" disabled={disabled} onClick={retry}>
						Check again
					</button>
				</div>
			)}
			{workspace && current && !failure && catalog && !catalog.length && (
				<div role="alert">
					<p>No models are available for this project. Check the provider in Coding, then check again.</p>
					<button type="button" disabled={disabled} onClick={retry}>
						Check again
					</button>
				</div>
			)}
			<details
				className={s.options}
				open={expanded}
				onToggle={(event) => setExpanded(event.currentTarget.open)}
			>
				<summary>{item ? "Execution options" : "Edit task"}</summary>
				{!item && !base?.item && (
					<>
						<label>
							Task title
							<input name="title" required maxLength={100} value={title} onChange={(e) => rename(e.target.value)} />
						</label>
						<label>
							{steering ? "Steer the plan · update the scope for review" : "Brief to send"}
							<textarea autoFocus={steering} required name="brief" maxLength={8000} value={brief} onChange={(e) => revise(e.target.value)} />
						</label>
					</>
				)}
				{!schedule && (
					<label>
						Relevant context · optional, shared only after approval
						<textarea name="context" maxLength={2000} defaultValue={base?.context ?? proposal?.context} />
					</label>
				)}
				<label>
					Coding project
					<select
						value={workspace}
						disabled={!!item || !!base?.item}
						onChange={(event) => setWorkspace(event.target.value)}
					>
						<option value="">Choose a project</option>
						{projects.map((p) => (
							<option key={p.workspace} value={p.workspace} disabled={!permitted(p.task)}>
								{p.name}{routing !== undefined && p.machine ? ` · machine ${p.machine.slice(-6)}` : ""}
								{p.workspace === general ? " · General" : ""} · {p.workspace.slice(-6)}
								{p.task === "shared" && routing !== undefined ? " · shared, private required" : (p.task ?? "ready") === "ready" ? "" : ` · ${taskAccessLabel[p.task ?? "unavailable"]}`}
							</option>
						))}
					</select>
				</label>
				{!item && !base?.item && (
					<label>
						Start
						<select
							name="start"
							value={schedule ? "later" : "now"}
							onChange={(event) => setSchedule(event.target.value === "later")}
						>
							<option value="now">Now</option>
							<option value="later">Schedule for review</option>
						</select>
					</label>
				)}
				{schedule ? (
					<>
						<label>
							First review
							<input
								name="due"
								type="datetime-local"
								max="9999-12-30T23:59"
								required
								defaultValue={proposal?.when ? local(proposal.when) : ""}
							/>
						</label>
						<label>
							Repeat
							<select name="repeat" defaultValue={proposal?.repeat}>
								<option value="once">Once</option>
								<option value="daily">Every 24 hours</option>
								<option value="weekly">Every 7 days</option>
							</select>
						</label>
						<small>Each occurrence waits for plan approval.</small>
					</>
				) : (
					<>
						{routing !== undefined && <label>Worktree · machine follows project ({chosen?.machine || "choose a project"})
							<select name="isolation" defaultValue={base?.route ? base.route.worktree ? "yes" : "no" : "auto"}>
								<option value="auto">Use policy</option><option value="yes">New isolated worktree</option><option value="no">Existing folder</option>
							</select></label>}
						<label>
							Execution model
							<select required disabled={!!unavailable} value={pick} onChange={(event) => setPick(event.target.value)}>
								<option value="">{unavailable || "Choose model"}</option>
								{!unavailable && <option value="default">Auto · recommend for task</option>}
								{catalog?.map((row, i) => (
									<option key={i} value={i}>
										{row.model} · {row.providerName}
										{row.reasoning ? " · medium" : ""}
									</option>
								))}
							</select>
						</label>

					</>
				)}
			</details>
			<small>
				{projects.find((p) => p.workspace === workspace)?.name || "Choose project"} ·{" "}
				{schedule
					? "Schedule for approval"
					: model
						? model.model + " · " + model.providerName
						: pick === "default"
							? "Auto"
							: unavailable || "Choose model"}
			</small>
			{!schedule && <small>Preparing a plan does not start a session.</small>}
			<div className={s.actions}>
				<button className={s.primary} disabled={!enabled || disabled}>
					{schedule ? "Schedule task" : routing !== undefined ? "Replan" : "Prepare plan"}
				</button>
				<button type="button" onClick={close}>
					Close
				</button>
			</div>
		</form>
	);
}
