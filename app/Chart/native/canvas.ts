export function canvasRatio(pixelRatio: number) {
  const deviceRatio = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
  return Math.min(4, deviceRatio * Math.max(1, pixelRatio));
}

export function drawCanvas(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  ratio: number,
  draw: (ctx: CanvasRenderingContext2D, retained: boolean) => void,
  retain = false
) {
  const w = Math.ceil(width * ratio);
  const h = Math.ceil(height * ratio);
  // Assigning even the same dimensions clears the canvas and resets its context.
  const retained = retain && canvas.width === w && canvas.height === h;
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D is unavailable.");
  if (!retained) ctx.clearRect(0, 0, w, h);
  ctx.save();
  try {
    ctx.scale(ratio, ratio);
    draw(ctx, retained);
  } finally {
    ctx.restore();
  }
}

type ClipContext = Pick<CanvasRenderingContext2D, "beginPath" | "rect" | "clip">;

export function clipCanvas(ctx: ClipContext, x: number, y: number, width: number, height: number) {
  ctx.beginPath();
  ctx.rect(x, y, width, height);
  ctx.clip();
}
