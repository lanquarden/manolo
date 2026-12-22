import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { checkValue } from "@earendil-works/pi-roam/v1";
import { Evidence, HomeAction, type HomeView } from "./contract.ts";

type Project = HomeView["project"];
type Task = Pick<HomeView, "owner" | "project" | "checkpoint" | "taskId" | "offer"> & {
	decision?: { approve: boolean; at: number; actor: string };
	cancelledAt?: number;
	receipt?: string;
};
type Observation = {
	state: "working" | "idle";
	answers: readonly { author: { kind: string; person?: string } | null; at: number; text: string }[];
};
type CommitPoint = "park" | "decision" | "effect";
type Options = {
	dir: string;
	owner: string;
	observe: (session: string) => Promise<Observation>;
	now?: () => number;
	afterCommit?: (point: CommitPoint) => void;
};

function digest(value: unknown) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function defaults(path: string): Project {
	const { name, workspace, session, machine, folder, base } = JSON.parse(readFileSync(path, "utf8"));
	const project = { name: name ?? workspace, workspace, session, machine, folder, base };
	if (Object.values(project).some(value => typeof value !== "string" || !value.trim())) throw Error("Incomplete Project");
	return { ...project, revision: digest(project) };
}

function empty(owner: string): HomeView {
	return {
		owner, status: "unconfigured", message: "No engineering Project configured.",
		taskId: "", checkpoint: "", receipt: "",
		project: { name: "", workspace: "", session: "", machine: "", folder: "", base: "", revision: "" },
		offer: { id: "", action: "", expiresAt: 0 },
		evidence: { taskId: "", commit: "", base: "", verdict: "", checks: "", draft: "", nextAllowedAction: "" },
	};
}

function projectTask(dir: string, task: Task): HomeView {
	const { owner, taskId, checkpoint, project } = task;
	const view = { ...empty(owner), project, taskId, checkpoint };
	if (task.receipt) {
		view.status = "finished";
		view.message = "Checkpoint recorded. No merge or deployment.";
		view.receipt = task.receipt;
	} else if (task.cancelledAt !== undefined || task.decision?.approve === false) {
		view.status = "cancelled";
		view.message = "Home work stopped. Coding was not interrupted.";
	} else if (task.decision) {
		view.status = "working";
		view.message = "Approved. Verifying the checkpoint before recording it.";
	} else {
		view.status = "waiting";
		view.offer = task.offer;
		view.message = "Approval records only this checkpoint. It does not authorize merge or deployment.";
	}
	try {
		const evidence = JSON.parse(readFileSync(`${dir}/evidence/${taskId}.json`, "utf8"));
		if (checkValue(Evidence, evidence) || evidence.taskId !== taskId || evidence.base !== project.base) throw Error();
		view.evidence = evidence;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") view.message += " Review evidence unavailable or mismatched.";
	}
	return view;
}

// Single admitted obligation in this personal fixture. The committed task is the authority,
// including the synthetic effect (a write-once checkpoint receipt), not the client's last view.
function locked<T>(file: string, run: (task: Task | undefined, save: (task: Task) => void) => T): T {
	const db = new DatabaseSync(file);
	try {
		db.exec(`PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL;
			CREATE TABLE IF NOT EXISTS work (slot INTEGER PRIMARY KEY CHECK(slot=1), body TEXT NOT NULL);
			BEGIN IMMEDIATE`);
		const row = db.prepare("SELECT body FROM work WHERE slot=1").get();
		const result = run(row && JSON.parse(String(row.body)), task => {
			db.prepare("INSERT INTO work VALUES(1, ?) ON CONFLICT(slot) DO UPDATE SET body=excluded.body").run(JSON.stringify(task));
		});
		db.exec("COMMIT");
		return result;
	} finally {
		db.close();
	}
}

function blocked(view: HomeView, message: string): HomeView {
	return { ...view, status: "blocked", message, offer: empty(view.owner).offer };
}

export async function home(options: Options, action?: HomeAction): Promise<HomeView> {
	try {
		return await reconcile(options, action);
	} catch {
		// In particular, loss of a write acknowledgement never means it is safe to retry an effect.
		return blocked(empty(options.owner), "Cannot confirm durable work. Check Home storage and refresh.");
	}
}

