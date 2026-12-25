import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import s from "./web.module.css";

// The card producers subscribe independently. Project only direct, explicitly keyed children;
// never move their DOM or remount an editor when a background snapshot arrives.
export function Stage({ today, children }: { today: boolean; children: ReactNode }) {
	const body = useRef<HTMLDivElement>(null);
	const [cards, list] = useState<{ id: string; title: string }[]>([]);
	const [pinned, pin] = useState("");
	const [folded, fold] = useState<string[]>([]);
	const scroll = useRef(new Map<string, number>());
	const open = cards.filter((c) => !folded.includes(c.id));
	const current = open.find((c) => c.id === pinned) ?? open[0];
	const index = current ? open.indexOf(current) : -1;
	function select(id: string) {
		fold((old) => old.filter((key) => key !== id));
		pin(id);
	}
	useLayoutEffect(() => {
		if (!today) return;
		const root = body.current!;
		function scan() {
			const rows = Array.from(root.querySelectorAll<HTMLElement>(":scope > [data-card]"));
			const next = rows.map((el) => ({
				id: el.dataset.card!,
				title: (el.querySelector("h3,strong")?.textContent || el.dataset.label || "Decision").slice(0, 42),
			}));
			list(next);
			const requested = rows.find((el) => el.hasAttribute("data-present") && !el.hasAttribute("data-presented"));
			if (requested) {
				requested.setAttribute("data-presented", "");
				select(requested.dataset.card!);
			}
		}
		scan();
		const observer = new MutationObserver(scan);
		observer.observe(root, { childList: true, attributes: true, attributeFilter: ["data-card", "data-present"] });
		return () => observer.disconnect();
	}, [today]);
	useLayoutEffect(() => {
		if (!today) return;
		const root = body.current!;
		for (const el of root.querySelectorAll<HTMLElement>(":scope > [data-card]"))
			el.toggleAttribute("data-front", el.dataset.card === current?.id);
		if (current && current.id !== pinned) pin(current.id);
	}, [today, current, pinned, cards]);
	useLayoutEffect(() => {
		if (!today) return;
		const root = body.current!;
		root.scrollTop = scroll.current.get(current?.id ?? "") ?? 0;
	}, [today, current?.id]);
	return (
		<>
			{today && current && (
				<div className={s.deck} aria-label="Card controls">
					<small role="status">
						{index + 1} / {open.length}
					</small>
					{open.length > 1 && (
						<>
							<button
								aria-label="Previous card"
								onClick={() => select(open[(index + open.length - 1) % open.length].id)}
							>
								←
							</button>
							<button aria-label="Next card" onClick={() => select(open[(index + 1) % open.length].id)}>
								→
							</button>
						</>
					)}
					<button onClick={() => fold((old) => [...old.filter((id) => id !== current.id), current.id].slice(-256))}>
						− Minimize
					</button>
					{open.length > 1 && <button onClick={() => fold(cards.map((c) => c.id))}>Hide all</button>}
				</div>
			)}
			<div
				ref={body}
				onScroll={(event) => {
					if (today && current) scroll.current.set(current.id, event.currentTarget.scrollTop);
				}}
				className={today ? s.stage : s.flow}
				data-stage={today ? "" : undefined}
				data-covered={today && current ? "" : undefined}
				data-stack={open.length > 1 ? "" : undefined}
			>
				{children}
			</div>
			{today && cards.length > open.length && (
				<div className={s.rail} aria-label="Minimized cards">
					{cards
						.filter((c) => folded.includes(c.id))
						.map((c) => (
							<button key={c.id} onClick={() => select(c.id)}>
								↑ {c.title}
							</button>
						))}
				</div>
			)}
		</>
	);
}
