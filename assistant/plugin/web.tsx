import { Stage } from "./stage.tsx";
import { Usage } from "./usage-web.tsx";
import { defineFacet, type SessionId, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { CodingApp } from "@earendil-works/pi-roam/v1/coding";
import {
	appView,
	homePath,
	useAction,
	useHeld,
	useLinkHref,
	useLinks,
	useMe,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { type HomeTileProps, homePart, type PixelGlyph } from "@earendil-works/pi-roam/v1/web/home";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type Action, Dashboard, Overview, type Plan, type Project } from "./contract.ts";
import { ConversationChoice } from "@earendil-works/pi-roam/v1/sessions";
import { useMainConversation } from "@earendil-works/pi-roam/v1/web/sessions";
import { reconcile, steer as sentSteer, type Scene, type Sky } from "./constellation.ts";
import { type Tier, type Finish, visualTier } from "./satellites.ts";
import { Orbit, Key, FinishPicker } from "./orbit.tsx";
import { ManoloIcon } from "./pulse.tsx";
import { registerRequestViews, RequestCard } from "./requests-web.tsx";
import { TaskReports } from "./reports.ts";
import { TaskTracking } from "./tracking.tsx";
import type { ReminderDraft } from "./prompt.ts";
import type { Destination } from "./chat.tsx";
import { Instructions } from "./instructions.tsx";
import { Tasks } from "./tasks.tsx";
import { Coordinator } from "./coordinator.ts";
import { ForumIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { labels } from "./requests.ts";
import { assistant } from "./plugin.ts";
import s from "./web.module.css";

export default defineFacet((_host, self) => {
	registerRequestViews(self);
	thingPage(self, TaskReports, { title: labels.message("report"), icon: ForumIcon, views: [], configuration: true });
	thingPage(self, Coordinator, {
		title: labels.message("coordinate"),
		icon: ForumIcon,
		views: [],
		configuration: true,
	});
	appView(self, { id: Overview, title: labels.message("app"), component: Manolo, icon: ManoloIcon });
	homePart(self, { slot: "tile", part: assistant.id("home-tile"), component: ManoloTile });
});

/** Manolo's icon on Home's tile beside Coding: a pixel M in the logo's colours. */
const MARK: PixelGlyph = {
	columns: 7,
	cells: [
		[0, 0, "coral"],
		[0, 6, "blue"],
		[1, 0, "coral"],
		[1, 1, "yellow"],
		[1, 5, "yellow"],
		[1, 6, "blue"],
		[2, 0, "blue"],
		[2, 2, "cyan"],
		[2, 4, "cyan"],
		[2, 6, "yellow"],
		[3, 0, "blue"],
		[3, 6, "yellow"],
		[4, 0, "cyan"],
		[4, 6, "cyan"],
	],
};

/**
 * Manolo as Home's tile beside Coding (Home's one tile slot; the first tile part in plugin order
 * is drawn, and Manolo's Chord name sorts before onboarding's). Tells Home before the page
 * paints; only an owner sees it because the app admits owners only.
 */
function ManoloTile({ onTile }: HomeTileProps) {
	const { t } = useMessages(labels);
	const me = useMe();
	const shown = me?.kind === "person" && me.owner;
	const title = t("app");
	useLayoutEffect(() => {
		onTile(shown ? { title, glyph: MARK, path: homePath([], Overview) } : null);
	}, [onTile, shown, title]);
	return null;
}

const noRead = [] as const;
const tabs = ["Today", "Tasks", "Conversations", "Schedule", "Usage"] as const;
const date = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const field = (form: FormData, key: string) => String(form.get(key) ?? "").trim();
const status = { idle: "Idle", busy: "Working", failed: "Failed", stopped: "Stopped", unknown: "Unknown" };

const modelFields = ["model", "archived"] as const;
function Selection({ session, report }: { session: SessionId; report: (s: string, t: Tier) => void }) {
	const main = useMainConversation(session);
	const choice = useHeld(
		ConversationChoice,
		main.kind === "ready" ? { session, conversation: main.main } : undefined,
		modelFields,
	);
	const model = choice.kind === "ready" && !choice.held.data.archived ? choice.held.data.model : null;
	const tier = visualTier(model?.model);
	useLayoutEffect(() => {
		report(session, tier);
		return () => report(session, 0);
	}, [report, session, tier]);
	return <bdi title={model ? `${model.provider} / ${model.model}` : undefined}>{model?.model || "Model ?"}</bdi>;
}

function Manolo() {
	const [finish, changeFinish] = useState<Finish>("Jade");
	const [tiers, setTiers] = useState(new Map<string, Tier>());
	const reportTier = useCallback(
		(session: string, tier: Tier) =>
			setTiers((prev) => {
				if ((prev.get(session) ?? 0) === tier) return prev;
				const next = new Map(prev);
				if (tier) next.set(session, tier);
				else next.delete(session);
				return next;
			}),
		[],
	);
	const [scene, setScene] = useState<Scene>();
	const onSky = useCallback((sky: Sky | undefined) => {
		const now = performance.now();
		setScene((prev) => (sky ? reconcile(prev, sky, now) : undefined));
	}, []);
	const hold = useHeld(Dashboard, {}, noRead);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const read = useAction(held);
	const write = useAction(held);
	const href = useLinkHref();
	const links = useLinks();
	const coding = (id: string) =>
		links.href({ kind: "workspace", workspace: id as WorkspaceId }, { kind: "app", app: CodingApp });
	const [dock,setDock]=useState<HTMLDivElement|null>(null);
	const [tab, show] = useState<(typeof tabs)[number]>("Today");
	const [projects, setProjects] = useState<Project[]>([]);
	const [plan, setPlan] = useState<Plan>();
	const [draft, preview] = useState<ReminderDraft & { id?: string }>();
	const [changes, change] = useState<ReminderDraft>();
	const shown = changes ?? draft;
	const [reports, showReports] = useState(false);
	const [target, steer] = useState<Destination>();
	const [notice, setNotice] = useState("");
	const [offline, setOffline] = useState(false);
	const [editor, edit] = useState<"reminder" | "conversation" | "project" | null>(null);
	const [inspecting, inspect] = useState("");
	const [selected, select] = useState("");
	const [filter, search] = useState("");
	const epoch = useRef(0);
	const [requests, setRequests] = useState<Set<string>>(new Set());
	const pending = useCallback(
		(session: string, value: boolean) =>
			setRequests((previous) => {
				if (previous.has(session) === value) return previous;
				const next = new Set(previous);
				if (value) next.add(session);
				else next.delete(session);
				return next;
			}),
		[],
	);

	const refresh = useEffectEvent(async () => {
		if (!held || write.pending || document.hidden) return;
		const revision = ++epoch.current;
		const result = await read.overlap((ctx) => Promise.all([held.plain.read(ctx), held.plain.projects(ctx)]));
		if (revision !== epoch.current) return;
		if (result.kind === "done") {
			setPlan(result.value[0]);
			setProjects(result.value[1]);
			setOffline(false);
		} else if (result.kind === "failed") setOffline(true);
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

	async function submit(input: Action | { op: "project"; name: string } | { op: "conversation"; form: FormData }) {
		if (!held || write.pending) return;
		const revision = ++epoch.current;
		setNotice("");
		const result = await write.run(async (ctx) => {
			if (input.op === "project") return held.plain.createProject({ name: input.name }, ctx);
			if (input.op === "conversation") {
				const { form } = input;
				return held.plain.createChannel(
					{
						name: field(form, "name"),
						workspace: field(form, "workspace"),
						channel: field(form, "channel") as "Telegram" | "WhatsApp",
						scope: field(form, "scope") as "DM" | "Group",
						instructions: field(form, "instructions"),
					},
					ctx,
				);
			}
			return held.plain.mutate(input, ctx);
		});
		if (revision !== epoch.current || result.kind !== "done") return;
		const value = result.value;
		if ("items" in value) {
			setPlan(value);
			if (input.op === "create") show(input.due > Date.now() ? "Schedule" : "Today");
		} else {
			if ("workspace" in value) select(value.workspace);
			setNotice(
				"configured" in value
					? value.configured
						? "Session created with instructions."
						: "Could not confirm instructions. Inspect the new session in Coding before use."
					: "Project created. You can now add a conversation.",
			);
			search("");
			edit(null);
			const updated = await read.overlap((ctx) => held.plain.projects(ctx));
			if (revision === epoch.current && updated.kind === "done") setProjects(updated.value);
			return;
		}
		edit(null);
	}

	const [taskCounts, counts] = useState({ waiting: 0, scheduled: 0, main: "", running: 0 });
	const [history, setHistory] = useState<HTMLDivElement | null>(null);
	const all = [...new Map(projects.flatMap((p) => p.sessions).map((row) => [row.session, row])).values()];
	const conversation = (row: (typeof all)[number]) => row.channel || row.session === taskCounts.main;
	const sessions = all.filter(conversation);
	const isBusy = (row: (typeof sessions)[number]) => row.run === "busy" || (row.busy > 0 && row.run !== "failed");
	const working = sessions.filter(isBusy);
	// The directory is sampled independently. Do not keep showing a vanished worker as running.
	const currentScene = useMemo(
		() =>
			!offline && scene
				? {
						...scene,
						seats: scene.seats.map((star) => {
							const row = projects.flatMap((p) => p.sessions).find((r) => r.session === star.session);
							return (star.state === "running" || star.state === "idle") && (!row || row.run === "unknown")
								? { ...star, state: "unknown" as const }
								: star;
						}),
					}
				: undefined,
		[offline, scene, projects],
	);
	const failed = sessions.filter((row) => row.run === "failed");
	const due = plan?.items.filter((item) => item.state === "due") ?? [];
	const updateCounts = useCallback(
		(waiting: number, scheduled: number, main: string, running: number) =>
			counts((prev) =>
				prev.waiting === waiting && prev.scheduled === scheduled && prev.main === main && prev.running === running
					? prev
					: { waiting, scheduled, main, running },
			),
		[],
	);
	const [attention, setAttention] = useState(0);
	const [focusTask, focus] = useState("");
	const waiting =
		(plan?.drafts.length ?? 0) +
		attention +
		taskCounts.waiting +
		due.length +
		all.filter((row) => requests.has(row.session)).length;
	const disabled = write.pending || !held || offline;
	const [feedbackSession, setFeedbackSession] = useState<string>();
	function goToday(feedback?: string) {
		setFeedbackSession(feedback);
		steer(undefined);
		show("Today");
		showReports(false);
		edit(null);
		setNotice("");
		requestAnimationFrame(() => {
			const input = document.querySelector<HTMLTextAreaElement>("[data-manolo-chat] textarea");
			if (!feedback) input?.focus();
			(feedback ? document.getElementById(`feedback-${feedback}`) : input)?.scrollIntoView({ block: "center" });
		});
	}
	const channelTab = tab === "Conversations";
	const create = (form: FormData) => {
		const when = field(form, "when");
		const choices = field(form, "choices")
			.split("\n")
			.map((v) => v.trim())
			.filter(Boolean);
		if (choices.length > 6 || new Set(choices).size !== choices.length || choices.some((v) => v.length > 80)) {
			setNotice("Use up to six different choices of 80 characters or less.");
			return;
		}
		void submit({
			op: "create",
			...(draft?.id ? { draft: draft.id } : {}),
			title: field(form, "title"),
			detail: field(form, "detail"),
			choices,
			sourceSession: field(form, "source"),
			due: when ? new Date(when).getTime() : Date.now(),
			repeat: field(form, "repeat") as "once" | "daily" | "weekly",
		});
	};
	if (hold.kind === "unavailable" || hold.kind === "failed")
		return <main className={s.page}>Manolo is available to the signed-in owner only.</main>;
	const rows = (items: typeof sessions, controls = false) =>
		items.map((row) => (
			<div key={row.session}>
				<div className={s.row}>
					<a href={coding(row.session)}>
						<span>
							{row.session === taskCounts.main ? "Main assistant · " : ""}
							{row.name || "Untitled session"}{" "}
						</span>
						<small data-state={isBusy(row) ? "busy" : row.run}>{isBusy(row) ? "Working" : status[row.run]} ↗</small>
					</a>
					{controls && (
						<button
							aria-expanded={inspecting === row.session}
							onClick={() => inspect(inspecting === row.session ? "" : row.session)}
						>
							Instructions
						</button>
					)}
				</div>
				{controls && inspecting === row.session && <Instructions session={row.session} />}
			</div>
		));
	return (
		<main className={s.page} data-manolo="">
			<div className={s.shell} data-today={tab==="Today"?"":undefined} data-wide={tab === "Tasks" || tab === "Usage" ? "yes" : undefined}>
				<header>
					<strong>Manolo</strong>
					{document.documentElement.dataset.manoloAdmin === "true" && (
						<a href="/__manolo/admin" target="_blank" rel="noopener noreferrer">Administration ↗</a>
					)}
					<a href={href(homePath([], CodingApp))}>Open Coding ↗</a>
				</header>
				<nav aria-label="Manolo">
					{tabs.map((name) => (
						<button
							key={name}
							aria-current={tab === name ? "page" : undefined}
							onClick={() => {
								setFeedbackSession(undefined);
								if (name === "Today") steer(undefined);
								show(name);
								showReports(false);
								focus("");
								edit(null);
								setNotice("");
							}}
						>
							{name}
						</button>
					))}
				</nav>
				<Stage today={tab==="Today"}>
				{offline && <p role="alert">Couldn’t refresh. The last snapshot may be outdated. Retrying…</p>}
				{tab === "Usage" ? <Usage /> : !plan || !held ? (
					<p role="status">Connecting…</p>
				) : (
					<>
						{tab === "Today" && (
							<section className={s.hero}>
								<div className={s.orbitTheme}>
									<FinishPicker finish={finish} change={changeFinish} />
								</div>
								<button
									className={s.pulse}
									aria-label="Inspect activity"
									onClick={() => {
										search("");
										show("Conversations");
										edit(null);
									}}
								>
									<Orbit
										finish={finish}
										tiers={tiers}
										scene={currentScene}
										working={working.length > 0 || taskCounts.running > 0}
										waiting={waiting > 0}
										blocked={failed.length > 0}
									/>
								</button>
								{currentScene && (
									<Key
										scene={currentScene}
										model={(s) =>
											s.session && all.some((row) => row.session === s.session) ? (
												<Selection report={reportTier} session={s.session as SessionId} />
											) : (
												"Model ?"
											)
										}
										open={(id) => {
											focus(id);
											show("Tasks");
										}}
									/>
								)}
								<h1>
									{waiting
										? `${waiting} ${waiting === 1 ? "thing needs" : "things need"} you`
										: working.length || taskCounts.running
											? "Work in progress"
											: failed.length
												? "Check your sessions"
												: "All caught up"}
								</h1>
								<p>
									{[
										working.length ? `${working.length} working` : "",
										taskCounts.running
											? `${taskCounts.running} ${taskCounts.running === 1 ? "task" : "tasks"} running`
											: "",
										taskCounts.scheduled + plan.items.length - due.length
											? `${taskCounts.scheduled + plan.items.length - due.length} scheduled`
											: "",
										failed.length ? `${failed.length} failed` : "",
									]
										.filter(Boolean)
										.join(" · ")}
								</p>
							</section>
						)}
						<Tasks dock={dock}
							tab={tab}
							projects={projects}
							coding={coding}
							onCounts={updateCounts}
							onSteer={(id) => {
								const start = performance.now();
								setScene((prev) => prev && sentSteer(prev, id, start));
							}}
							reports={() => {
								show("Today");
								showReports(true);
								edit(null);
							}}
							goToday={goToday}
							remind={(value) => {
								change(undefined);
								preview(value);
								edit("reminder");
							}}
							target={target}
							cancel={() => steer(undefined)}
						/>
						<TaskTracking
							tab={tab}
							projects={projects}
							coding={coding}
							focusTask={focusTask}
							reports={reports}
							dismissReports={() => showReports(false)}
							steer={(task) => {
								setFeedbackSession(undefined);
								showReports(false);
								steer(task);
								show("Today");
								edit(null);
								requestAnimationFrame(() => {
									const input = document.querySelector<HTMLTextAreaElement>("[data-manolo-chat] textarea");
									input?.focus();
									input?.scrollIntoView({ block: "center" });
								});
							}}
							onSky={onSky}
							setAttention={setAttention}
							goToday={goToday}
							openTask={(id) => {
								focus(id);
								show("Tasks");
							}}
						/>
						{tab !== "Tasks" && (
							<>
								{channelTab && (
									<div className={s.bar}>
										<h2>Conversations</h2>
										<div className={s.actions}>
											<button onClick={() => edit("project")}>New project</button>
											<button
												className={s.primary}
												disabled={disabled || !projects.length}
												onClick={() => edit("conversation")}
											>
												New conversation
											</button>
										</div>
									</div>
								)}
								{tab === "Schedule" && <h2>Reminders</h2>}
								{tab === "Today" &&
									plan.drafts.map((d) =>
										editor === "reminder" && draft?.id === d.id ? null : (
											<article data-card={"draft:"+d.id} key={d.id} className={s.card}>
												<small>
													Proposed reminder · {date(d.due)} · {d.repeat}
												</small>
												<h3>{d.title}</h3>
												{d.detail && <p>{d.detail}</p>}
												<div className={s.actions}>
													<button
														className={s.primary}
														onClick={() => {
															change(undefined);
															preview(d);
															edit("reminder");
														}}
													>
														Review reminder
													</button>
													<button disabled={disabled} onClick={() => void submit({ op: "declineDraft", id: d.id })}>
														Decline
													</button>
												</div>
											</article>
										),
									)}
								{notice && <p role="status">{notice}</p>}
								{write.error && <p role="alert">{write.error}</p>}
								{editor && (
									<form
										data-card="editor" data-present="" key={editor === "reminder" ? JSON.stringify(draft) : editor}
										className={s.card}
										onSubmit={(event) => {
											event.preventDefault();
											const form = new FormData(event.currentTarget);
											if (editor === "reminder") create(form);
											else if (editor === "project") void submit({ op: editor, name: field(form, "name") });
											else void submit({ op: editor, form });
										}}
									>
										{editor === "reminder" ? (
											<>
												<small>
													{shown?.choices.length ? "Decision" : "Reminder"} ·{" "}
													{shown && shown.due > Date.now() ? date(shown.due) : "Now"}
													{shown?.repeat !== "once" ? " · " + shown?.repeat : ""}
												</small>
												<h3>{shown?.title}</h3>
												{shown?.detail && <p>{shown.detail}</p>}
												{!!shown?.choices.length && <p>{shown.choices.join(" · ")}</p>}
												<details
													className={s.options}
													onChange={(event) => {
														const form = event.currentTarget.closest("form");
														if (!form) return;
														const data = new FormData(form);
														const when = field(data, "when");
														change({
															title: field(data, "title"),
															detail: field(data, "detail"),
															choices: field(data, "choices").split("\n").filter(Boolean),
															due: when ? new Date(when).getTime() : 0,
															repeat: field(data, "repeat") as ReminderDraft["repeat"],
														});
													}}
												>
													<summary>Edit details</summary>
													<label>
														Reminder or question
														<input
															required
															maxLength={160}
															name="title"
															defaultValue={draft?.title}
															placeholder="What needs a decision?"
														/>
													</label>
													<label>
														Details
														<textarea name="detail" defaultValue={draft?.detail} maxLength={2000} />
													</label>
													<label>
														Choices · one per line
														<textarea
															name="choices"
															defaultValue={draft?.choices.join("\n")}
															placeholder="Leave blank for a Done button"
														/>
													</label>
													<div className={s.actions}>
														<label>
															When · blank for now
															<input
																type="datetime-local"
																name="when"
																defaultValue={
																	draft && draft.due > Date.now()
																		? new Date(draft.due - new Date(draft.due).getTimezoneOffset() * 60000)
																				.toISOString()
																				.slice(0, 16)
																		: ""
																}
																max="9999-12-30T23:59"
															/>
														</label>
														<label>
															Repeat
															<select name="repeat" defaultValue={draft?.repeat}>
																<option value="once">Once</option>
																<option value="daily">Every 24 hours</option>
																<option value="weekly">Every 7 days</option>
															</select>
														</label>
													</div>
													{sessions.length > 0 && (
														<label>
															Related session
															<select name="source">
																<option value="">None</option>
																{sessions.map((row) => (
																	<option key={row.session} value={row.session}>
																		{row.name}
																	</option>
																))}
															</select>
														</label>
													)}
												</details>
											</>
										) : editor === "project" ? (
											<>
												<label>
													Project name
													<input name="name" required maxLength={100} placeholder="Telegram" />
												</label>
												<small>Creates a private Coding project in a new folder on This device.</small>
											</>
										) : (
											<>
												<label>
													Project
													<select name="workspace" defaultValue={selected}>
														{projects.map((p) => (
															<option value={p.workspace} key={p.workspace}>
																{p.name}
															</option>
														))}
													</select>
												</label>
												<label>
													Channel
													<select name="channel">
														<option>Telegram</option>
														<option>WhatsApp</option>
													</select>
												</label>
												<label>
													Conversation type
													<select name="scope">
														<option>DM</option>
														<option>Group</option>
													</select>
												</label>
												<label>
													Conversation name
													<input required name="name" maxLength={100} />
												</label>
												<label>
													Session instructions
													<textarea
														required
														name="instructions"
														maxLength={4000}
														placeholder="Who is here? What may be shared? When should I ask you first?"
													/>
												</label>
												<small>
													Creates a private session with the project’s defaults. Instructions guide the agent; set
													actual permissions in Coding. No messaging account is connected.
												</small>
											</>
										)}
										<div className={s.actions}>
											<button className={s.primary} disabled={disabled}>
												{editor === "reminder" ? "Save reminder" : "Save"}
											</button>
											<button type="button" onClick={() => edit(null)}>
												Cancel
											</button>
										</div>
									</form>
								)}
								{channelTab ? (
									<>
										{!sessions.length && (
											<small>
												No conversations yet. Start with Manolo on Today or add a Telegram or WhatsApp conversation.
											</small>
										)}
										{projects.length ? (
											<input
												type="search"
												aria-label="Find a conversation"
												placeholder="Search projects and sessions"
												value={filter}
												onChange={(event) => search(event.target.value)}
											/>
										) : (
											<p>Create a project for each channel, then add a session for each conversation.</p>
										)}
										{projects.map((project) => {
											const matches = (name: string) => name.toLowerCase().includes(filter.trim().toLowerCase());
											const visible = project.sessions.filter(
												(row) => conversation(row) && (matches(project.name) || matches(row.name)),
											);
											return visible.length ? (
												<section key={project.workspace} className={s.card}>
													<h3>
														<a href={coding(project.workspace)}>{project.name} ↗</a>
													</h3>
													{rows(visible, true)}
												</section>
											) : null;
										})}
									</>
								) : (
									<>
										{tab === "Today" &&
											all.map((row) => (
												<RequestCard
													key={row.session}
													session={row.session}
													history={history}
													sessionName={row.name}
													main={row.session === taskCounts.main}
													continueChat={goToday}
													focus={feedbackSession === row.session}
													href={coding(row.session)}
													onPending={pending}
												/>
											))}

										{(tab === "Today" ? due : plan.items).map((item) => {
											const { id, revision } = item;
											const source = sessions.find((row) => row.session === item.sourceSession);
											return (
												<article data-card={"reminder:"+id+":"+revision} key={id} className={s.card}>
													<small>
														{item.state === "due" ? "Due · " : ""}
														{date(item.due)}
														{item.repeat === "once" ? "" : ` · ${item.repeat}`}
													</small>
													<h3>{item.title}</h3>
													{item.detail && <p>{item.detail}</p>}
													{source && <a href={coding(source.session)}>{source.name} ↗</a>}
													<div className={s.actions}>
														{item.state === "due" && (
															<>
																{item.choices.map((choice, index) => (
																	<button
																		key={choice}
																		disabled={disabled}
																		className={index === 0 ? s.primary : undefined}
																		onClick={() => void submit({ op: "answer", id, revision, choice })}
																	>
																		{choice}
																	</button>
																))}
																<button
																	disabled={disabled}
																	onClick={() =>
																		void submit({ op: "snooze", id, revision, until: Date.now() + 3600000 })
																	}
																>
																	In 1 hour
																</button>
															</>
														)}
														<button disabled={disabled} onClick={() => void submit({ op: "dismiss", id, revision })}>
															{item.repeat === "once" ? "Dismiss" : "End series"}
														</button>
													</div>
												</article>
											);
										})}
										{tab === "Today" && failed.length ? (
											<section data-card="failed" className={s.card}>
												<h3>Check these sessions</h3>
												{rows(failed)}
											</section>
										) : null}
										{tab === "Today" && (
											<details className={s.feedbackHistory}>
												<summary>Session feedback history</summary>
												<div ref={setHistory} />
											</details>
										)}
										{tab === "Schedule" && (
											<>
												{!plan.items.length && <p>Nothing scheduled.</p>}
												{plan.history.length > 0 && (
													<section className={s.card}>
														<h3>Recent activity</h3>
														{plan.history.map((event, index) => (
															<div key={index} className={s.row}>
																<span>
																	{event.title} · {event.action}
																	{event.choice && `: ${event.choice}`}
																</span>
																<small>{date(event.at)}</small>
															</div>
														))}
													</section>
												)}
											</>
										)}
									</>
								)}
							</>
						)}
					</>
				)}
				</Stage>
				<div ref={setDock} className={s.dock}/>
			</div>
		</main>
	);
}