async function reconcile(options: Options, action?: HomeAction): Promise<HomeView> {
	const { dir, owner, observe, now = Date.now } = options;
	const blank = empty(owner);
	if (!owner || (action && checkValue(HomeAction, action))) return blocked(blank, "Invalid request.");
	const config = `${dir}/project.json`;
	const file = `${dir}/state/home.sqlite`;
	if (!existsSync(config) && !existsSync(file)) return blank;
	const prior = locked(file, task => task);
	if (prior && prior.owner !== owner) return blocked(blank, "This work belongs to another owner.");
	const current = prior ? projectTask(dir, prior) : blank;
	let project: Project;
	try {
		project = prior?.project ?? defaults(config);
	} catch {
		return existsSync(config) ? blocked(blank, "Check the operator Project configuration.") : blank;
	}
	current.project = project;
	let checkpoint = "";
	// Never hold the write lock across worker I/O. Cancel does not require a live worker.
	if (action?.op !== "cancel" && !prior?.receipt && prior?.cancelledAt === undefined && prior?.decision?.approve !== false) {
		let result: Observation;
		try {
			result = await observe(project.session);
		} catch {
			return blocked(current, "Cannot verify the Coding session. Nothing submitted.");
		}
		if (!prior && result.state === "working") return { ...current, status: "working", message: "Working in Coding. Wait for a final answer to hand off." };
		const [answer] = result.answers;
		if (result.state !== "idle" || result.answers.length !== 1 || answer.author?.kind !== "person" || answer.author.person !== owner || !answer.text.trim()) {
			return blocked(current, "Need an idle session ending in a final answer to your input.");
		}
		checkpoint = digest([project.revision, owner, answer.at, answer.text]);
		if (prior && prior.checkpoint !== checkpoint) return blocked(current, "Coding checkpoint changed. Nothing resumed.");
	}

	let point: CommitPoint | undefined;
	const result = locked<HomeView>(file, (task, save) => {
		if (task?.taskId !== prior?.taskId) return blocked(blank, "Work changed. Refresh Home.");
		if (!task) {
			if (!action) return { ...current, status: "ready", checkpoint, message: "Final answer verified. Keep working from this checkpoint." };
			if (action.op !== "keep" || action.checkpoint !== checkpoint || action.revision !== project.revision || defaults(config).revision !== project.revision) {
				return blocked(current, "Project or checkpoint changed. Refresh Home.");
			}
			task = {
				owner, project, checkpoint, taskId: randomUUID(),
				offer: { id: randomUUID(), action: `Record checkpoint ${checkpoint} for ${project.name} (${project.session})`, expiresAt: now() + 900_000 },
			};
			save(task);
			point = "park";
			return projectTask(dir, task);
		}
		const view = projectTask(dir, task);
		if (action?.op === "keep") return action.revision === project.revision && action.checkpoint === task.checkpoint ? view : blocked(view, "Different work already admitted.");
		if (action && action.taskId !== task.taskId) return blocked(view, "Wrong task.");
		if (action?.op === "answer") {
			const { id, action: words, expiresAt } = task.offer;
			if (action.offer.id !== id || action.offer.action !== words || action.offer.expiresAt !== expiresAt) return blocked(view, "Offer mismatch.");
			if (task.decision) return task.decision.approve === action.approve ? view : blocked(view, "Conflicting answer.");
		}
		if (task.receipt || task.cancelledAt !== undefined || task.decision?.approve === false) return view;
		const at = now();
		if (action?.op === "cancel") task.cancelledAt = at;
		else if (!task.decision && at >= task.offer.expiresAt) return blocked(view, "Offer expired. Cancel this work.");
		else if (action?.op === "answer") {
			task.decision = { approve: action.approve, actor: owner, at };
			point = "decision";
		} else if (task.decision?.approve && prior?.decision?.approve) {
			// Only a fresh observation begun AFTER approval can advance the admitted work.
			task.receipt = randomUUID();
			point = "effect";
		} else return view;
		save(task);
		return projectTask(dir, task);
	});
	if (point) options.afterCommit?.(point);
	return result;
}
