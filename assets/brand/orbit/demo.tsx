import { createRoot } from "react-dom/client";
import { useState, useEffect } from "react";
import type { Finish, Tier } from "../../../assistant/plugin/satellites.ts";
import { Key, Orbit, FinishPicker } from "../../../assistant/plugin/orbit.tsx";
import {
	reconcile,
	steer,
	type Scene,
	type State,
	type Star,
	letters,
} from "../../../assistant/plugin/constellation.ts";
import "./demo.css";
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
const titles = ["Route planning", "Fare comparison", "Weather check", "Hotel shortlist"];
const tour = [
	"Dispatch two",
	"Two directions",
	"Switch model",
	"Progress",
	"Attention",
	"Resume work",
	"Two directions",
	"Finish A",
	"Close A",
	"Finish B",
] as const;
type Action = (typeof tour)[number] | "Waiting" | "Blocked" | "Refresh" | "Crowded" | "Reset";
function Demo() {
	const [scene, set] = useState<Scene>(empty);
	const [history, record] = useState<string[]>([]);
	const [model, switchTo] = useState("Nova S");
	const [finish, changeFinish] = useState<Finish>("Jade");
	const [dark, toggle] = useState(true);
	const [step, advance] = useState(-1);
	const [selected, inspect] = useState("");
	const [compact, resize] = useState(false);
	const [a, b] = scene.sky.stars;
	const pair = scene.sky.total === 2;
	const active = scene.seats.some((s) => s.state === "running");
	const names = [model, "Atlas 4", "Model ?", "Very-long-selected-model-name-for-small-screens"];
	const tiers = new Map<string, Tier>([
		["session-1", model === "Nova S" ? 1 : 3],
		["session-2", 2],
		["session-4", 3],
	]);
	const focus = scene.seats.find((s) => s.id === selected);
	function run(action: Action) {
		const time = performance.now();
		function log(text: string) {
			record((prev) => [text, ...prev].slice(0, 6));
		}
		function sample(stars: Star[]) {
			return reconcile(
				{ ...scene, at: time },
				{ stars, total: stars.length, cursor: Math.max(scene.sky.cursor, ...stars.map((s) => s.serial)) },
				time,
			);
		}
		switch (action) {
			case "Reset":
				set(empty());
				record([]);
				switchTo("Nova S");
				inspect("");
				break;
			case "Dispatch two":
				set(reconcile({ ...empty(), at: time }, { stars: [task(1), task(2)], total: 2, cursor: 2 }, time));
				switchTo("Nova S");
				inspect("");
				log("Dispatch → A + B · parallel start");
				break;
			case "Two directions":
				set(steer(sample([a, { ...b, answeredAt: b.answeredAt + 1 }]), a.id, time));
				log("Steer → A   /   Reply ← B");
				break;
			case "Switch model": {
				const name = model === "Nova S" ? "Nova XL" : "Nova S";
				switchTo(name);
				log(`A · ${model} → ${name}`);
				break;
			}
			case "Progress":
				set(
					sample([
						{ ...a, report: a.report + 1 },
						{ ...b, report: b.report + 1 },
					]),
				);
				log("Progress reports ← A + B");
				break;
			case "Waiting":
				set(
					sample([
						{ ...a, state: "waiting" },
						{ ...b, state: "idle" },
					]),
				);
				log("A · awaiting your input");
				break;
			case "Blocked":
				set(
					sample([
						{ ...a, state: "blocked" },
						{ ...b, state: "idle" },
					]),
				);
				log("A · blocked");
				break;
			case "Attention":
				set(
					sample([
						{ ...a, state: "waiting" },
						{ ...b, state: "blocked" },
					]),
				);
				log("A needs input · B blocked");
				break;
			case "Resume work":
				set(
					sample([
						{ ...a, state: "running" },
						{ ...b, state: "running" },
					]),
				);
				log("A + B · work resumed");
				break;
			case "Finish A":
				set(
					sample([
						{ ...a, state: "finished", report: a.report + 1 },
						{ ...b, state: "idle" },
					]),
				);
				log("Result ← A · B idle");
				break;
			case "Close A":
				set(sample([b]));
				log("A closed · B keeps its orbit");
				break;
			case "Finish B":
				set(sample([{ ...a, state: "finished", report: a.report + 1 }]));
				log("Result ← B · ready for review");
				break;
			case "Refresh":
				set(reconcile({ ...scene, flights: [] }, scene.sky, time));
				log("Refresh · no replay");
				break;
			case "Crowded":
				set(
					reconcile(
						undefined,
						{ stars: [task(1), task(2, "idle"), task(3, "unknown"), task(4, "waiting")], total: 42, cursor: 42 },
						time,
					),
				);
				inspect("");
				log("42 tasks · 4 visible · snapshot");
				break;
		}
	}
	useEffect(() => {
		if (step < 0) return;
		const timer = setTimeout(
			() => {
				if (step < tour.length) {
					run(tour[step]);
					advance(step + 1);
				} else advance(-1);
			},
			step === 0 ? 250 : 2350,
		);
		const stop = () => {
			if (document.hidden) advance(-1);
		};
		document.addEventListener("visibilitychange", stop);
		return () => {
			clearTimeout(timer);
			document.removeEventListener("visibilitychange", stop);
		};
	}, [step]);
	const button = (action: Action, enabled = true) => (
		<button
			key={action}
			disabled={!enabled}
			onClick={() => {
				advance(-1);
				run(action);
			}}
		>
			{action}
		</button>
	);
	const heading = !a
		? "At rest"
		: active
			? "Work in progress"
			: scene.seats.some((s) => s.state === "blocked")
				? "Needs attention"
				: "Ready for review";
	return (
		<main data-demo>
			<header>
				<span>MANOLO</span>
				<FinishPicker finish={finish} change={changeFinish} />
				<button
					onClick={() => {
						document.documentElement.dataset.colorScheme = dark ? "light" : "dark";
						toggle(!dark);
					}}
				>
					{dark ? "Light" : "Dark"}
				</button>
			</header>
			<div className="layout">
				<section className="instrument">
					<div className="meta">
						<span>SYNTHETIC · OFFLINE</span>
						<button onClick={() => resize(!compact)}>{compact ? "Enlarge" : "Today size"}</button>
					</div>
					<div className={compact ? "dial compact" : "dial"}>
						<Orbit finish={finish} tiers={tiers} scene={scene} working={active} waiting={false} blocked={false} />
					</div>
					<h1>{heading}</h1>
					<Key
						scene={scene}
						model={(s) => <bdi>{names[s.serial - 1]}</bdi>}
						open={(id) => inspect((id || "more") === selected ? "" : id || "more")}
					/>
					{focus ? (
						<aside>
							<b>
								{letters[focus.slot]} · {titles[focus.serial - 1]}
							</b>
							<br />
							{focus.report} {focus.report === 1 ? "report" : "reports"} · {focus.answeredAt}{" "}
							{focus.answeredAt === 1 ? "reply" : "replies"} · {names[focus.serial - 1]} ·{" "}
							{tiers.get(focus.session) ? `Tier ${tiers.get(focus.session)}` : "Tier unknown"}
						</aside>
					) : selected === "more" && scene.sky.total > 4 ? (
						<aside>38 additional tasks grouped · no hidden traffic drawn</aside>
					) : null}
					<output aria-live="polite">{history[0] ?? "Play the tour or dispatch two tasks"}</output>
				</section>
				<section className="panel">
					<div className="controls">
						<button
							className="play"
							onClick={() => {
								if (step >= 0) advance(-1);
								else {
									run("Reset");
									advance(0);
								}
							}}
						>
							{step >= 0 ? `Stop tour · ${step}/${tour.length}` : "▶ Play tour"}
						</button>
						{button("Reset")}
					</div>
					<h2>Task controls</h2>
					<div className="grid">
						{button("Dispatch two", !pair)}
						{button("Switch model", pair)}
						{button("Two directions", pair)}
						{button("Progress", pair)}
						{button("Waiting", pair)}
						{button("Blocked", pair)}
						{button("Attention", pair)}
						{button("Resume work", pair)}
						{button("Finish A", pair)}
						{pair ? button("Close A", a.state === "finished") : button("Finish B", scene.sky.total === 1)}
						{button("Refresh", !!a)}
						{button("Crowded")}
					</div>
					<h2>Signal log</h2>
					<div className="legend">
						<span>→ Outbound</span>
						<span>← Inbound</span>
					</div>
					<ol>{history.length ? history.map((line, i) => <li key={i}>{line}</li>) : <li>No events yet</li>}</ol>
				</section>
			</div>
		</main>
	);
}
document.documentElement.dataset.colorScheme = "dark";
createRoot(document.querySelector("#demo")!).render(<Demo />);
