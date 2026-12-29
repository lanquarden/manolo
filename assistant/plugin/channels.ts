import { mkdtemp, rmdir } from "node:fs/promises";
import { join } from "node:path";
import {
	checkValue,
	type Ctx,
	forbidden,
	invalid,
	mayMake,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	SelectionList,
	type SelectionRow,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { InstructionsKind } from "@earendil-works/pi-roam/v1/prompt";
import { SessionSummary, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import type { Project as Group } from "./contract.ts";
import { assistant } from "./plugin.ts";

// The owner-only Dashboard passes its signed-in person's context through to every hold.
// A single Selection supplies all the list facts; no worker, transcript or agent holds.
type Request = Ctx<PiRoamPrincipal>;
export const ChannelRows = assistant.selection("channels", {
	kinds: [Project, SessionWorkspace],
	depth: "everything",
	sort: [],
});

function directory(rows: readonly SelectionRow[]): Group[] {
	const groups = new Map<string, Group>();
	for (const { kind, row, name } of rows) {
		if (kind === Project.name) groups.set(row, { workspace: row, name, task: "unavailable", sessions: [] });
	}
	for (const { kind, row, parent, name, summary } of rows) {
		if (kind !== SessionWorkspace.name) continue;
		const facts = checkValue(SessionSummary.schema, summary) ? null : (summary as SessionSummary);
		groups.get(parent)?.sessions.push({
			session: row,
			name,
			run: facts?.run ?? "unknown",
			busy: facts?.busy ?? 0,
			answeredAt: facts?.answeredAt ?? 0,
		});
	}
	const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
	for (const group of groups.values()) group.sessions.sort(byName);
	return [...groups.values()].sort(byName);
}

export async function taskAccess(ctx: Request, workspace: string): Promise<Group["task"]> {
	const ref = withTicks(
		await ctx.get(Workspace, { workspace: workspace as WorkspaceId }),
		"present",
		"make",
	);
	const info = ref?.info.value;
	if (!ref || !info?.present || info.kind !== Project.name) return "unavailable";
	if (!mayMake(ref.makes.value, SessionWorkspace)) return "no-access";
	return info.private ? "ready" : "shared";
}

export async function channels(ctx: Request): Promise<Group[]> {
	const groups = directory(await channelRows(ctx));
	// The owner-only directory carries action eligibility; shared parents still require session creation rights.
	return Promise.all(groups.map(async (group) => ({ ...group, task: await taskAccess(ctx, group.workspace) })));
}

export async function channelRows(ctx: Request) {
	const selection = await ctx.get(SelectionList, {
		screen: assistant.id("directory"),
		selection: ChannelRows.name,
		workspace: PI_WORKSPACE,
	});
	// Chord grows one cumulative window while followed. Group its final snapshot once,
	// so a rename/move midway through paging doesn't leave a duplicate in an old group.
	const followed = await selection.list.watch(ctx);
	followed.start(async () => {});
	try {
		while (selection.list.value.moreAfter) await selection.more(ctx);
		return selection.list.value.rows;
	} finally {
		await followed.stop();
	}
}

function title(raw: string) {
	const name = raw.trim();
	if (!name || raw.length > 100 || /[\x00-\x1f\x7f]/.test(raw))
		throw invalid("args", "Enter a short, single-line name");
	return name;
}

async function maker(ctx: Request, workspace: WorkspaceId) {
	const place = withTicks(await ctx.get(Workspace, { workspace }), "present", "make");
	if (!place) throw forbidden("Cannot create here");
	return place;
}

export async function createProject(ctx: Request, raw: string, home: string) {
	const name = title(raw);
	const root = await maker(ctx, PI_WORKSPACE);
	if (!mayMake(root.makes.value, Project)) throw forbidden("Cannot create a Coding project here");
	// Never use a display name as a path. Coding needs an existing folder at creation.
	const folder = await mkdtemp(join(home, "manolo-"));
	try {
		return await root.makeWorkspace({ kind: Project.name, name, input: { folder, private: true } }, ctx);
	} catch (error) {
		// Only remove our empty folder. Never recurse, even if another writer raced us.
		await rmdir(folder).catch(() => {});
		throw error;
	}
}

type Channel = {
	workspace: string;
	channel: "Telegram" | "WhatsApp";
	scope?: "DM" | "Group";
	name: string;
	instructions: string;
};

export async function createChannel(ctx: Request, input: Channel) {
	const name = `${input.channel} · ${input.scope ? input.scope + " · " : ""}${title(input.name)}`;
	if (!input.instructions.trim() || input.instructions.length > 4000)
		throw invalid("args", "Enter instructions (1–4000 characters)");
	const project = await maker(ctx, input.workspace as WorkspaceId);
	if (project.info.value.kind !== Project.name) throw forbidden("Choose a Coding project");
	const { workspace: session } = await project.makeWorkspace(
		{
			kind: SessionWorkspace.name,
			name,
			input: { shared: false },
		},
		ctx,
	);
	try {
		const place = await maker(ctx, session);
		await place.makeThing(
			{
				kind: InstructionsKind.name,
				name: "Conversation instructions",
				input: { text: input.instructions },
			},
			ctx,
		);
		return { session, configured: true };
	} catch {
		// These are separate commits. Return the real session for inspection, not
		// a retryable creation error or a second session. No input is submitted.
		return { session, configured: false };
	}
}

// Older sessions predate the DM/group selector. Names are directory hints, never routing authority.
export function markChannels(groups: Group[], isTask: (session: string) => boolean) {
	for (const project of groups) {
		for (const row of project.sessions) {
			if (/^(Telegram|WhatsApp) · \S/.test(row.name) && !isTask(row.session)) row.channel = true;
		}
	}
}
