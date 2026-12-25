import type { Scene } from "./constellation.ts";

// The resting pose follows posture, never a timer. Only an observed exchange raises
// the presenting glove to the lens. Coordinates are in the portrait's 210-unit frame.
export function pose(scene: Scene | null, visit: number) {
	const seats = scene?.seats ?? [];
	const waiting = seats.some((s) => s.state === "waiting");
	const working = seats.some((s) => s.state === "running");
	const blocked = seats.some((s) => s.state === "blocked");
	const presenting = waiting && !blocked;
	const active = working && !blocked;
	const restX = presenting ? 32 : active ? 18 : 8;
	const restY = presenting ? 37 : active ? 48 : 53;
	const reach = Math.min(1, visit / 0.62);
	// Open the fingers on approach, pinch before lifting, reverse on release.
	const pinch = Math.min(1, Math.max(0, (visit - 0.54) / 0.16));
	const lift = Math.min(1, Math.max(0, (visit - 0.7) / 0.3));
	return {
		reach,
		pinch,
		x: restX + (49 - restX) * reach - 4 * lift,
		y: restY + (31 - restY) * reach - 28 * lift,
		open: presenting ? 1 : reach,
		brace: active || presenting ? 1 : reach,
	};
}
export function gloves(ctx: CanvasRenderingContext2D, scene: Scene | null, visit: number) {
	const { x, y, open, brace, reach, pinch } = pose(scene, visit);
	const edge = "#19303b",
		ivory = "#fff4dc",
		fold = "#c6c6b8",
		shadow = "#899da1",
		brass = "#d6aa66";
	function plane(points: number[][], color: string, stroke = edge, width = 1) {
		ctx.beginPath();
		for (const [x, y] of points) ctx.lineTo(x, y);
		ctx.closePath();
		ctx.fillStyle = color;
		ctx.fill();
		ctx.strokeStyle = stroke;
		ctx.lineWidth = width;
		ctx.stroke();
	}
	function hand(side: number, cx: number, cy: number, tilt: number, spread: number) {
		ctx.save();
		ctx.scale(side, 1);
		// The wrist ends at the cufflink; neither glove draws a sleeve back to the coat.
		ctx.translate(cx, cy);
		ctx.rotate(tilt);
		// Morph the resting outline rather than flipping the hand across the wrist.
		const turn = side === 1 ? reach : 0;
		const joint = (x: number, y: number, u: number, v: number) => [x + (u - x) * turn, y + (v - y) * turn];
		plane([joint(6, -3, -4, 9), joint(14, 1, 6, 8), joint(11, 10, 7, 15), joint(3, 6, -4, 16)], ivory);
		plane([joint(4, 4, -4, 12), joint(12, 6, 7, 11), joint(11, 10, 7, 15), joint(3, 6, -4, 16)], fold, shadow, 0.5);
		ctx.beginPath();
		ctx.arc(10 - 8 * turn, 4 + 9 * turn, 1.55, 0, Math.PI * 2);
		ctx.fillStyle = brass;
		ctx.fill();
		ctx.strokeStyle = edge;
		ctx.lineWidth = 0.6;
		ctx.stroke();
		// Curled fingertips flatten into a ledge. Keep the thumb behind the object.
		plane(
			[
				joint(1, 0, -3, 6),
				joint(4, -6, -10, -1),
				joint(8, -9 - spread * 3, -13 + pinch * 5, -10),
				joint(10, -8 - spread * 3, -10 + pinch * 5, -11),
				joint(9, -4, -6 + pinch * 4, -4),
				joint(7, 2, 3, 1),
			],
			fold,
		);
		plane(
			[
				joint(8, -3, -6, 1),
				joint(7, 4, -4, 9),
				joint(0, 7, 4, 10),
				joint(-8, 6, 8, 5),
				joint(-13, 3, 11, -3),
				joint(-15, -1 - spread * 4, 13 - pinch * 5, -12),
				joint(-13, -3 - spread * 4, 10 - pinch * 5, -13),
				joint(-8, -1 - spread, 6 - pinch * 4, -5),
				joint(1, -3, 2, 0),
			],
			ivory,
		);
		plane(
			[
				joint(-13, 2, 8, 2),
				joint(-7, 2, 4, 3),
				joint(0, 3, 0, 5),
				joint(7, 0, -5, 2),
				joint(7, 4, -4, 9),
				joint(0, 7, 4, 10),
				joint(-8, 6, 8, 5),
			],
			fold,
			shadow,
			0.6,
		);
		plane(
			[joint(-10, 0, 8, 1), joint(-7, -3, 5, -2), joint(1, -4, 0, -2), joint(5, -2, -1, 2), joint(0, 0, 4, 3)],
			ivory,
			shadow,
			0.6,
		);
		ctx.strokeStyle = shadow;
		ctx.lineWidth = 0.8;
		ctx.beginPath();
		ctx.moveTo(-11 + 18 * turn, 3 + turn);
		ctx.lineTo(-2 + 5 * turn, 4 + 2 * turn);
		ctx.lineTo(1 - 2 * turn, 3 + 2 * turn);
		ctx.stroke();
		ctx.restore();
	}
	ctx.save();
	if (!scene?.seats.length) ctx.scale(1.24, 1.24);
	hand(-1, 11 + brace * 5, 54 - brace * 8, 0.18 + brace * 0.24, 0);
	hand(1, x, y, (0.24 - open * 0.38) * (1 - reach), open);
	ctx.restore();
}
