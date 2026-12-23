import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useHeld, useAction } from "@earendil-works/pi-roam/v1/web";
import { Orchestration, type BoardView, type Command, type Model, type Project } from "./contract.ts";
import type { Proposal } from "./coordinator.ts";
import { Chat } from "./chat.tsx";
import s from "./web.module.css";

const noRead = [] as const;
const date = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const local = (ms: number) => new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
const field = (data: FormData, key: string) => String(data.get(key) ?? "").trim();
type Editor =
	| { kind: "new" }
	| { kind: "review"; proposal: Proposal }
	| { kind: "run"; item: BoardView["items"][number] };
type Props = {
	tab: string;
	projects: Project[];
	coding: (id: string) => string;
	onCounts: (waiting: number, scheduled: number) => void;
	context: string;
};

export function Tasks({ tab, projects, coding, onCounts, context }: Props) {
	const hold = useHeld(Orchestration, {}, noRead);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const read = useAction(held),
		write = useAction(held);
	const epoch = useRef(0);
	const [view, setView] = useState<BoardView>();
	const [editor, setEditor] = useState<Editor>();
	const [open, setOpen] = useState(false);
	const [stale, setStale] = useState(false);
	const [message, setMessage] = useState("");
	const refresh = useEffectEvent(async () => {
		if (!held || write.pending || document.hidden) return;
		const n = epoch.current;
		const result = await read.overlap((ctx) => held.plain.read(ctx));
		if (n !== epoch.current) return;
		if (result.kind === "done") {
			setView(result.value);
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
		setEditor(undefined);
		setMessage("");
	}, [tab]);
	const due = view?.items.filter((task) => task.state === "due").length ?? 0;
	useEffect(() => {
		onCounts(due + (view?.proposals.length ?? 0), (view?.items.length ?? 0) - due);
	}, [view, due, onCounts]);
	async function act(command: Command) {
		if (!held || write.pending || stale) return;
		const n = ++epoch.current;
		setMessage("");
		const answer = await write.run((ctx) => held.plain.act(command, ctx));
		if (n !== epoch.current) return;
		if (answer.kind !== "done") {
			setMessage("Could not confirm the change. Inspect Schedule and Coding before trying again.");
			return;
		}
		setView(answer.value);
		setEditor(undefined);
		if (command.op === "setup") setOpen(true);
		if (command.op === "schedule") setMessage("Saved in Schedule. You choose when to run it.");
		if (command.op === "now" || command.op === "run")
			setMessage("See Tasks for progress and Schedule for the dispatch receipt.");
	}
	if (!held || !view)
		return <small>{stale || hold.kind === "failed" ? "Task board unavailable." : "Connecting to Manolo…"}</small>;
	const { main, items, proposals, runs } = view;
	const busy = stale || write.pending;
	const today = tab === "Today";
	const sessions = projects.flatMap((p) => p.sessions);
	const visible = tab === "Schedule" ? items : today ? items.filter((i) => i.state === "due") : [];
	const projectName = (id: string) => projects.find((p) => p.workspace === id)?.name ?? "Unavailable project";
	return (
		<>
			{stale && <p role="alert">Task board may be out of date. Reconnecting…</p>}
			{main.state === "ready" ? (
				<>
					{open ? (
						<Chat
							key={main.session}
							session={main.session}
							href={coding(main.session)}
							context={`${tab} · ${context} · ${due} tasks due · ${proposals.length} proposals`}
						/>
					) : (
						<button className={s.talk} onClick={() => setOpen(true)}>
							Message Manolo
						</button>
					)}
				</>
			) : main.state === "new" ? (
				<section className={s.card}>
					<h3>Talk to Manolo</h3>
					<p>
						One private conversation across these views and Coding. Set it up with a general-purpose project, feedback
						and task handoffs. No message is sent.
					</p>
					<button className={s.primary} disabled={busy} onClick={() => void act({ op: "setup" })}>
						Start my conversation
					</button>
				</section>
			) : (
				<p role="alert">
					Main conversation unavailable or setup incomplete. Check the private Manolo project in Coding. No replacement
					was created.
				</p>
			)}
			{message && <p role="status">{message}</p>}
			{write.error && <p role="alert">{write.error}</p>}
			{tab !== "Conversations" && (
				<>
					<div className={s.bar}>
						{tab === "Tasks" ? (
							<small>Start a new session or inspect existing work below.</small>
						) : (
							<h2>{tab === "Schedule" ? "Task schedule" : "Tasks"}</h2>
						)}
						<button disabled={busy || !projects.length} onClick={() => setEditor({ kind: "new" })}>
							New task
						</button>
					</div>
					{editor && (
						<TaskForm
							key={editor.kind === "new" ? "new" : editor.kind === "review" ? editor.proposal.id : editor.item.id}
							editor={editor}
							projects={projects}
							general={main.workspace}
							disabled={busy}
							act={act}
							close={() => setEditor(undefined)}
						/>
					)}
					{today &&
						proposals.map((p) => (
							<article key={p.id} className={s.card}>
								<small>Proposed by Manolo · not started</small>
								<h3>{p.title}</h3>
								<p>{p.brief}</p>
								<small>
									{p.project || "General"} · {p.model || "Choose model"} · {p.when ? date(p.when) : "Now"} · {p.repeat}
								</small>
								<div className={s.actions}>
									<button
										disabled={busy}
										className={s.primary}
										onClick={() => setEditor({ kind: "review", proposal: p })}
									>
										Review handoff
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
	disabled,
	act,
	close,
}: {
	editor: Editor;
	projects: Project[];
	general: string;
	disabled: boolean;
	act: (cmd: Command) => Promise<void>;
	close: () => void;
}) {
	const hold = useHeld(Orchestration, {}, noRead);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const { overlap } = useAction(held);
	const proposal = editor.kind === "review" ? editor.proposal : undefined;
	const item = editor.kind === "run" ? editor.item : undefined;
	const matches = projects.filter((p) => p.name === proposal?.project);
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
	const enabled = projects.some((p) => p.workspace === workspace) && (schedule || !!model || pick === "default");
	return (
		<form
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
					title: field(data, "title"),
					brief: field(data, "brief"),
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
			<h3>{item ? "Review this occurrence" : proposal ? "Review handoff" : "New task"}</h3>
			<label>
				Task title
				<input name="title" required readOnly={!!item} maxLength={100} defaultValue={item?.title ?? proposal?.title} />
			</label>
			<label>
				Brief to send
				<textarea
					required
					name="brief"
					readOnly={!!item}
					maxLength={8000}
					defaultValue={item?.brief ?? proposal?.brief}
				/>
			</label>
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
					<small>
						Run now creates a private session and sends this brief immediately using the project’s tools and
						permissions. This may incur model charges.
					</small>
				</>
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
