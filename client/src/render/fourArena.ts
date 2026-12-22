// The same 40-cell layout drives the floor and the minimap. Solid walls and
// base geometry always come from the server, like the built-in Maze mode.
export function drawPracticeFloor(ctx: CanvasRenderingContext2D, cx: number, cy: number, unit: number) {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(unit, unit);
    ctx.beginPath();
    ctx.rect(-20, -20, 40, 40);
    ctx.clip();
    ctx.fillStyle = "rgba(88, 160, 100, .24)";
    ctx.fillRect(-20, -20, 40, 40);
    ctx.lineCap = ctx.lineJoin = "round";
    function stroke(width: number, color: string) {
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.stroke();
    }
    // Shallow river through the three engagement points.
    ctx.beginPath();
    ctx.moveTo(-20, -20);
    ctx.lineTo(20, 20);
    stroke(3.65, "rgba(58, 127, 127, .22)");
    stroke(3.3, "rgba(80, 183, 219, .50)");
    // Two perimeter lanes and the central crossing between bases.
    ctx.beginPath();
    ctx.roundRect(-17, -17, 34, 34, 1.1);
    ctx.moveTo(-17, 17);
    ctx.lineTo(17, -17);
    stroke(3.45, "rgba(114, 126, 97, .22)");
    stroke(3.24, "rgba(246, 233, 196, .62)");
    for (const p of [-17, 0, 17]) {
        ctx.beginPath();
        ctx.arc(p, p, 1.72, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(235, 225, 195, .72)";
        ctx.fill();
        stroke(.09, "rgba(151, 139, 99, .36)");
        stroke(.035, "rgba(255, 255, 245, .78)");
    }
    ctx.restore();
}
