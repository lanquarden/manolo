// A quiet engraving behind the sitter. No hands, progress or event semantics.
export function watch(ctx: CanvasRenderingContext2D, r: number, dark: boolean, opacity: number) {
	if (!opacity) return;
	ctx.save();
	ctx.scale(r / 100, r / 100);
	ctx.globalAlpha = opacity;
	ctx.strokeStyle = dark ? "#e7c491" : "#735328";
	ctx.lineWidth = 1.45;
	for (const [y, radius] of [
		[-114, 9],
		[0, 100],
		[0, 94],
	]) {
		ctx.beginPath();
		ctx.arc(0, y, radius, 0, 2 * Math.PI);
		ctx.stroke();
	}
	ctx.strokeRect(-7, -107, 14, 7);
	ctx.beginPath();
	for (let i = 0; i < 60; i++) {
		if (i % 5 && ctx.canvas.clientWidth < 210) continue;
		const a = (i * Math.PI) / 30,
			length = i % 5 ? 2 : 6;
		ctx.moveTo(90 * Math.cos(a), 90 * Math.sin(a));
		ctx.lineTo((90 - length) * Math.cos(a), (90 - length) * Math.sin(a));
	}
	ctx.stroke();
	ctx.restore();
}
