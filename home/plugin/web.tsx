import { CodingApp } from "@earendil-works/pi-roam/v1/coding";
import { defineFacet, type ViewId, type WorkspaceId, Translations } from "@earendil-works/pi-roam/v1";
import {
	appView,
	Apps,
	HomeIcon,
	homePath,
	type RegisteredApps,
	useAction,
	useHeld,
	useLinkHref,
	useLinks,
	useRegistry,
} from "@earendil-works/pi-roam/v1/web";
import { Button } from "@earendil-works/elanor-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Home, HomeApp, type HomeAction, type HomeView } from "./contract.ts";
import { homePlugin } from "./plugin.ts";
import styles from "./web.module.css";

const messages = homePlugin.messages({ en: { app: "Home" } });
const NO_READ = [] as const;
const POLL_MS = 2000;
const HOUSEHOLD_APP = "manolo.household.shopping";
const UPDATES_APP = "manolo.updates.dashboard";

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	appView(self, { id: HomeApp, title: messages.message("app"), component: HomeAppView, icon: HomeIcon });
});

function HomeAppView() {
	const hold = useHeld(Home, {}, NO_READ);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const read = useAction(held);
	const write = useAction(held);
	const links = useLinks();
	const href = useLinkHref();
	const registered = useRegistry(Apps);
	const { householdApp, updatesApp } = installedApps(registered);
	const [view, setView] = useState<HomeView>();
	const [offline, setOffline] = useState(false);
	const [readError, setReadError] = useState("");
	const writeEpoch = useRef(0);

	// Keep the last answer on a failed refresh. Only a fresh server answer replaces it.
	const poll = useEffectEvent(async () => {
		if (!held || write.pending) return;
		const epoch = writeEpoch.current;
		const answer = await read.overlap(ctx => held.plain.read(ctx));
		if (epoch !== writeEpoch.current) return;
		if (answer.kind === "done") {
			setView(answer.value);
			setOffline(false);
			setReadError("");
		} else if (answer.kind === "failed") {
			setOffline(true);
			setReadError(answer.error);
		}
	});
	useEffect(() => {
		if (!held) return;
		let closed = false;
		let timer: ReturnType<typeof setTimeout>;
		async function tick() {
			await poll();
			if (!closed) timer = setTimeout(tick, POLL_MS);
		}
		void tick();
		return () => {
			closed = true;
			clearTimeout(timer);
		};
	}, [held]);

	async function mutate(body: HomeAction) {
		if (!held || write.pending) return;
		// A fresh read or an earlier mutation must not replace this answer with older state.
		const epoch = ++writeEpoch.current;
		const answer = await write.run(ctx => held.plain.mutate(body, ctx));
		if (epoch !== writeEpoch.current) return;
		if (answer.kind === "done") {
			setView(answer.value);
			setOffline(false);
			setReadError("");
		}
	}

	if (hold.kind === "unavailable") {
		return (
			<main className={styles.page} data-manolo-home="">
				<p role="status">Access removed</p>
			</main>
		);
	}

	const owner = view?.owner.trim() ?? "";
	const project = view?.project;
	const session = project?.session.trim() ?? "";
	const codingHref = session
		? links.href(
				{ kind: "workspace", workspace: session as WorkspaceId },
				{ kind: "app", app: CodingApp },
			)
		: href(homePath([], CodingApp));
	const appLinks = [
		{ id: "chat", label: "Chat", href: href(homePath([], CodingApp)) },
		{ id: "coding", label: "Coding", href: codingHref },
	];
	if (householdApp) appLinks.push({ id: "household", label: "Household", href: href(homePath([], householdApp)) });
	if (updatesApp) appLinks.push({ id: "updates", label: "Updates", href: href(homePath([], updatesApp)) });

	return (
		<main className={styles.page} data-manolo-home="" data-status={view?.status ?? "loading"}>
			<header className={styles.header}>
				<div className={styles.titleRow}>
					<div>
						<p className={styles.eyebrow}>Personal home</p>
						<h1 className={styles.title}>Home</h1>
						<p className={styles.audience} data-home-audience="">
							{owner ? `For ${owner}` : "Personal audience"}
						</p>
					</div>
					{view ? (
						<span className={styles.badge} data-tone={toneOf(view.status)} data-home-status={view.status}>
							{statusLabel(view.status)}
						</span>
					) : null}
				</div>
				<nav aria-label="Open apps" className={styles.apps}>
					{appLinks.map(app => (
						<a className={styles.appLink} data-home-link={app.id} href={app.href} key={app.id}>
							{app.label}
						</a>
					))}
				</nav>
			</header>

			{offline ? (
				<p className={styles.offline} role="status">
					{readError ? `Not refreshed: ${readError}` : "Reconnecting…"}
				</p>
			) : null}
			{hold.kind === "failed" ? (
				<p className={styles.error} role="alert" data-home-hold-error="">
					{hold.error}
				</p>
			) : null}
			{!view ? (
				<p className={styles.connecting} role="status">
					{hold.kind === "failed" ? "Home unavailable." : "Connecting…"}
				</p>
			) : view.status === "unconfigured" ? (
				<Unconfigured view={view} />
			) : (
				<>
					<ProjectSummary project={view.project} />
					<TaskCard view={view} write={write} mutate={mutate} />
					{hasEvidence(view.evidence) ? <EvidenceCard evidence={view.evidence} /> : null}
				</>
			)}
		</main>
	);
}

