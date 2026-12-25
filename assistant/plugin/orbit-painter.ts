import { watch } from "./watch.ts";
import { letters, type Scene } from "./constellation.ts";
const { sin, cos, PI } = Math;
const tau = PI * 2;
export type Activity = { working: boolean; waiting: boolean; blocked: boolean };
export function paintOrbit(
	ctx: CanvasRenderingContext2D,
	time: number,
	{ working, waiting, blocked }: Activity,
	dark: boolean,
	scene?: Scene | null,
	now = Infinity,
) {
	const canvas = ctx.canvas;
	const palette = dark
		? ["#101d27", "#def2f3", "#64e3cd", "#ffc176", "#ff917c"]
		: ["#f5f6ef", "#172e3b", "#006962", "#9a5204", "#b13229"];
	const [paper, ink, accent, amber, red] = palette;
	// Model coordinates: +z towards the viewer. Shallow yaw and pitch keep
	// the hand-ordered surfaces valid; this isn't a general-purpose mesh viewer.
	function portrait(t: number) {
		const dressed = scene !== undefined;
		const [paper, ink, accent, amber] = dressed ? ["#f7e3bb", "#101e27", "#187578", "#b46c31"] : palette;
		const yaw = (dressed ? 0.27 : 0.17) * sin(t * 0.55),
			pitch = (dressed ? 0.095 : 0.07) * cos(t * 0.75);
		function project([x, y, z]: number[]): [number, number] {
			const depth = z * cos(yaw) - x * sin(yaw);
			const scale = 350 / (350 - depth * cos(pitch) - y * sin(pitch));
			return [(x * cos(yaw) + z * sin(yaw)) * scale, (y * cos(pitch) - depth * sin(pitch)) * scale];
		}
		function path(points: number[][], color = ink, width = 1.6, fill: string | null = null, alpha = 1) {
			ctx.globalAlpha = alpha;
			ctx.beginPath();
			for (const p of points) ctx.lineTo(...project(p));
			if (fill) {
				ctx.closePath();
				ctx.fillStyle = fill;
				ctx.fill();
			}
			ctx.strokeStyle = color;
			ctx.lineWidth = width;
			ctx.stroke();
			ctx.globalAlpha = 1;
		}
		function mesh(rim: number[][], peak: number[], color: string, tint: number) {
			const cap = dressed && color === accent;
			path(rim, cap ? "#7cd6cc" : color, 1.9, cap ? "#0c353b" : paper);
			rim.forEach((v, i) => {
				if (cap) {
					const fabric = [
						"#306469",
						"#3e8584",
						"#31746f",
						"#286263",
						"#1a474f",
						"#0f353d",
						"#152c38",
						"#143942",
						"#21545b",
						"#276567",
					][i];
					path([v, peak, rim[(i + 1) % rim.length]], fabric, 1, fabric);
				} else path([v, peak, rim[(i + 1) % rim.length]], color, 0.85, color, tint * (1 + (i % 3)));
				path([v, peak], cap ? "#a0e3d3" : color, 1, null, cap ? 0.48 : 0.55);
			});
		}
		const sides = [-1, 1];
		if (dressed) {
			// Cutaway jacket, pointed starched collar and folded satin bow.
			for (const d of sides) {
				const side = (points: number[][], fill: string, edge = "#d8ac6c") =>
					path(
						points.map(([x, y, z]) => [d * x, y, z]),
						edge,
						1,
						fill,
					);
				side(
					[
						[0, 42, 2],
						[24, 35, 0],
						[49, 59, -2],
						[36, 82, 0],
						[0, 92, 3],
					],
					"#112632",
				);
				side(
					[
						[0, 42, 3],
						[24, 37, 2],
						[0, 90, 8],
					],
					"#f6e5c4",
				);
				side(
					[
						[23, 38, 1],
						[36, 48, 1],
						[28, 54, 4],
						[37, 58, 3],
						[5, 87, 7],
					],
					d === 1 ? "#19313b" : "#28505b",
				);
				side(
					[
						[0, 53, 7],
						[20, 33, 3],
						[23, 40, 4],
						[13, 66, 8],
					],
					d === 1 ? "#dbc29f" : "#fff3d4",
					"#647880",
				);
				side(
					[
						[0, 61, 15],
						[16, 53, 12],
						[19, 55, 11],
						[18, 69, 11],
						[14, 71, 10],
					],
					"#103139",
				);
				side(
					[
						[0, 61, 15],
						[16, 53, 12],
						[11, 61, 18],
					],
					"#3a7276",
					"#326267",
				);
				side(
					[
						[0, 61, 15],
						[11, 61, 18],
						[16, 69, 12],
					],
					"#1b5155",
					"#1b5155",
				);
			}
			mesh(
				[
					[-4, 57, 17],
					[4, 57, 17],
					[5, 65, 17],
					[-5, 65, 17],
				],
				[0, 60, 21],
				amber,
				0.18,
			);
		}

		for (const s of sides) {
			mesh(
				[
					[32 * s, -10, 0],
					[42 * s, -13, -2],
					[47 * s, -6, -3],
					[44 * s, 5, 0],
					[34 * s, 10, 2],
				],
				[40 * s, -3, 6],
				ink,
				0.04,
			);
		}
		const chin = [0, 55, 7];
		const face = [
			[-33, -25, 0],
			[0, -32, 7],
			[33, -28, 0],
			[35, 0, 4],
			[30, 25, 4],
			[16, 42, 6],
			[17, 51, 2],
			chin,
			[-17, 51, 2],
			[-16, 42, 6],
			[-30, 25, 4],
			[-35, 0, 4],
		];
		path(face, ink, 2, paper);
		if (scene !== undefined) {
			for (const s of sides) {
				const temple = [s * 33, -25, 0],
					cheek = [s * 25, 6, 16],
					bridge = [0, -14, 22],
					brow = [s * 18, -21, 18];
				// Broad warm and cool planes meet at the cheekbone. Their projected
				// area changes with yaw, rather than painting a flat shadow over the face.
				const shade = s === 1;
				const facet = (vs: number[][], color: string) => path(vs, color, 0.55, color);
				const ear = [s * 35, 0, 4],
					jaw = [s * 16, 42, 6],
					lip = [s * 10, 26, 21],
					corner = [s * 30, 25, 4];
				facet([bridge, brow, temple, cheek], shade ? "#dbb891" : "#fff0ce");
				facet([temple, ear, cheek], shade ? "#ac7960" : "#e0ad80");
				facet([cheek, ear, corner], shade ? "#855746" : "#ba8564");
				facet([cheek, corner, jaw], shade ? "#b27955" : "#e2af7c");
				facet([cheek, jaw, lip], shade ? "#dfae80" : "#f5d09c");
				facet([lip, jaw, [0, 35, 19]], shade ? "#c79368" : "#ffebc5");
				facet([jaw, [0, 35, 19], [0, 43, 17]], shade ? "#ae7457" : "#d69d72");
				facet([jaw, chin, [s * 17, 51, 2]], shade ? "#845a46" : "#d39869");
				facet([bridge, cheek, [0, 0, 24]], shade ? "#eec699" : "#ffe6b7");
				path([temple, brow, bridge, [0, -29, 12], brow], ink, 0.85, null, 0.38);

				path(
					[
						[s * 33, -7, 4],
						[s * 39, -9, 6],
						[s * 41, -5, 6],
						[s * 37, 0, 6],
					],
					ink,
					1.3,
					null,
					0.7,
				);
				path(
					[
						[s * 16, 42, 6],
						[0, 34, 15],
						[0, 43, 17],
					],
					ink,
					0.9,
					null,
					0.32,
				);
			}
		}
		for (const s of sides) {
			const cheek = [s * 25, 6, 16],
				jaw = [s * 16, 42, 6],
				lip = [s * 10, 26, 21];
			for (const v of [[s * 33, -26, 0], [s * 35, 0, 4], [s * 30, 25, 4], jaw, lip, [0, 0, 24]]) {
				path([v, cheek], ink, 0.95, null, 0.45);
			}
			path([lip, jaw, chin, lip], ink, 1, ink, 0.12);
			path([jaw, [s * 7, 46, 16], [0, 43, 17]], ink, 1.3);
			path(
				[
					[s * 27, -17, 13],
					[s * 18, -21, 18],
					[s * 9, -18, 20],
				],
				ink,
				3.4,
			);
		}
		// Sloping beret and its little stem.
		path(
			[
				[-20, -44, 0],
				[-24, -55, 0],
				[-18, -57, 0],
				[-14, -48, 0],
			],
			accent,
			2,
			accent,
		);
		mesh(
			[
				[-40, -24, 0],
				[-34, -38, 3],
				[-16, -50, 4],
				[10, -56, 3],
				[30, -53, 0],
				[39, -44, -1],
				[38, -35, 1],
				[32, -30, 6],
				[3, -29, 15],
				[-32, -20, 4],
			],
			[-5, -40, 24],
			accent,
			0.085,
		);
		path(
			[
				[-33, -21, 6],
				[3, -30, 16],
				[33, -31, 6],
				[33, -27, 6],
				[3, -26, 16],
				[-33, -17, 6],
			],
			accent,
			1,
			accent,
		);
		if (scene !== undefined) {
			// Brass enamel pin, two seams and a chased edge on the beret.
			path(
				[
					[-36, -31, 2],
					[-16, -47, 4],
					[9, -53, 4],
					[28, -50, 2],
				],
				paper,
				1,
				null,
				0.72,
			);
			path(
				[
					[-32, -24, 7],
					[-6, -35, 19],
					[15, -35, 13],
					[35, -37, 4],
				],
				accent,
				1.1,
			);
			mesh(
				[
					[-27, -36, 12],
					[-22, -42, 13],
					[-17, -36, 14],
					[-22, -30, 13],
				],
				[-22, -36, 19],
				amber,
				0.15,
			);
		}
		// Twelve-sided monocle with a small cut of reflected light.
		const lens = Array.from({ length: 12 }, (_, i) => [
			18 + 12 * cos((i * tau) / 12),
			-6 + 12 * sin((i * tau) / 12),
			22,
		]);
		path(lens, dressed ? "#efbb69" : accent, 2.7, dressed ? "#c6e7dc" : paper);
		path(lens, accent, 1, accent, 0.11);
		if (scene !== undefined) {
			path(
				lens.map(([x, y, z]) => [18 + (x - 18) * 1.23, -6 + (y + 6) * 1.23, z - 1]),
				amber,
				1,
				null,
				0.85,
			);
			path(
				[
					[29, -4, 23],
					[33, -4, 20],
					[34, 1, 18],
					[37, 9, 16],
					[36, 19, 15],
					[31, 27, 15],
					[24, 31, 16],
				],
				amber,
				1.35,
			);
			const glint = sin(t * 0.72) * 3;
			path(
				[
					[11 + glint, -9, 25],
					[16 + glint, -14, 25],
					[20 + glint, -14, 25],
				],
				accent,
				1.6,
				null,
				0.85,
			);
		}
		path(
			[
				[21, 2, 23],
				[26, -4, 23],
			],
			accent,
			1.5,
		);
		for (const s of sides) {
			// A tiny gaze shift and a brief blink, independent of packet timing.
			const x = s * 16 + 1.4 * sin(t * 0.86);
			const blink = Math.max(0, 1 - Math.abs((t % 4.7) - 2.8) * 11);
			ctx.save();
			const [, ey] = project([x, -6, 24]);
			ctx.translate(0, ey);
			ctx.scale(1, 1 - blink * 0.96);
			ctx.translate(0, -ey);
			path(
				[
					[x - 3, -8, 24],
					[x, -12, 24],
					[x + 3, -9, 24],
					[x + 3, -3, 24],
					[x, -1, 24],
					[x - 3, -4, 24],
				],
				ink,
				1,
				ink,
			);
			path(
				[
					[x - 1, -9, 25],
					[x, -8, 25],
				],
				paper,
				1.6,
			);
			ctx.restore();
			const curl = [
				[0, 12, 24],
				[9 * s, 6, 24],
				[23 * s, 14, 18],
				[30 * s, 12, 14],
				[31 * s, 7, 13],
				[27 * s, 5, 15],
				[26 * s, 9, 16],
				[24 * s, 6, 16],
				[27 * s, 2, 15],
				[33 * s, 4, 12],
				[35 * s, 12, 9],
				[30 * s, 20, 12],
				[20 * s, 23, 16],
				[10 * s, 21, 21],
				[0, 16, 24],
			];
			path(curl, ink, 1.2, ink);
			path(
				[
					[2 * s, 13, 25],
					[18 * s, 18, 21],
					[30 * s, 16, 15],
				],
				paper,
				1,
				null,
				0.65,
			);
		}
		path(
			[
				[-10, 23, 21],
				[0, 26, 22],
				[10, 23, 21],
				[5, 30, 20],
				[-4, 30, 20],
			],
			ink,
			1.8,
			paper,
		);
		mesh(
			[
				[-4, -9, 21],
				[4, -9, 21],
				[7, 6, 28],
				[0, 11, 30],
				[-7, 6, 28],
			],
			[0, 4, 37],
			amber,
			0.09,
		);
	}

	// Each half is drawn in its own pass: the opaque portrait masks the far arc.
	function orbits(front: boolean, t: number) {
		for (const [radius, tilt, phase, speed, color] of [
			[90, -0.35, 0.35, 0.47, working ? amber : accent],
			[80, 0.52, 3.45, -0.39, accent],
			[90, -0.35, 2.43, 0.47, accent],
		] as const) {
			ctx.save();
			ctx.rotate(tilt);
			const minor = radius * 0.39;
			if (phase !== 2.43) {
				ctx.beginPath();
				ctx.ellipse(0, 0, radius, minor, 0, front ? 0 : PI, front ? PI : tau);
				ctx.globalAlpha = front ? 0.29 : 0.18;
				ctx.strokeStyle = accent;
				ctx.lineWidth = 1.2;
				ctx.stroke();
			}
			const a = phase + t * speed,
				z = sin(a);
			if (z >= 0 === front) {
				ctx.globalAlpha = front ? 1 : 0.75;
				ctx.beginPath();
				ctx.arc(radius * cos(a), minor * z, 3.8 + z, 0, tau);
				ctx.fillStyle = color;
				ctx.fill();
				ctx.strokeStyle = paper;
				ctx.lineWidth = 1.5;
				ctx.stroke();
			}
			ctx.restore();
		}
		if (!front) return;
		ctx.lineWidth = 2.6;
		if (waiting) {
			ctx.strokeStyle = accent;
			ctx.beginPath();
			ctx.arc(-55, -52, 6, 0, tau);
			ctx.stroke();
		}
		if (blocked) {
			ctx.fillStyle = red;
			ctx.beginPath();
			ctx.moveTo(55, -61);
			ctx.lineTo(62, -52);
			ctx.lineTo(55, -43);
			ctx.lineTo(48, -52);
			ctx.fill();
		}
	}

	const scale = canvas.width / 210;
	ctx.setTransform(scale, 0, 0, scale, canvas.width / 2, canvas.height / 2);
	ctx.lineJoin = ctx.lineCap = "round";
	ctx.clearRect(-105, -105, 210, 210);
	// Undefined is the archived three-dot study only. Today always passes a scene or null.
	if (scene !== undefined) {
		// Reserve the outer annulus for task letters. The watch and sitter share a clip.
		const occupied = !!scene?.seats.length;
		const radius = occupied ? 64 : 88;
		ctx.save();
		ctx.translate(0, occupied ? 0 : 13);
		watch(ctx, radius, time, dark);
		ctx.beginPath();
		ctx.arc(0, 0, radius * 0.75, 0, tau);
		ctx.clip();
		ctx.scale(radius / 94, radius / 94);
		ctx.translate(0, -7);
		portrait(time);
		ctx.restore();
		if (!scene?.seats.length) return;
		ctx.strokeStyle = accent;
		ctx.globalAlpha = 0.26;
		ctx.lineWidth = 1.3;
		ctx.beginPath();
		ctx.arc(0, 0, 85, 0, tau);
		ctx.stroke();
		ctx.globalAlpha = 1;
		for (const star of scene.seats) {
			const a = ([0, 2, 1, 3][star.slot] * PI) / 2 - 0.54 + time * 0.135;
			const color = star.state === "blocked" ? red : star.state === "running" ? amber : accent;
			ctx.save();
			ctx.rotate(a);
			for (const f of scene.flights) {
				const u = (now - f.start) / 950;
				if (star.id !== f.id || u < 0 || u >= 1) continue;
				const outward = f.kind === "dispatch" || f.kind === "steer";
				ctx.save();
				// Only an observed event lights the spoke. Keep opposite directions on separate rails.
				const lane = outward ? -5 : f.kind === "report" ? 0 : 7;
				ctx.strokeStyle = outward ? amber : accent;
				ctx.lineWidth = 1.5;
				ctx.globalAlpha = 0.4 * sin(PI * u);
				ctx.beginPath();
				ctx.moveTo(38, lane);
				ctx.lineTo(72, lane);
				ctx.stroke();
				ctx.globalAlpha = 1;
				ctx.translate(38 + 32 * (outward ? u : 1 - u), lane);
				if (!outward) ctx.rotate(PI);
				ctx.fillStyle = outward ? amber : accent;
				for (let i = 1; i <= 3; i++) {
					ctx.globalAlpha = (1 - i * 0.23) * sin(PI * u);
					ctx.beginPath();
					ctx.arc(-7 - i * 3, 0, 2 - i * 0.4, 0, tau);
					ctx.fill();
				}
				ctx.globalAlpha = 1;
				ctx.strokeStyle = "#0c1920";
				ctx.lineWidth = 5;
				ctx.beginPath();
				ctx.moveTo(-7, 0);
				ctx.lineTo(5, 0);
				ctx.moveTo(0, -4);
				ctx.lineTo(5, 0);
				ctx.lineTo(0, 4);
				ctx.stroke();
				ctx.strokeStyle = outward ? "#ffd084" : "#71f4ec";
				ctx.lineWidth = 2.8;
				ctx.stroke();
				ctx.restore();
			}
			ctx.translate(85, 0);
			ctx.rotate(-a);
			// Each state cuts a different silhouette; the letter remains upright.
			const edges = { running: 6, waiting: 4, blocked: 8, unknown: 3, idle: 16, finished: 5 }[star.state];
			const spin = star.state === "running" ? time * 0.7 : star.state === "blocked" ? PI / 8 : 0;
			ctx.strokeStyle = color;
			ctx.fillStyle = paper;
			ctx.lineWidth = 1.6;
			if (star.state === "unknown") ctx.setLineDash([3, 3]);
			const vertices = Array.from({ length: edges }, (_, i) => spin - PI / 2 + (i * tau) / edges);
			const rim = (r: number) => {
				ctx.beginPath();
				for (const v of vertices) ctx.lineTo(r * cos(v), r * sin(v));
				ctx.closePath();
			};
			rim(18);
			ctx.fill();
			ctx.stroke();
			ctx.setLineDash([]);
			for (const [i, v] of vertices.entries()) {
				const mid = v + PI / edges;
				ctx.beginPath();
				ctx.moveTo(18 * cos(v), 18 * sin(v));
				ctx.lineTo(10 * cos(mid), 10 * sin(mid));
				ctx.lineTo(18 * cos(v + tau / edges), 18 * sin(v + tau / edges));
				ctx.closePath();
				ctx.globalAlpha = i % 2 ? 0.28 : 0.12;
				ctx.fillStyle = color;
				ctx.fill();
				ctx.stroke();
			}
			ctx.globalAlpha = 1;
			ctx.beginPath();
			ctx.arc(0, 0, 11, 0, tau);
			ctx.fillStyle = paper;
			ctx.fill();
			ctx.lineWidth = 1.2;
			ctx.stroke();
			ctx.font = "bold 16px system-ui";
			ctx.textAlign = "center";
			ctx.textBaseline = "middle";
			ctx.fillStyle = ink;
			ctx.fillText(letters[star.slot], 0, 1);
			if (star.state === "running") {
				ctx.beginPath();
				ctx.arc(0, 0, 19, time * 2, time * 2 + PI);
				ctx.stroke();
			}
			ctx.restore();
		}
		return;
	}
	orbits(false, time);
	portrait(time);
	orbits(true, time);
}
