import { useState } from "react";
import type { Model, Project } from "./contract.ts";
import { descriptionLimit, instructionLimit, validatePolicy, type Policy, type PolicyVersion } from "./route-policy.ts";
import s from "./web.module.css";

type Props = {
	history: PolicyVersion[];
	save: (expected: number, policy: Policy) => Promise<void>;
	projects: Project[];
	models: (workspace: string) => Promise<Model[]>;
};

export function RouteEditor({ history, save, projects, models }: Props) {
	const current = history[0];
	// Keep the base version with an unsaved draft, even when a poll replaces history.
	const [draft, setDraft] = useState<PolicyVersion>();
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");
	const [catalog, setCatalog] = useState<{ workspace: string; items: Model[] }>();
	const [loading, setLoading] = useState(false);
	if (!current) return null;
	const { version, policy } = draft ?? current;
	const stale = version !== current.version;
	function edit(change: Partial<Policy>) {
		setDraft({ version, policy: { ...policy, ...change } });
		setNotice("");
	}
	async function submit() {
		setBusy(true);
		try {
			validatePolicy(policy);
			await save(version, policy);
			setDraft(undefined);
			setNotice("Routing policy saved.");
		} catch (error) {
			setNotice(error instanceof Error ? error.message : "Could not save. Check the latest version before retrying.");
		} finally {
			setBusy(false);
		}
	}
	async function load(workspace: string) {
		setCatalog(undefined);
		setNotice("");
		if (!workspace) return;
		setLoading(true);
		try {
			setCatalog({ workspace, items: await models(workspace) });
		} catch {
			setNotice("Could not load models for this project.");
		} finally {
			setLoading(false);
		}
	}
	function fields(group: "projects" | "models" | "machines", available: Map<string, string>) {
		const entries = policy[group];
		const keys = new Set([...available.keys(), ...Object.keys(entries)]);
		return [...keys].map((key) => (
			<label key={key}>
				{available.get(key) ?? "Saved entry"} · {key}
				<textarea
					rows={2}
					maxLength={descriptionLimit}
					placeholder="Description and routing guidelines"
					value={Object.hasOwn(entries, key) ? entries[key] : ""}
					onChange={(event) => {
						const next = { ...entries, [key]: event.target.value };
						if (!next[key].trim()) delete next[key];
						edit({ [group]: next });
					}}
				/>
			</label>
		));
	}
	return (
		<details className={s.card}>
			<summary>
				Routing policy · {current.policy.enabled ? "On" : "Off"} · v{current.version}
			</summary>
			<p>
				Suggestions only. Saving does not grant access, create a worktree or start work. When enabled, Today plans
				direct tasks and immediate handoffs once, including agent proposals. Manolo checks Git status and tracked
				project markers in eligible private folders on their machines. Jev receives task categories, these instructions,
				candidate descriptions and repository status. Keep secrets, URLs and private information out of them.
			</p>
			<fieldset disabled={busy} style={{ display: "grid", gap: 12, border: 0, padding: 0 }}>
				<label className={s.consent}>
					<input type="checkbox" checked={policy.enabled} onChange={(e) => edit({ enabled: e.target.checked })} />
					Enable automatic routing suggestions
				</label>
				<label>
					Routing prompt
					<textarea
						rows={4}
						maxLength={instructionLimit}
						value={policy.prompt}
						onChange={(e) => edit({ prompt: e.target.value })}
					/>
				</label>
				<label>
					Worktree guidelines
					<textarea
						rows={3}
						maxLength={instructionLimit}
						value={policy.worktree}
						onChange={(e) => edit({ worktree: e.target.value })}
					/>
				</label>
				<p>
					Adding project or model guidelines limits automatic routing to the listed entries in that category. Clear a
					field to remove its entry. Each description allows {descriptionLimit} characters.
				</p>
				<details>
					<summary>Projects ({Object.keys(policy.projects).length})</summary>
					{fields("projects", new Map(projects.map((p) => [p.workspace, p.name])))}
				</details>
				<details>
					<summary>Models ({Object.keys(policy.models).length})</summary>
					<label>
						Show available models from
						<select disabled={loading} value={catalog?.workspace ?? ""} onChange={(e) => void load(e.target.value)}>
							<option value="">{loading ? "Loading…" : "Choose project"}</option>
							{projects.map((p) => (
								<option key={p.workspace} value={p.workspace}>
									{p.name}
								</option>
							))}
						</select>
					</label>
					<small>Model guidance applies across projects. Availability is checked separately.</small>
					{fields(
						"models",
						new Map(catalog?.items.map((m) => [`${m.provider}/${m.model}`, `${m.providerName} · ${m.name}`])),
					)}
				</details>
				<details>
					<summary>Machines ({Object.keys(policy.machines).length})</summary>
					{fields("machines", new Map(projects.flatMap((p) => (p.machine ? [[p.machine, "Machine"] as const] : []))))}
				</details>
				<label>
					Restore a version as a draft
					<select
						value=""
						disabled={stale}
						onChange={(e) => {
							const source = history.find((item) => item.version === Number(e.target.value));
							if (source) edit(source.policy);
						}}
					>
						<option value="" disabled>
							Choose a version…
						</option>
						{history.map((item) => (
							<option key={item.version} value={item.version}>
								{item.version ? `v${item.version}` : "Defaults"} · {item.policy.enabled ? "On" : "Off"}
							</option>
						))}
					</select>
				</label>
				<details>
					<summary>Preview policy · no classifier call</summary>
					<pre style={{ whiteSpace: "pre-wrap" }}>{JSON.stringify(policy, null, 2)}</pre>
				</details>
				{stale && <p role="alert">A newer version is available. Discard this draft to load it.</p>}
				<div className={s.actions}>
					<button type="button" className={s.primary} disabled={!draft || stale} onClick={() => void submit()}>
						Save as v{current.version + 1}
					</button>
					<button
						type="button"
						disabled={!draft}
						onClick={() => {
							setDraft(undefined);
							setNotice("");
						}}
					>
						Discard draft
					</button>
				</div>
			</fieldset>
			{notice && <p role="status">{notice}</p>}
		</details>
	);
}
