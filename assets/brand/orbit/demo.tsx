import { createRoot } from "react-dom/client";
import { useState } from "react";
import { Key, Orbit } from "../../../assistant/plugin/orbit.tsx";
import { reconcile, steer, type Scene, type State, type Star } from "../../../assistant/plugin/constellation.ts";
import s from "../../../assistant/plugin/web.module.css";
const task = (serial: number, state: State = "running"): Star => ({
	serial,
	id: `run-${serial}`,
	session: `session-${serial}`,
	state,
	answeredAt: 0,
	report: 0,
	sent: true,
});
const empty = () => reconcile(undefined, { stars: [], total: 0, cursor: 0 }, performance.now());
function Demo() {
	const [scene, set] = useState<Scene>(empty);
	const [label, log] = useState("Idle · no tasks");
	const [model, switchTo] = useState("Nova S");
	const [dark, toggle] = useState(false);
	const now = () => performance.now();
	function simulate(label: string, stars: Star[], total = stars.length) {
		log(label);
		// Synthetic controls represent consecutive samples, even if the reviewer paused for a minute.
		set(
			reconcile(
				{ ...scene, at: now() },
				{ stars, total, cursor: Math.max(scene.sky.cursor, ...stars.map((s) => s.serial)) },
				now(),
			),
		);
	}
	const [a, b] = scene.sky.stars;
	const pair = scene.sky.total === 2;
	const active = scene.seats.some((s) => s.state === "running");
	const names = [model, "Atlas 4", "Model ?", "Very-long-selected-model-name-for-small-screens"];
	return (
		<main className={s.page} data-demo>
			<div className={s.shell}>
				<header>
					<strong>Manolo</strong>
					<button
						onClick={() => {
							document.documentElement.dataset.colorScheme = dark ? "light" : "dark";
							toggle(!dark);
						}}
					>
						{dark ? "Light" : "Dark"}
					</button>
				</header>
				<section className={s.hero}>
					<div style={{ width: 160, height: 160 }}>
						<Orbit scene={scene} working={active} waiting={false} blocked={false} />
					</div>
					<Key
						scene={scene}
						model={(s) => <bdi>{names[s.serial - 1]}</bdi>}
						open={(id) => log(id ? `Inspect ${id}` : "All tasks")}
					/>
					<h1>{active ? "Work in progress" : "Today"}</h1>
					<small>SYNTHETIC EVENTS · offline preview</small>
					<output>{label}</output>
				</section>
				<div className={s.actions}>
					<button
						onClick={() => {
							set(empty());
							switchTo("Nova S");
							log("Idle · no tasks");
						}}
					>
						Reset
					</button>
					<button disabled={!!a} onClick={() => simulate("Dispatch → A + B", [task(1), task(2)])}>
						Dispatch two
					</button>
					<button
						disabled={!pair}
						onClick={() => {
							switchTo(model === "Nova S" ? "Nova XL" : "Nova S");
							log("A · model changed");
						}}
					>
						Switch model
					</button>
					<button
						disabled={!pair}
						onClick={() => {
							const time = now();
							const next = reconcile(
								{ ...scene, at: time },
								{ ...scene.sky, stars: [a, { ...b, answeredAt: b.answeredAt + 1 }] },
								time,
							);
							set(steer(next, a.id, time));
							log("Steer → A · Reply ← B");
						}}
					>
						Two directions
					</button>
					<button
						disabled={!pair}
						onClick={() =>
							simulate("A waiting · B blocked", [
								{ ...a, state: "waiting" },
								{ ...b, state: "blocked" },
							])
						}
					>
						Attention
					</button>
					<button
						disabled={!pair}
						onClick={() =>
							simulate("Report ← A · B idle", [
								{ ...a, report: a.report + 1, state: "finished" },
								{ ...b, state: "idle" },
							])
						}
					>
						Finish A
					</button>
					<button
						disabled={!pair}
						onClick={() => {
							set(reconcile(undefined, scene.sky, now()));
							log("Refresh · no replay");
						}}
					>
						Refresh
					</button>
					<button
						onClick={() => {
							set(
								reconcile(
									undefined,
									{ stars: [task(1), task(2, "idle"), task(3, "unknown"), task(4, "waiting")], total: 42, cursor: 42 },
									now(),
								),
							);
							log("42 tasks · snapshot");
						}}
					>
						Crowded
					</button>
				</div>
			</div>
		</main>
	);
}
document.documentElement.dataset.colorScheme = "light";
createRoot(document.querySelector("#demo")!).render(<Demo />);
