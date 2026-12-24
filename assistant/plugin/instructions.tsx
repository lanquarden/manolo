import { idOf, type ThingListRow, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { InstructionsKind } from "@earendil-works/pi-roam/v1/prompt";
import { useAction, useThing, useThings, useWatch, useWorkspace } from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import s from "./web.module.css";

export function Instructions({ session }: { session: string }) {
	const workspace = session as WorkspaceId;
	const list = useThings(workspace, { kind: InstructionsKind });
	if (list.kind !== "ready")
		return <small>{list.kind === "loading" ? "Loading instructions…" : "Instructions unavailable."}</small>;
	return (
		<div className={s.card}>
			<small>
				Inherited instructions are read-only here. Changes affect this session’s future prompts, not permissions.
			</small>
			{list.rows.map((row) => (
				<Entry key={row.thing} workspace={workspace} row={row} />
			))}
			{!list.rows.some((row) => row.from === null) && <Create workspace={workspace} />}
		</div>
	);
}

function Entry({ workspace, row }: { workspace: WorkspaceId; row: ThingListRow }) {
	const hold = useThing(InstructionsKind, workspace, idOf(InstructionsKind, row), []);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const text = useWatch(held?.can.read?.text);
	const edit = row.from === null && !row.hidden ? held?.can.edit : undefined;
	const write = useAction(edit);
	const [draft, set] = useState<string>();
	const [saved, confirm] = useState<string>();
	const label = `${row.from === null ? "This conversation" : "Inherited"} · ${row.name}${row.hidden ? " (hidden)" : ""}`;
	return (
		<div>
			{edit && text !== undefined ? (
				<>
					<label>
						{label}
						<textarea
							value={draft ?? text}
							disabled={write.pending}
							onChange={(e) => {
								set(e.target.value);
								confirm(undefined);
							}}
						/>
					</label>
					<button
						disabled={draft === undefined || draft === text || write.pending}
						onClick={async () => {
							if (draft === undefined) return;
							const result = await write.run((ctx) => edit.set({ text: draft }, ctx));
							if (result.kind === "done") {
								confirm(draft);
								set(undefined);
							}
						}}
					>
						Save instructions
					</button>
					{saved !== undefined && saved === text && !write.pending && <small role="status"> Saved</small>}
					{write.error && <small role="alert">Couldn’t save. Check Coding before retrying.</small>}
				</>
			) : (
				<>
					<strong>{label}</strong>
					<p style={{ whiteSpace: "pre-wrap" }}>{text ?? "Text unavailable"}</p>
				</>
			)}
		</div>
	);
}

function Create({ workspace }: { workspace: WorkspaceId }) {
	const hold = useWorkspace(workspace, []);
	const make = hold.kind === "ready" ? hold.held.can.make : undefined;
	const write = useAction(make);
	const [text, set] = useState("");
	if (!make) return <small>No local instructions. Creation unavailable.</small>;
	return (
		<>
			<label>
				This conversation
				<textarea value={text} maxLength={4000} onChange={(e) => set(e.target.value)} />
			</label>
			<button
				disabled={!text.trim() || write.pending}
				onClick={() =>
					void write.run((ctx) =>
						make.makeThing(
							{
								kind: InstructionsKind.name,
								name: "Conversation instructions",
								input: { text },
							},
							ctx,
						),
					)
				}
			>
				Add instructions
			</button>
			{write.error && <small role="alert">Couldn’t confirm creation. Inspect Coding before retrying.</small>}
		</>
	);
}
