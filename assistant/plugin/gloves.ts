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
	const lift = Math.max(0, (visit - 0.62) / 0.38);
	return {
		x: restX + (49 - restX) * reach - 4 * lift,
		y: restY + (31 - restY) * reach - 28 * lift,
		open: presenting ? 1 : reach,
		brace: active || presenting ? 1 : reach,
	};
}
export function gloves(ctx: CanvasRenderingContext2D, scene: Scene | null, visit: number, dark: boolean) {
	const { x, y, open, brace } = pose(scene, visit);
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
		const cuffX = cx + 10,
			cuffY = cy + 6;
		// Tailcoat sleeve bends at a low elbow; the brass button travels with the cuff.
		const elbow = 34 + visit * (side === 1 ? 10 : 0);
		plane(
			[
				[22, 38],
				[32, 35],
				[elbow + 6, 47],
				[elbow + 3, 56],
				[26, 55],
			],
			"#1b3946",
			dark ? "#577279" : edge,
		);
		plane(
			[
				[elbow - 7, 47],
				[elbow + 3, 56],
				[cuffX + 6, cuffY],
				[cuffX - 4, cuffY - 5],
			],
			"#112a35",
			dark ? "#55707b" : edge,
		);
		plane(
			[
				[elbow + 3, 56],
				[cuffX + 6, cuffY],
				[cuffX + 2, cuffY],
				[elbow, 51],
			],
			"#28505b",
			"#28505b",
			0.4,
		);
		ctx.translate(cx, cy);
		ctx.rotate(tilt);
		plane(
			[
				[6, -3],
				[14, 1],
				[11, 10],
				[3, 6],
			],
			ivory,
		);
		plane(
			[
				[4, 4],
				[12, 6],
				[11, 10],
				[3, 6],
			],
			fold,
			shadow,
			0.5,
		);
		ctx.beginPath();
		ctx.arc(10, 4, 1.55, 0, Math.PI * 2);
		ctx.fillStyle = brass;
		ctx.fill();
		ctx.strokeStyle = edge;
		ctx.lineWidth = 0.6;
		ctx.stroke();
		// Curled fingertips flatten into a ledge. Keep the thumb behind the object.
		plane(
			[
				[1, 0],
				[4, -6],
				[8, -9 - spread * 3],
				[10, -8 - spread * 3],
				[9, -4],
				[7, 2],
			],
			fold,
		);
		plane(
			[
				[8, -3],
				[7, 4],
				[0, 7],
				[-8, 6],
				[-13, 3],
				[-15, -1 - spread * 4],
				[-13, -3 - spread * 4],
				[-8, -1 - spread],
				[1, -3],
			],
			ivory,
		);
		plane(
			[
				[-13, 2],
				[-7, 2],
				[0, 3],
				[7, 0],
				[7, 4],
				[0, 7],
				[-8, 6],
			],
			fold,
			shadow,
			0.6,
		);
		plane(
			[
				[-10, 0],
				[-7, -3],
				[1, -4],
				[5, -2],
				[0, 0],
			],
			ivory,
			shadow,
			0.6,
		);
		ctx.strokeStyle = shadow;
		ctx.lineWidth = 0.8;
		ctx.beginPath();
		ctx.moveTo(-11, 3);
		ctx.lineTo(-2, 4);
		ctx.lineTo(1, 3);
		ctx.stroke();
		ctx.restore();
	}
	ctx.save();
	if (!scene?.seats.length) ctx.scale(1.24, 1.24);
	hand(-1, 11 + brace * 5, 54 - brace * 8, 0.18 + brace * 0.24, 0);
	hand(1, x, y, 0.24 - open * 0.38, open);
	ctx.restore();
}
