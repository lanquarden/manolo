import { pose } from "./gloves.ts";
import { letters, visitDuration, type Scene } from "./constellation.ts";
export const finishes = {
	Jade: { hue: 174, watch: 0.2 },
	Indigo: { hue: 231, watch: 0.14 },
	Copper: { hue: 25, watch: 0.23 },
	Minimal: { hue: 191, watch: 0 },
};
export type Finish = keyof typeof finishes;
export type Tier = 0 | 1 | 2 | 3;
// Exact catalog IDs only. These are visual family groupings, not provider attestations.
export function visualTier(model?: string): Tier {
	switch (model) {
		case "gpt-6-luna":
			return 1;
		case "gpt-6.2-sol":
			return 2;
		case "gpt-6.3-astra":
			return 3;
		default:
			return 0;
	}
}
const { sin, cos, PI } = Math;
const tau = 2 * PI;
type Point = [number, number, number];
// A regular tetrahedron, octahedron and icosahedron inscribed in the same sphere.
function solid(tier: Tier) {
	const points: Point[] = [];
	const ring = (n: number, y: number, offset: number) => {
		const r = Math.sqrt(1 - y * y);
		for (let i = 0; i < n; i++) {
			const a = (i * tau) / n + offset;
			points.push([r * cos(a), y, r * sin(a)]);
		}
	};
	if (tier === 1) {
		points.push([0, -1, 0]);
		ring(3, 1 / 3, 0);
	}
	if (tier === 2) {
		points.push([0, -1, 0], [0, 1, 0]);
		ring(4, 0, 0);
	}
	if (tier === 3) {
		points.push([0, -1, 0], [0, 1, 0]);
		ring(5, -1 / Math.sqrt(5), 0);
		ring(5, 1 / Math.sqrt(5), PI / 5);
	}
	const faces: number[][] = [];
	const edge = (a: number, b: number) =>
		Math.hypot(...points[a].map((x, i) => x - points[b][i])) < [0, 1.64, 1.42, 1.06][tier];
	for (let a = 0; a < points.length; a++)
		for (let b = 0; b < a; b++)
			for (let c = 0; c < b; c++) if (edge(a, b) && edge(b, c) && edge(c, a)) faces.push([a, b, c]);
	return { points, faces };
}
export const solids = ([0, 1, 2, 3] as const).map(solid);
function gem(ctx: CanvasRenderingContext2D, tier: Tier, spin: number, hue: number, dark: boolean) {
	const { points, faces } = solids[tier];
	const pitch = 0.48 + sin(spin * 0.63) * 0.46;
	const vertices = points.map(([x, y, z]) => {
		const depth = z * cos(spin) - x * sin(spin);
		const v = y * cos(pitch) - depth * sin(pitch),
			w = y * sin(pitch) + depth * cos(pitch);
		const scale = 15 / (1.05 - 0.12 * w);
		return [(x * cos(spin) + z * sin(spin)) * scale, v * scale, w];
	});
	if (!tier) {
		// No known tier: an open, turning armillary instead of a low-tier claim.
		ctx.strokeStyle = `hsl(${hue} 36% ${dark ? 74 : 32}%)`;
		ctx.lineWidth = 1.5;
		ctx.beginPath();
		ctx.arc(0, 0, 11, 0, tau);
		ctx.stroke();
		ctx.beginPath();
		ctx.ellipse(0, 0, 2 + 8 * Math.abs(cos(spin)), 11, 0.55, 0, tau);
		ctx.stroke();
		return;
	}
	const depth = ([a, b, c]: number[]) => vertices[a][2] + vertices[b][2] + vertices[c][2];
	for (const face of [...faces].sort((a, b) => depth(a) - depth(b))) {
		const [a, b, c] = face.map((i) => vertices[i]);
		const light = (a[2] + b[2] + c[2]) * 9 - (a[0] + b[0] + c[0] + a[1] + b[1] + c[1]) * 0.63;
		ctx.beginPath();
		for (const [x, y] of [a, b, c]) ctx.lineTo(x, y);
		ctx.closePath();
		ctx.fillStyle = `hsl(${hue + light * 0.23} 43% ${Math.min(86, Math.max(18, (dark ? 42 : 30) + light))}%)`;
		ctx.fill();
		ctx.strokeStyle = dark ? "#efffff99" : "#15253285";
		ctx.lineWidth = 0.68;
		ctx.stroke();
	}
}
const smooth = (x: number) => {
	const v = Math.max(0, Math.min(1, x));
	return v * v * (3 - 2 * v);
};
// Incoming: ease in, linger, release. Outgoing: gather quickly, then glide away.
export function inspection(scene: Scene, id: string, now: number) {
	const f = scene.flights.find((event) => event.id === id);
	if (!f) return 0;
	const u = (now - f.start) / visitDuration;
	const out = f.kind === "steer" || f.kind === "dispatch";
	return smooth(u / (out ? 0.22 : 0.49)) * smooth((1 - u) / (out ? 0.52 : 0.25));
}
export function satellites(
	ctx: CanvasRenderingContext2D,
	scene: Scene,
	time: number,
	now: number,
	dark: boolean,
	hue: number,
	tiers: ReadonlyMap<string, Tier>,
) {
	const bodies = scene.seats
		.map((star) => {
			const angle = ([0, 2, 1, 3][star.slot] * PI) / 2 - 0.54 + time * 0.15;
			const visit = inspection(scene, star.id, now);
			// Follow the rim rather than crossing Manolo's face. Blend the shortest signed angle.
			const elapsed = visit ? (now - scene.flights.find((f) => f.id === star.id)!.start) / 1000 : 0;
			// Reach a rendezvous off the right shoulder, then ride the palm up to the lens.
			const reach = Math.min(1, visit / 0.62);
			const turns = Math.round((angle - 0.15 * elapsed - 0.32) / tau);
			const theta = angle + (turns * tau + 0.32 - angle) * reach;
			const r = 80 - reach * 28;
			const z = sin(angle);
			const palm = pose(scene, visit);
			const x = reach === 1 ? palm.x : r * cos(theta);
			const y = reach === 1 ? palm.y - 15 : r * sin(theta) * 0.96;
			return { star, visit, z, theta, x, y };
		})
		.sort((a, b) => a.visit - b.visit || a.z - b.z);
	for (const { star, visit, z, theta, x, y } of bodies) {
		ctx.save();
		ctx.translate(x, y);
		const scale = 0.94 + z * 0.1 + visit * 0.12;
		ctx.scale(scale, scale);
		const spin = time * (star.state === "running" ? 1.1 : 0.48) + star.slot * 1.73 + 0.42;
		gem(ctx, tiers.get(star.session) ?? 0, spin, hue + (star.slot % 2) * 18, dark);
		ctx.restore();
		ctx.font = "600 13px system-ui";
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";
		ctx.fillStyle = dark ? "#dceae9" : "#243846";
		ctx.fillText(letters[star.slot], x + 19 * sin(theta), y - 19 * cos(theta));
	}
}
