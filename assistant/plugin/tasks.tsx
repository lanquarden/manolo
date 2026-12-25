import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { useHeld, useAction } from "@earendil-works/pi-roam/v1/web";
import { Orchestration, type BoardView, type Command, type Model, type Project } from "./contract.ts";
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

export function Tasks({ tab, projects, coding, onSteer, onCounts, reports, remind, goToday, target, cancel }: Props) {
	const hold = useHeld(Orchestration, {}, noRead);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const read = useAction(held),
		write = useAction(held);
	const epoch = useRef(0);
	const [view, setView] = useState<BoardView>();
	const [editor, setEditor] = useState<Editor>();

	// Polls and mutation responses are complete snapshots, never append events.
	const writing = useRef(false);
	function reconcile(next: BoardView) {
		const proposals = new Map(next.proposals.map((p) => [p.id, p]));
		setView({ ...next, proposals: [...proposals.values()] });
		setEditor((open) => {
			if (open?.kind === "review" && !proposals.has(open.proposal.id)) return undefined;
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
	const due = view?.items.filter((task) => task.state === "due").length ?? 0;
	useEffect(() => {
		onCounts(
			due +
				(view?.proposals.length ?? 0) +
				(view?.guidance.length ?? 0) +
				(view?.links.filter((l) => l.state === "ready").length ?? 0),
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
			setMessage("Could not confirm the change. Inspect Schedule and Coding before trying again.");
			return false;
		}
		reconcile(answer.value);
		setEditor(undefined);
		if (command.op === "steer" || command.op === "steerImages") {
			onSteer(command.id);
			setMessage("Guidance sent to the task session.");
		}
		if (command.op === "schedule") setMessage("Saved in Schedule. You choose when to run it.");
		if (command.op === "now" || command.op === "run")
			setMessage("See Tasks for progress and Schedule for the dispatch receipt. Verify submission before retrying.");
		return true;
	}
	if (!held || !view)
		return <small>{stale || hold.kind === "failed" ? "Task board unavailable." : "Connecting to Manolo…"}</small>;
	const { main, items, proposals, runs, links, guidance } = view;
	const rationale = (id: string) => links
		.filter((l) => l.proposal === id)
		.map((l) => (
			<p key={l.source}>
				Unverified {l.suggestion.relationship} suggestion from{" "}
				<a href={coding(l.sourceSession)}>{l.sourceTitle}</a> · {l.suggestion.rationale}
			</p>
		));
	const busy = stale || write.pending;
	const today = tab === "Today";
	const visible = items.filter(
		(i) => (tab === "Schedule" || (today && i.state === "due")) && !(editor?.kind === "run" && editor.item.id === i.id),
	);
	const projectName = (id: string) => projects.find((p) => p.workspace === id)?.name ?? "Unavailable project";
	return (
		<>
			{stale && <p role="alert">Task board may be out of date. Reconnecting…</p>}
			{main.state === "incomplete" ? (
				<p role="alert">Check the private Manolo project in Coding. Setup incomplete.</p>
			) : (
				<Chat
					active={today}
					reports={reports}
					session={main.session}
					href={main.session ? coding(main.session) : ""}
					busy={busy}
					setup={() => act({ op: "setup" })}
					remind={(draft) => {
						setEditor(undefined);
						goToday();
						remind(draft);
					}}
					task={(title, brief) => {
						goToday();
						setEditor({ kind: "new", title, brief });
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
				/>
			)}
			{today &&
				guidance.map((g) => (
					<form
						className={s.card}
						key={g.id}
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
			{today &&
				links
					.filter((l) => l.state === "ready" || l.state === "linked" || l.state === "scheduled")
					.map((l) => (
						<article
							key={JSON.stringify([l.source, l.target, l.proposal, l.item, l.suggestion.goal])}
							className={s.card}
						>
							{l.state === "ready" && (
								<strong role="status">Blocker ready for reassessment · verify before steering</strong>
							)}
							<p>
								<a href={coding(l.sourceSession)}>{l.sourceTitle}</a>{" "}
								{l.suggestion.relationship === "blocking" ? "depends on" : "suggested"}{" "}
								{l.targetSession ? <a href={coding(l.targetSession)}>{l.targetTitle}</a> : l.targetTitle} · {l.state}
							</p>
							<small>Task rationale (unverified) · {l.suggestion.rationale}</small>
						</article>
					))}
			{today && running.length > 0 && (
				<small role="status">Running · {running.map((run) => run.title).join(" · ")}</small>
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
			{message && <p role="status">{message}</p>}
			{write.error && <p role="alert">{write.error}</p>}
			{tab !== "Conversations" && (
				<>
					{tab === "Schedule" && visible.length > 0 && <h2>Task schedule</h2>}
					{today && editor?.kind === "new" && main.state === "new" && !projects.length ? (
						<article className={s.card}>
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
								Create private project for review
							</button>
							<button onClick={() => setEditor(undefined)}>Cancel</button>
						</article>
					) : null}
					{(today || (tab === "Schedule" && editor?.kind === "run")) &&
						editor &&
						(editor.kind !== "new" || projects.length > 0) && (
							<TaskForm
								key={
									editor.kind === "new" ? editor.brief : editor.kind === "review" ? editor.proposal.id : editor.item.id
								}
								editor={editor}
								projects={projects}
								general={main.workspace}
								rationale={editor.kind === "review" && rationale(editor.proposal.id)}
								disabled={busy}
								act={act}
								close={() => setEditor(undefined)}
							/>
						)}
					{today &&
						proposals.filter((p) => editor?.kind !== "review" || editor.proposal.id !== p.id).map((p) => (
							<article key={p.id} data-manolo-handoff={p.id} tabIndex={-1} className={s.card}>
								<small>Awaiting handoff review · not started</small>
								<h3>{p.title}</h3>
								{rationale(p.id)}
								<p>{p.brief}</p>
								<small>
									{projects.find((row) => row.workspace === p.project)?.name || p.project || "General"} ·{" "}
									{p.model || "Choose model"} · {p.when ? date(p.when) : "Now"} · {p.repeat}
								</small>
								<div className={s.actions}>
									<button
										disabled={busy}
										className={s.primary}
										onClick={() => setEditor({ kind: "review", proposal: p })}
									>
										Review task
									</button>
									<button disabled={busy} onClick={() => void act({ op: "decline", id: p.id })}>
										Decline
									</button>
								</div>
							</article>
						))}
					{visible.map((item) => {
						const { id, revision } = item;
						return (
							<article className={s.card} key={id}>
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

function TaskForm({
	editor,
	projects,
	general,
	rationale,
	disabled,
	act,
	close,
}: {
	editor: Editor;
	projects: Project[];
	general: string;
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
	const matches = projects.filter((p) => p.workspace === proposal?.project || p.name === proposal?.project);
	const [workspace, setWorkspace] = useState(
		item?.workspace ?? (proposal?.project ? (matches.length === 1 ? matches[0].workspace : "") : general),
	);
	const [schedule, setSchedule] = useState(Boolean(proposal?.when || (proposal && proposal.repeat !== "once")));
	const [catalog, setCatalog] = useState<Model[]>();
	const [pick, setPick] = useState("");
	const [requestId] = useState(() => crypto.randomUUID());
	useEffect(() => {
		setCatalog(undefined);
		setPick("");
		if (!held || !workspace || schedule) return;
		let closed = false;
		void overlap((ctx) => held.plain.models({ workspace }, ctx)).then((answer) => {
			if (closed) return;
			const rows = answer.kind === "done" ? answer.value : [];
			setCatalog(rows);
			const suggested = rows.findIndex((m) => m.provider === proposal?.provider && m.model === proposal?.model);
			setPick(suggested >= 0 ? String(suggested) : proposal?.model ? "" : "default");
		});
		return () => {
			closed = true;
		};
	}, [held, workspace, overlap, schedule, proposal]);
	const model = catalog?.[Number.parseInt(pick, 10)];
	const enabled =
		!!title.trim() &&
		!!brief.trim() &&
		projects.some((p) => p.workspace === workspace) &&
		(schedule || !!model || pick === "default");
	return (
		<form
			data-manolo-handoff={proposal?.id}
			tabIndex={-1}
			className={s.card}
			onSubmit={(event) => {
				event.preventDefault();
				if (!enabled || disabled) return;
				const data = new FormData(event.currentTarget);
				const selection = { provider: model?.provider ?? "", model: model?.model ?? "", requestId };
				if (item) {
					void act({ op: "run", id: item.id, revision: item.revision, ...selection });
					return;
				}
				const input = {
					title: title.trim(),
					brief: brief.trim(),
					workspace,
					proposal: proposal?.id ?? "",
					requestId,
				};
				if (schedule)
					void act({
						op: "schedule",
						...input,
						due: new Date(field(data, "due")).getTime(),
						repeat: field(data, "repeat") as "once" | "daily" | "weekly",
					});
				else void act({ op: "now", ...input, ...selection });
			}}
		>
			<small>{item ? "Scheduled task" : "Task for approval"} · Not started</small>
			<h3>{title}</h3>
			{rationale}
			{title !== brief && <p>{brief}</p>}
			<details className={s.options} open={!workspace || !!proposal?.model || schedule}>
				<summary>{item ? "Execution options" : "Edit task"}</summary>
				{!item && (
					<>
						<label>
							Task title
							<input name="title" required maxLength={100} value={title} onChange={(e) => rename(e.target.value)} />
						</label>
						<label>
							Brief to send
							<textarea required name="brief" maxLength={8000} value={brief} onChange={(e) => revise(e.target.value)} />
						</label>
					</>
				)}
				<label>
					Coding project
					<select value={workspace} disabled={!!item} onChange={(event) => setWorkspace(event.target.value)}>
						<option value="">Choose a project</option>
						{projects.map((p) => (
							<option key={p.workspace} value={p.workspace}>
								{p.name}
								{p.workspace === general ? " · General" : ""} · {p.workspace.slice(-6)}
							</option>
						))}
					</select>
				</label>
				{!item && (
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
						<small>Choose the execution model and confirm each run when it comes due.</small>
					</>
				) : (
					<>
						<label>
							Execution model
							<select required value={pick} onChange={(event) => setPick(event.target.value)}>
								<option value="">Choose model</option>
								<option value="default">Project default</option>
								{catalog?.map((row, i) => (
									<option key={i} value={i}>
										{row.model} · {row.providerName}
										{row.reasoning ? " · medium" : ""}
									</option>
								))}
							</select>
						</label>
						{workspace && catalog && !catalog.length && (
							<small>No explicit model listed. Check your provider in Coding.</small>
						)}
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
							? "Project default"
							: "Choose model"}
			</small>
			{!schedule && (
				<small>Starts a private session with this project’s tools and permissions. Model charges may apply.</small>
			)}
			<div className={s.actions}>
				<button className={s.primary} disabled={!enabled || disabled}>
					{schedule ? "Schedule task" : "Run now"}
				</button>
				<button type="button" onClick={close}>
					Close
				</button>
			</div>
		</form>
	);
}
