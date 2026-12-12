export function canvasRatio(pixelRatio: number) {
  const deviceRatio = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
  return Math.min(4, deviceRatio * Math.max(1, pixelRatio));
}

export function drawCanvas(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  ratio: number,
  draw: (ctx: CanvasRenderingContext2D) => void
) {
  const w = Math.ceil(width * ratio);
  const h = Math.ceil(height * ratio);
  // Assigning even the same dimensions clears the canvas and resets its context.
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D is unavailable.");
  ctx.clearRect(0, 0, w, h);
  ctx.save();
  try {
    ctx.scale(ratio, ratio);
    draw(ctx);
  } finally {
    ctx.restore();
  }
}
