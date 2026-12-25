// A pocket-watch case around the portrait. Coordinates are fractions of the case radius.
// This is an ornamental movement, not a time or task progress indicator.
export function watch(ctx: CanvasRenderingContext2D, r: number, time: number, dark: boolean) {
	const tau = Math.PI * 2;
	ctx.save();
	ctx.scale(r / 100, r / 100);
	const fine = ctx.canvas.clientWidth > 210;
	const gold = ctx.createLinearGradient(-84, -70, 77, 82);
	["#845028", "#ffdf94", "#a46839", "#f8d993", "#955227", "#ffe5ac", "#875129"].forEach((c, i) =>
		gold.addColorStop(i / 6, c),
	);
	const shade = "#51321e",
		rim = "#dbad68",
		night = "#0c1920";
	function circle(
		x: number,
		y: number,
		radius: number,
		fill: string | CanvasGradient | null,
		stroke: string | CanvasGradient,
		width: number,
	) {
		ctx.beginPath();
		ctx.arc(x, y, radius, 0, tau);
		if (fill) {
			ctx.fillStyle = fill;
			ctx.fill();
		}
		ctx.strokeStyle = stroke;
		ctx.lineWidth = width;
		ctx.stroke();
	}
	// Suspension bow, short curb chain and knurled winding crown.
	circle(0, -119, 11, null, shade, 5);
	circle(0, -119, 11, null, gold, 3.4);
	for (let i = 0; i < 8; i++) {
		ctx.save();
		ctx.translate(9 + i * 5.7, -124 + Math.sin(i * 0.48) * 7);
		ctx.rotate(0.55 * Math.cos(i * 0.48));
		ctx.beginPath();
		ctx.ellipse(0, 0, 4.7, i % 2 ? 1.4 : 2.6, 0, 0, tau);
		ctx.strokeStyle = dark ? "#edc586" : shade;
		ctx.lineWidth = 1.6;
		ctx.stroke();
		ctx.restore();
	}
	// End the chain in a small set cabochon rather than a loose link.
	circle(53, -126, 4.7, "#124644", gold, 1.8);
	circle(52, -127, 1.4, "#a9ede2", night, 0.3);
	const crown = ctx.createLinearGradient(-11, 0, 11, 0);
	crown.addColorStop(0, shade);
	crown.addColorStop(0.33, "#ffe7b0");
	crown.addColorStop(0.7, "#c38b47");
	crown.addColorStop(1, shade);
	ctx.fillStyle = crown;
	ctx.fillRect(-6, -110, 12, 14);
	ctx.beginPath();
	ctx.roundRect(-11, -115, 22, 12, 4);
	ctx.fill();
	ctx.strokeStyle = shade;
	ctx.lineWidth = 1.2;
	ctx.stroke();
	ctx.fillStyle = shade;
	for (let x = -8; x <= 8; x += 4) ctx.fillRect(x, -113, 1, 8);
	circle(0, 1, 99, gold, shade, 2);
	circle(0, 0, 97, null, "#ffe7b5", 0.9);
	circle(0, 0, 93, night, shade, 2);
	circle(0, 0, 92, null, gold, 1.4);
	const dial = ctx.createRadialGradient(-20, -20, 5, 0, 0, 80);
	dial.addColorStop(0, "#2d565a");
	dial.addColorStop(1, "#0e242c");
	circle(0, 0, 78, dial, gold, 1.3);
	for (let i = 0; i < 60; i++) {
		ctx.save();
		ctx.rotate((i * tau) / 60);
		if (i % 5 === 0) {
			ctx.fillStyle = "#ffe2a5";
			ctx.textAlign = "center";
			ctx.textBaseline = "middle";
			if (fine) {
				ctx.font = "bold 10px Georgia,serif";
				ctx.fillText(["XII", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI"][i / 5], 0, -85);
			} else ctx.fillRect(-1.6, -89, 3.2, 8);
		} else if (fine) {
			ctx.fillStyle = rim;
			ctx.fillRect(-0.6, -90, 1.2, 3);
		}
		ctx.restore();
	}
	ctx.save();
	ctx.beginPath();
	ctx.arc(0, 0, 76, 0, tau);
	ctx.clip();
	// Paired cut-out wheels share a pitch at the point of contact.
	function wheel(x: number, y: number, n: number, angle: number) {
		ctx.save();
		ctx.translate(x, y);
		ctx.rotate(angle);
		ctx.globalAlpha = fine ? 0.52 : 0.32;
		const radius = n * 1.52;
		for (let i = 0; i < n; i++) {
			ctx.rotate(tau / n);
			ctx.fillStyle = rim;
			ctx.fillRect(-2, radius - 2, 4, 4);
		}
		circle(0, 0, radius - 3, null, gold, 3.6);
		for (let i = 0; i < 6; i++) {
			ctx.rotate(tau / 6);
			ctx.fillStyle = gold;
			ctx.fillRect(-1.2, 0, 2.4, radius - 4);
		}
		circle(0, 0, 5, night, gold, 2);
		circle(0, 0, 1.7, rim, shade, 0.7);
		ctx.restore();
	}
	wheel(-60, 19, 14, time * 0.13);
	wheel(-59, -16, 9, Math.PI / 9 - (time * 0.13 * 14) / 9);
	wheel(61, -22, 13, -time * 0.1);
	wheel(61, 13, 10, Math.PI / 10 + time * 0.13);
	ctx.restore();
	circle(0, 0, 75.8, null, "#b8955c", 0.75);
	ctx.restore();
}
