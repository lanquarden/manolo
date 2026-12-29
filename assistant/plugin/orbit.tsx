import { type ReactNode, useEffect, useRef, useState } from "react";
import { type Activity, paintOrbit } from "./orbit-painter.ts";
import { finishes, type Finish, type Tier } from "./satellites.ts";
import { ManoloIcon } from "./pulse.tsx";

import { letters, symbols, type Scene, type Seat } from "./constellation.ts";
import s from "./orbit.module.css";

export function Key({
	scene,
	model,
	open,
}: {
	scene: Scene;
	model: (seat: Seat) => ReactNode;
	open: (id: string) => void;
}) {
	if (!scene.seats.length) return null;
	const extra = scene.sky.total - scene.seats.length;
	return (
		<div className={s.key} role="group" aria-label="Task activity and selected models">
			{scene.seats.map((star) => (
				<button type="button" key={star.id} onClick={() => open(star.id)}>
					<strong>{letters[star.slot]}</strong>
					<span>
						<span aria-hidden="true">{symbols[star.state]} </span>
						{star.state}
					</span>
					<span className={s.model}>{model(star)}</span>
				</button>
			))}
			{extra > 0 && (
				<button type="button" onClick={() => open("")}>
					+{extra} more
				</button>
			)}
		</div>
	);
}
export function FinishPicker({ finish, change }: { finish: Finish; change: (f: Finish) => void }) {
	return (
		<select
			className={s.finish}
			aria-label="Orbit theme"
			value={finish}
			onChange={(e) => change(e.target.value as Finish)}
		>
			{Object.keys(finishes).map((f) => (
				<option key={f}>{f}</option>
			))}
		</select>
	);
}
export function Orbit({
	working,
	waiting,
	blocked,
	scene,
	finish,
	tiers,
}: Activity & { scene?: Scene; finish: Finish; tiers: ReadonlyMap<string, Tier> }) {
	const ref = useRef<HTMLCanvasElement>(null);
	const time = useRef(0);
	const [fallback, setFallback] = useState(false);
	useEffect(() => {
		const canvas = ref.current;
		if (!canvas) return;
		const ctx = canvas.getContext("2d");
		if (!ctx) {
			setFallback(true);
			return;
		}
		const reduced = matchMedia("(prefers-reduced-motion: reduce)");
		const system = matchMedia("(prefers-color-scheme: dark)");
		const root = document.documentElement;
		const activity = { working, waiting, blocked };
		let visible = false,
			disposed = false,
			dark = false,
			frame = 0,
			previous = 0;
		const draw = () =>
			paintOrbit(
				ctx,
				time.current,
				activity,
				dark,
				scene ?? null,
				reduced.matches ? Infinity : performance.now(),
				finish,
				tiers,
			);
		function tick(now: number) {
			if (disposed || reduced.matches || !visible || document.hidden) return;
			const elapsed = now - previous;
			if (elapsed >= 1000 / 25) {
				time.current += (Math.min(elapsed, 100) / 1000) * (working ? 1 : 0.23);
				previous = now;
				draw();
			}
			frame = requestAnimationFrame(tick);
		}
		function refresh() {
			if (disposed) return;
			cancelAnimationFrame(frame);
			delete canvas.dataset.motion;
			if (!visible || document.hidden) return;
			dark = root.dataset.colorScheme ? root.dataset.colorScheme === "dark" : system.matches;
			draw();
			// Only advertise a rendered frame, never a cleared or not-yet-visible canvas.
			if (canvas.width) canvas.dataset.motion = reduced.matches ? "still" : "animated";
			previous = performance.now();
			if (!reduced.matches) frame = requestAnimationFrame(tick);
		}
		const visibility = new IntersectionObserver(([entry]) => {
			visible = entry.isIntersecting;
			refresh();
		});
		visibility.observe(canvas);
		const size = new ResizeObserver(() => {
			canvas.width = canvas.height = Math.round(canvas.clientWidth * Math.min(devicePixelRatio, 2));
			refresh();
		});
		size.observe(canvas);
		const theme = new MutationObserver(refresh);
		theme.observe(root, { attributeFilter: ["data-color-scheme"] });
		for (const query of [reduced, system]) query.addEventListener("change", refresh);
		document.addEventListener("visibilitychange", refresh);
		return () => {
			disposed = true;
			cancelAnimationFrame(frame);
			delete canvas.dataset.motion;
			theme.disconnect();
			visibility.disconnect();
			size.disconnect();
			for (const query of [reduced, system]) query.removeEventListener("change", refresh);
			document.removeEventListener("visibilitychange", refresh);
		};
	}, [working, waiting, blocked, scene, finish, tiers]);
	if (fallback)
		return (
			<span style={{ fontSize: 100 }}>
				<ManoloIcon />
			</span>
		);
	return (
		<canvas
			aria-hidden="true"
			ref={ref}
			style={{ width: "100%", height: "100%", display: "block", pointerEvents: "none" }}
		/>
	);
}