function Unconfigured({ view }: { readonly view: HomeView }) {
	return (
		<section className={styles.card} data-home-setup="">
			<h2 className={styles.cardTitle}>Not set up yet</h2>
			{view.message ? (
				<p className={styles.message} role="status">
					{view.message}
				</p>
			) : null}
			<p className={styles.hint}>
				Connect a Project to see its checkpoint and decisions here.
			</p>
		</section>
	);
}

function ProjectSummary({ project }: { readonly project: HomeView["project"] }) {
	return (
		<section className={styles.project} aria-label="Current Project" data-home-project="">
			<div className={styles.projectHead}>
				<span className={styles.label}>Project</span>
				<span className={styles.projectName} data-project-name="">
					{project.name || "Unnamed Project"}
				</span>
			</div>
			<dl className={styles.facts}>
				<div>
					<dt>Machine</dt>
					<dd data-machine="">{project.machine || "—"}</dd>
				</div>
				<div>
					<dt>Folder</dt>
					<dd className={styles.code} data-folder="">
						{project.folder || "—"}
					</dd>
				</div>
			</dl>
		</section>
	);
}

function TaskCard({
	view,
	write,
	mutate,
}: {
	readonly view: HomeView;
	readonly write: ReturnType<typeof useAction>;
	readonly mutate: (body: HomeAction) => Promise<void>;
}) {
	const sectionTitle = bucketOf(view.status);
	const expiresAt = view.offer.expiresAt;
	const expiry = expiryOf(expiresAt);
	const offerExpired = expiry !== undefined && expiry <= Date.now();
	const taskId = view.taskId.trim();
	const checkpoint = view.checkpoint.trim();
	const message = view.message.trim() || defaultMessage(view.status);
	const canCancel =
		taskId.length > 0 &&
		(view.status === "waiting" || view.status === "blocked" || view.status === "working");
	const showOffer = view.status === "waiting" && view.offer.id.trim().length > 0;
	const canAnswer = showOffer && taskId.length > 0;

	return (
		<section
			className={styles.card}
			aria-labelledby="manolo-home-task-title"
			data-home-task=""
			data-status={view.status}
			data-task-id={view.taskId}
		>
			<div className={styles.sectionHead}>
				<h2 className={styles.cardTitle} id="manolo-home-task-title" data-home-section={view.status}>
					{sectionTitle}
				</h2>
				{taskId ? (
					<span className={styles.taskId} title={taskId}>
						Task <code>{taskId}</code>
					</span>
				) : null}
			</div>
			<article className={styles.task}>
				{message ? (
					<p
						className={view.status === "blocked" ? styles.error : styles.message}
						data-home-message=""
						role={view.status === "blocked" ? "alert" : "status"}
					>
						{message}
					</p>
				) : null}

				{write.error ? (
					<p className={styles.error} data-home-action-error="" role="alert">
						{write.error}
					</p>
				) : null}

				{showOffer ? (
					<div className={styles.offer} data-home-offer="">
						<p className={styles.offerLine}>
							<span className={styles.label}>Request</span>{" "}
							<span data-offer-action="">{view.offer.action || view.offer.id}</span>
						</p>
						{expiry !== undefined ? (
							<p className={styles.hint} data-offer-expiry="">
								{offerExpired ? "Expired " : "Expires "}
								<time dateTime={new Date(expiry).toISOString()}>{formatTime(expiry)}</time>
							</p>
						) : null}
					</div>
				) : null}

				{checkpoint ? (
					<p className={styles.checkpoint}>
						<span className={styles.label}>Checkpoint</span> <code data-checkpoint="">{checkpoint}</code>
					</p>
				) : null}

				{view.receipt.trim() ? (
					<p className={styles.receipt}>
						<span className={styles.label}>Receipt</span> <code data-receipt="">{view.receipt}</code>
					</p>
				) : null}

				{view.status === "ready" ? (
					<p className={styles.note}>Latest answer verified. Nothing is running.</p>
				) : null}
				{view.status === "working" ? (
					<p className={styles.note}>Until handoff is verified, the work is still in Coding.</p>
				) : null}

				{canAnswer || view.status === "ready" || canCancel ? (
					<div className={styles.actions}>
						{canAnswer ? (
							<>
								<Button
									disabled={write.pending || offerExpired}
									hierarchy="primary"
									onClick={() =>
										void mutate({
											op: "answer",
											taskId: view.taskId,
											offer: view.offer,
											approve: true,
										})
									}
									pending={write.pending}
									semantic="positive"
									type="button"
								>
									Approve
								</Button>
								<Button
									disabled={write.pending || offerExpired}
									hierarchy="secondary"
									onClick={() =>
										void mutate({
											op: "answer",
											taskId: view.taskId,
											offer: view.offer,
											approve: false,
										})
									}
									pending={write.pending}
									semantic="negative"
									type="button"
								>
									Decline
								</Button>
							</>
						) : null}
						{view.status === "ready" ? (
							<Button
								disabled={write.pending}
								hierarchy="primary"
								onClick={() =>
									void mutate({
										op: "keep",
										revision: view.project.revision,
										checkpoint: view.checkpoint,
									})
								}
								pending={write.pending}
								type="button"
							>
								Keep working
							</Button>
						) : null}
						{canCancel ? (
							<Button
								disabled={write.pending}
								hierarchy="tertiary"
								onClick={() => void mutate({ op: "cancel", taskId: view.taskId })}
								pending={write.pending}
								semantic="negative"
								type="button"
							>
								Cancel
							</Button>
						) : null}
					</div>
				) : null}
				{canCancel ? <p className={styles.note}>Cancel stops Home progression only; it cannot undo effects elsewhere.</p> : null}
				{showOffer && offerExpired ? (
					<p className={styles.hint} data-offer-expired="">
						This offer has expired. Open Coding or wait for a fresh one.
					</p>
				) : null}
			</article>
		</section>
	);
}

