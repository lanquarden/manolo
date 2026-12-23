import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { appView, useAction, useHeld } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useEffectEvent, useState } from "react";
import { ActionResult, ReleaseCard, Updates, UpdatesApp, type UpdatesSnapshot } from "./contract.ts";
import { updatesPlugin } from "./plugin.ts";

const messages = updatesPlugin.messages({ en: { updates: "Manolo plugin updates" } });
const NO_READ = [] as const;

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	appView(self, { id: UpdatesApp, title: messages.message("updates"), component: UpdatesView, icon: UpdatesIcon });
});

function UpdatesIcon() {
	return (
		<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
			<path d="M12 3v12" />
			<path d="m7 10 5 5 5-5" />
			<path d="M5 21h14" />
		</svg>
	);
}

function UpdatesView() {
	const hold = useHeld(Updates, {}, NO_READ);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const refresh = useAction(held);
	const validate = useAction(held);
	const approve = useAction(held);
	const apply = useAction(held);
	const rollback = useAction(held);
	const [snapshot, setSnapshot] = useState<UpdatesSnapshot>();
	const [offline, setOffline] = useState(false);
	const [notice, setNotice] = useState("");
	const [pendingAction, setPendingAction] = useState("");

	function showResult(result: ActionResult) {
		setOffline(false);
		setNotice(result.message);
		if (result.kind !== "unavailable") setSnapshot(result.snapshot);
	}

	const poll = useEffectEvent(async () => {
		if (!held) return;
		const answer = await refresh.overlap(ctx => held.plain.status(ctx));
		if (answer.kind === "done") {
			setSnapshot(answer.value);
			setOffline(false);
		} else if (answer.kind === "failed") {
			setOffline(true);
		}
	});
	useEffect(() => {
		if (!held) return;
		let closed = false;
		let timer: ReturnType<typeof setTimeout>;
		async function tick() {
			await poll();
			if (!closed) timer = setTimeout(tick, 900);
		}
		void tick();
		return () => {
			closed = true;
			clearTimeout(timer);
		};
	}, [held]);

	async function runAction(label: string, action: typeof validate, fn: (ctx: any) => Promise<ActionResult>) {
		if (!held || pendingAction) return;
		setPendingAction(label);
		setNotice(`${label}…`);
		try {
			const answer = await action.run(fn);
			if (answer.kind === "done") showResult(answer.value);
			else if (answer.kind === "failed") {
				setOffline(true);
				setNotice("Updater unavailable.");
			}
		} finally {
			setPendingAction("");
		}
	}

	function onValidate(release: ReleaseCard) {
		void runAction(`Validating ${release.version}`, validate, ctx => held!.plain.validate({ releaseId: release.id }, ctx));
	}
	function onApprove(release: ReleaseCard) {
		if (!snapshot) return;
		void runAction(`Approving ${release.version}`, approve, ctx =>
			held!.plain.approve(
				{ releaseId: release.id, artifactDigest: release.artifactDigest, targetHome: snapshot.home },
				ctx,
			));
	}
	function onApply(approvalId: string) {
		void runAction("Applying approved update", apply, ctx => held!.plain.apply({ approvalId }, ctx));
	}
	function onRollback() {
		if (!snapshot?.rollback) return;
		const target = snapshot.rollback;
		void runAction(`Rolling back to ${target.version}`, rollback, ctx =>
			held!.plain.rollback(
				{ releaseId: target.releaseId, artifactDigest: target.artifactDigest, targetHome: snapshot.home },
				ctx,
			));
	}

	if (hold.kind === "unavailable") return <p role="status">Operator unavailable</p>;
	if (!held) return <p role="status">{hold.kind === "failed" ? "Operator unavailable" : "Connecting…"}</p>;
	const busy = pendingAction !== "" || offline;
	const pending = snapshot?.pendingApproval ?? null;

	return (
		<main
			data-updates-home={snapshot?.home}
			data-running-version={snapshot?.runningVersion ?? ""}
			style={{ width: "100%", maxWidth: 760, margin: "0 auto", padding: 16, overflow: "auto", boxSizing: "border-box" }}
		>
			<h1 style={{ fontSize: 22, fontWeight: 600, margin: "0 0 12px" }}>Manolo plugin updates</h1>
			{!snapshot ? (
				<p role="status">Loading…</p>
			) : (
				<>
					<section aria-label="Home status" style={{ padding: 12, border: "1px solid currentColor", borderRadius: 8, marginBottom: 16 }}>
						<p style={{ margin: "0 0 6px" }}>
							<strong>Target home:</strong> {snapshot.home} ({snapshot.role})
						</p>
						<p style={{ margin: "0 0 6px" }}>
							<strong>Running version:</strong> {snapshot.runningVersion ?? "unknown"}
						</p>
						<p style={{ margin: "0 0 6px" }}>
							<strong>Last good:</strong> {snapshot.lastGoodVersion ?? "none"}
						</p>
						<p style={{ margin: "0 0 6px" }}>
							<strong>Rollback version:</strong> {snapshot.rollbackVersion ?? "none"}
						</p>
						{snapshot.rollback && (
							<button
								type="button"
								aria-label={`Roll back to ${snapshot.rollback.version}`}
								disabled={busy}
								onClick={onRollback}
								style={{ padding: "8px 14px", borderRadius: 8, minHeight: 44, background: "#7a3e1d", color: "white" }}
							>
								Roll back to {snapshot.rollback.version}
							</button>
						)}
						{pending && (
							<div style={{ marginTop: 10 }}>
								<p role="status" style={{ margin: "0 0 6px" }}>
									Approved release {pending.releaseId} for {pending.targetHome}; ready to apply.
								</p>
								<button
									type="button"
									aria-label={`Apply approved ${pending.releaseId}`}
									disabled={busy}
									onClick={() => onApply(pending.approvalId)}
									style={{ padding: "8px 14px", borderRadius: 8, minHeight: 44, background: "#19644f", color: "white" }}
								>
									Apply approved update
								</button>
							</div>
						)}
					</section>
					{pendingAction && <p role="status">{pendingAction}…</p>}
					{offline && <p role="status">Updater reconnecting…</p>}
					{notice && <p role="alert">{notice}</p>}
					{snapshot.releases.map(release => {
						const cardPending = pending?.releaseId === release.id;
						const approvedElsewhere = pending !== null && !cardPending;
						const canApprove =
							release.compatible && release.validationKind === "passed" && !approvedElsewhere && !cardPending && !busy;
						return (
							<section
								key={release.id}
								aria-label={`Release ${release.version}`}
								data-release-id={release.id}
								data-validation={release.validationKind}
								data-compatible={String(release.compatible)}
								style={{ padding: 12, border: "1px solid currentColor", borderRadius: 8, marginBottom: 14 }}
							>
								<h2 style={{ fontSize: 18, margin: "0 0 8px" }}>
									{release.title} {release.version}
								</h2>
								<p style={{ margin: "0 0 4px" }}>{release.summary}</p>
								<p style={{ margin: "0 0 4px" }}>
									<strong>Artifact:</strong> <code>{release.artifactDigest}</code>
								</p>
								<p style={{ margin: "0 0 4px" }}>
									<strong>Target home:</strong> {snapshot.home}
								</p>
								<p style={{ margin: "0 0 4px" }}>
									<strong>Compatibility:</strong> {release.compatibility}
								</p>
								<p style={{ margin: "0 0 4px" }}>
									<strong>Validation:</strong> {release.validationKind}
								</p>
								<p style={{ margin: "0 0 4px" }}>
									<strong>Required restart:</strong> {release.requiredRestart ? "yes" : "no (live plugin apply)"}
								</p>
								<p style={{ margin: "0 0 8px" }}>
									<strong>Rollback version:</strong> {release.rollbackVersion ?? "none"}
								</p>
								<p style={{ margin: "0 0 4px" }}>
									<strong>Capabilities:</strong>
								</p>
								<ul style={{ margin: "0 0 8px", paddingLeft: 20 }}>
									{release.capabilities.map(capability => (
										<li key={capability}>{capability}</li>
									))}
								</ul>
								<p style={{ margin: "0 0 4px" }}>
									<strong>Tests:</strong>
								</p>
								<ul style={{ margin: "0 0 8px", paddingLeft: 20 }}>
									{release.tests.map(test => (
										<li key={test}>{test}</li>
									))}
								</ul>
								{release.validationLines.length > 0 && (
									<pre aria-label={`Validation lines ${release.version}`} style={{ overflow: "auto", padding: 8, border: "1px solid currentColor", borderRadius: 6 }}>
										{release.validationLines.join("\n")}
									</pre>
								)}
								<details style={{ margin: "8px 0" }}>
									<summary>Diff</summary>
									<pre aria-label={`Diff ${release.version}`} style={{ overflow: "auto", maxHeight: 200, padding: 8, border: "1px solid currentColor", borderRadius: 6 }}>
										{release.diff}
									</pre>
								</details>
								<div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
									<button
										type="button"
										aria-label={`Validate ${release.version}`}
										disabled={busy}
										onClick={() => onValidate(release)}
										style={{ padding: "8px 14px", borderRadius: 8, minHeight: 44 }}
									>
										Validate
									</button>
									<button
										type="button"
										aria-label={`Approve ${release.version}`}
										disabled={!canApprove}
										onClick={() => onApprove(release)}
										style={{ padding: "8px 14px", borderRadius: 8, minHeight: 44, background: canApprove ? "#19644f" : "#777", color: "white" }}
									>
										Approve update
									</button>
								</div>
							</section>
						);
					})}
					{snapshot.receipts.length > 0 && (
						<section aria-label="Receipts" style={{ marginTop: 16 }}>
							<h2 style={{ fontSize: 18, margin: "0 0 8px" }}>Recorded actions</h2>
							<ul style={{ paddingLeft: 20 }}>
								{snapshot.receipts.map(receipt => (
									<li key={receipt.id} style={{ overflowWrap: "anywhere" }}>
										{receipt.action} {receipt.releaseId ?? ""}: requested {receipt.requestedVersion}, running{" "}
										{receipt.runningVersion ?? "unknown"}, {receipt.ok ? "ok" : "refused"} — {receipt.message}
									</li>
								))}
							</ul>
						</section>
					)}
				</>
			)}
		</main>
	);
}
