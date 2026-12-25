import {
	checkValue,
	idOf,
	ThingsList,
	type Ctx,
	forbidden,
	invalid,
	mayMake,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	sessionOf,
	until,
	withAbortSignal,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { InstructionsKind } from "@earendil-works/pi-roam/v1/prompt";
import { ModelProvider, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import type { InterfaceHolder } from "@earendil-works/pi-roam/v1/server";
import {
	AgentConversation,
	ROOT_MAIN,
	SessionWorkspace,
	SessionDefaultsKind,
	type LocationChoiceInput,
	type SendPart,
} from "@earendil-works/pi-roam/v1/sessions";
import { createProject } from "./channels.ts";
import { Coordinator, mainInstructions } from "./coordinator.ts";
import { TaskReports } from "./reports.ts";
import { Feedback } from "./requests.ts";

type Request = Ctx<PiRoamPrincipal>;
export type TaskInput = {
	workspace: string;
	title: string;
	instructions: string;
	requirePrivate?: boolean;
	location?: LocationChoiceInput;
	provider: string;
	model: string;
	thinking: string;
};

// The orchestration remote admits the owner. The coordinator can propose, but cannot call this backend.
// The only identity used here is the signed-in person stamped on the request.
function signedIn(ctx: Request) {
	if (ctx.principal?.kind !== "person" || !ctx.principal.signIn) throw forbidden("Sign in before starting work");
}

function nonblank(raw: string, label: string, limit: number) {
	if (typeof raw !== "string" || !raw.trim() || raw.length > limit || raw.includes("\0") || !raw.isWellFormed()) {
		throw invalid("args", `Enter ${label} (1–${limit} characters)`);
	}
	return raw.trim();
}

export async function models(ctx: Request, workspace: string, asProvider: InterfaceHolder<typeof ModelProvider>) {
	signedIn(ctx);
	const id = (workspace || PI_WORKSPACE) as WorkspaceId;
	const deadline = withAbortSignal(AbortSignal.timeout(8000), ctx);
	const catalog = await ctx.get(SessionModels, { workspace: id, agents: "new" });
	await until(catalog.complete, (complete) => complete, deadline);
	const listed = await catalog.listed.watch(deadline);
	const offered = listed.value.rows;
	await listed.stop();
	const choices = [];
	for (const { provider, name } of offered) {
		// Use the interface as the caller, not a credential method or a server hold.
		let ref;
		try {
			ref = await asProvider({ workspace: id, thing: provider }, ctx);
		} catch {
			continue; // An offered provider may no longer be readable to the caller.
		}
		try {
			const readable = withTicks(ref, "read");
			if (!readable || readable.info.value.status !== "signedIn") continue;
			const rows = await readable.models.watch(deadline);
			try {
				const providerName = name || readable.info.value.providerName;
				for (const { model, name, reasoning } of rows.value.rows) {
					if (provider && provider.length <= 200 && model && model.length <= 200) {
						choices.push({ provider, providerName, model, name, reasoning });
					}
				}
			} finally {
				await rows.stop();
			}
		} finally {
			ref.release();
		}
	}
	return choices;
}

// Read the project's fixed defaults through the caller's read tick. No server-root file access.
export async function projectDefaults(ctx: Request, workspace: WorkspaceId) {
	const list = await ctx.get(ThingsList, { workspace, kind: SessionDefaultsKind.name, from: "here" });
	const watch = await list.list.watch(ctx);
	const row = watch.value.rows.findLast((row) => !row.hidden);
	await watch.stop();
	const thing = row && idOf(SessionDefaultsKind, row);
	if (!thing) throw forbidden("Project defaults unavailable");
	const ref = withTicks(await ctx.get(SessionDefaultsKind.contract, { workspace, thing }), "read");
	if (!ref) throw forbidden("Cannot read project defaults");
	return ref.defaults.value;
}

async function projectSession(
	ctx: Request,
	workspace: WorkspaceId,
	title: string,
	choice?: ModelChoice,
	requirePrivate = false,
	location?: LocationChoiceInput,
) {
	const place = withTicks(await ctx.get(Workspace, { workspace }), "present", "make");
	const info = place?.info.value;
	if (
		!place ||
		!info?.present ||
		info.kind !== Project.name ||
		(requirePrivate && !info.private) ||
		!mayMake(place.makes.value, SessionWorkspace)
	)
		throw forbidden("Choose an accessible Coding project");
	return (
		await place.makeWorkspace(
			{
				kind: SessionWorkspace.name,
				name: title,
				input: { shared: false, ...(location ? { location } : {}), ...(choice ? { model: choice } : {}) },
			},
			ctx,
		)
	).workspace;
}

async function configure(ctx: Request, session: WorkspaceId, instructions: string, mainProject?: WorkspaceId) {
	const place = withTicks(await ctx.get(Workspace, { workspace: session }), "present", "make");
	const info = place?.info.value;
	if (
		!place ||
		!info?.present ||
		!info.private ||
		info.kind !== SessionWorkspace.name ||
		(mainProject && info.parent !== mainProject)
	)
		throw forbidden("Setup requires a private session");
	await place.makeThing(
		{
			kind: InstructionsKind.name,
			name: mainProject ? "Manolo instructions" : "Task instructions",
			input: { text: instructions },
		},
		ctx,
	);
	await place.makeThing({ kind: Feedback.name, name: "Manolo feedback", input: {} }, ctx);
	if (mainProject) await place.makeThing({ kind: Coordinator.name, name: "Manolo orchestration", input: {} }, ctx);
	else await place.makeThing({ kind: TaskReports.name, name: "Task reports", input: {} }, ctx);
}

/** Creates a fresh private project and session. Never adopts a project or a session by name. */
export async function createMain(
	ctx: Request,
	home: string,
	auto: InterfaceHolder<typeof ModelProvider>,
	vision?: (workspace: WorkspaceId, model: Pick<ModelChoice, "provider" | "model">) => Promise<boolean>,
) {
	signedIn(ctx);
	const { workspace } = await createProject(ctx, "Manolo", home);
	let session = "";
	try {
		const inherited = (await projectDefaults(ctx, workspace)).model;
		const offered = !inherited || vision ? await models(ctx, workspace, auto).catch(() => []) : [];
		// Never cross the configured provider boundary for an implicit chat send.
		const provider =
			inherited?.provider ??
			(new Set(offered.map((row) => row.provider)).size === 1 ? offered[0]?.provider : undefined);
		const candidates = offered.filter((row) => row.provider === provider);
		let only = candidates.find((row) => !row.reasoning) ?? candidates.at(0);
		if (vision) {
			only = undefined;
			for (const row of candidates.slice(0, 8)) {
				const model = { provider: row.provider, model: row.model } as Pick<ModelChoice, "provider" | "model">;
				if (await vision(workspace, model).catch(() => false)) {
					only = row;
					break;
				}
			}
		}
		const choice = only ? ({ provider: only.provider, model: only.model, thinking: "off" } as ModelChoice) : undefined;
		session = await projectSession(ctx, workspace, "Manolo", choice, true);
		await configure(ctx, session as WorkspaceId, mainInstructions, workspace);
		return { workspace, session, configured: true };
	} catch {
		// Project creation and child workspace/thing creation are distinct commits. Preserve any known IDs.
		return { workspace, session, configured: false };
	}
}

export async function createTask(ctx: Request, input: TaskInput) {
	signedIn(ctx);
	const title = nonblank(input.title, "a task title", 100);
	if (/[\p{Cc}\p{Bidi_Control}]/u.test(title)) throw invalid("args", "Use a single-line task title");
	const instructions = nonblank(input.instructions, "task instructions", 4000);
	let choice: ModelChoice | undefined;
	if (input.provider !== "" || input.model !== "") {
		const provider = nonblank(input.provider, "a provider", 200);
		const model = nonblank(input.model, "a model", 200);
		const requested = { provider, model, thinking: input.thinking };
		if (checkValue(ModelChoice, requested)) throw invalid("args", "Choose a valid model and thinking level");
		choice = requested as ModelChoice;
	}
	// The session kind validates model availability to new session agents at the native creation commit.
	const session = await projectSession(
		ctx,
		input.workspace as WorkspaceId,
		title,
		choice,
		input.requirePrivate,
		input.location,
	);
	try {
		await configure(ctx, session, instructions);
		return { session, configured: true };
	} catch {
		return { session, configured: false };
	}
}

/** Send only for the fresh, fully configured session bound by the caller's durable receipt. Never retry. */
export async function submitTask(
	ctx: Request,
	session: string,
	prompt: string,
	requestId: string,
	whenBusy: "steer" | "followUp" = "followUp",
	files: readonly Exclude<SendPart, string>[] = [],
): Promise<void> {
	signedIn(ctx);
	const text = files.length && !prompt ? "" : nonblank(prompt, "a task brief", 16000);
	const key = nonblank(requestId, "a request ID", 200);
	const workspace = session as WorkspaceId;
	const place = withTicks(await ctx.get(Workspace, { workspace }), "present");
	const info = place?.info.value;
	if (!info?.present || !info.private || info.kind !== SessionWorkspace.name)
		throw forbidden("Start in a private session");
	const feed = withTicks(
		await ctx.get(AgentConversation, { session: sessionOf(workspace), conversation: ROOT_MAIN }),
		"send",
	);
	if (!feed) throw forbidden("Cannot send to the task session");
	const parts: SendPart[] = text ? [text.startsWith("/") ? `Task brief:\n\n${text}` : text] : [];
	for (const file of files) {
		if (parts.length) parts.push("\n");
		parts.push(file);
	}
	await feed.submit({ parts, whenBusy, requestId: key }, ctx);
}