function EvidenceCard({ evidence }: { readonly evidence: HomeView["evidence"] }) {
	return (
		<section className={styles.card} aria-labelledby="manolo-home-evidence-title" data-home-evidence="">
			<h2 className={styles.cardTitle} id="manolo-home-evidence-title">
				Evidence
			</h2>
			<dl className={styles.evidence}>
				{evidence.taskId ? (
					<div>
						<dt>Task</dt>
						<dd className={styles.code} data-evidence-task-id="">
							{evidence.taskId}
						</dd>
					</div>
				) : null}
				{evidence.verdict ? (
					<div>
						<dt>Verdict</dt>
						<dd>
							<span
								className={styles.badge}
								data-evidence-verdict=""
								data-tone={verdictTone(evidence.verdict)}
							>
								{evidence.verdict}
							</span>
						</dd>
					</div>
				) : null}
				{evidence.commit ? (
					<div>
						<dt>Commit</dt>
						<dd className={styles.code} data-evidence-commit="">
							{evidence.commit}
						</dd>
					</div>
				) : null}
				{evidence.base ? (
					<div>
						<dt>Base</dt>
						<dd className={styles.code} data-evidence-base="">
							{evidence.base}
						</dd>
					</div>
				) : null}
				{evidence.checks ? (
					<div>
						<dt>Checks</dt>
						<dd className={styles.code} data-evidence-checks="">
							{evidence.checks}
						</dd>
					</div>
				) : null}
				{evidence.nextAllowedAction ? (
					<div>
						<dt>Next allowed action</dt>
						<dd data-evidence-next-action="">{evidence.nextAllowedAction.replaceAll("_", " ")}</dd>
					</div>
				) : null}
				{evidence.draft ? (
					<div>
						<dt>Draft</dt>
						<dd className={styles.code} data-evidence-draft="">
							{evidence.draft}
						</dd>
					</div>
				) : null}
			</dl>
		</section>
	);
}

function installedApps(registered: RegisteredApps | undefined) {
	let householdApp: ViewId | undefined;
	let updatesApp: ViewId | undefined;
	for (const entry of registered?.byId.values() ?? []) {
		const id = entry.value.id;
		if (id === HOUSEHOLD_APP) householdApp = id;
		if (id === UPDATES_APP || (!updatesApp && id.startsWith("manolo.updates."))) updatesApp = id;
	}
	return { householdApp, updatesApp };
}

function hasEvidence(evidence: HomeView["evidence"]): boolean {
	return Boolean(
		evidence.taskId || evidence.commit || evidence.base || evidence.verdict || evidence.checks || evidence.draft || evidence.nextAllowedAction,
	);
}

function bucketOf(status: HomeView["status"]): string {
	if (status === "waiting" || status === "blocked") return "Needs you";
	if (status === "working") return "Working";
	return "Finished";
}

function statusLabel(status: HomeView["status"]): string {
	switch (status) {
		case "unconfigured":
			return "Not set up";
		case "ready":
			return "Ready";
		case "working":
			return "Working";
		case "blocked":
			return "Blocked";
		case "waiting":
			return "Waiting for you";
		case "finished":
			return "Finished";
		case "cancelled":
			return "Cancelled";
	}
}

function toneOf(status: HomeView["status"]): "neutral" | "attention" | "danger" | "positive" | "information" {
	switch (status) {
		case "waiting":
			return "attention";
		case "blocked":
			return "danger";
		case "working":
			return "information";
		case "ready":
		case "finished":
			return "positive";
		case "cancelled":
		case "unconfigured":
			return "neutral";
	}
}

function verdictTone(verdict: string): "positive" | "danger" | "attention" | "neutral" {
	if (verdict === "go" || verdict === "go_with_nits") return "positive";
	if (verdict === "no_go") return "danger";
	if (verdict === "unstated") return "attention";
	return "neutral";
}

function defaultMessage(status: HomeView["status"]): string {
	if (status === "working") return "Work is in progress in Coding.";
	if (status === "blocked") return "Blocked.";
	return "";
}

function expiryOf(epoch: number): number | undefined {
	if (!Number.isFinite(epoch) || epoch <= 0) return undefined;
	const date = new Date(epoch);
	return Number.isNaN(date.getTime()) ? undefined : epoch;
}

function formatTime(epoch: number): string {
	const date = new Date(epoch);
	return Number.isNaN(date.getTime()) ? String(epoch) : date.toLocaleString();
}
