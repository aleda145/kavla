import { atom, useValue, type Atom, type Editor, type TLShapeId } from "tldraw";
import type { FilterBounds, previewRule } from "./explain-selection";
import type { chartGeometry } from "./geometry";
import type { ChartSelection } from "./selection";

type Preview = {
  chartId: TLShapeId;
  bounds: FilterBounds | null;
  marks: Awaited<ReturnType<typeof previewRule>>;
  drawingAction: { drawingId: string; dialogId: string; takeDrawing: () => ChartSelection | null } | null;
};

// Both the chart toolbar and a linked query can preview on the same canvas.
const previews = new WeakMap<Editor, Atom<Preview | null>>();
export function selectionFilterPreview(editor: Editor) {
  let state = previews.get(editor);
  if (!state) {
    state = atom<Preview | null>("selection filter preview", null);
    previews.set(editor, state);
  }
  return state;
}

export function SelectionFilterPreview({
  editor,
  chartId,
  geometry,
}: {
  editor: Editor;
  chartId: TLShapeId;
  geometry: ReturnType<typeof chartGeometry>;
}) {
  const preview = useValue(
    "chart filter preview",
    () => {
      const current = selectionFilterPreview(editor).get();
      return current?.chartId === chartId ? current : null;
    },
    [editor, chartId]
  );
  if (!preview) return null;
  const { left, top, width, height } = geometry.plot;
  const paths = { match: "", extra: "", missed: "" };
  for (const { x0, x1, y0, y1, kind } of preview.marks) {
    const x = width * x0,
      y = height * (1 - y1);
    const w = width * (x1 - x0),
      h = height * (y1 - y0);
    if (kind === "extra" || kind === "missed") {
      const cx = x + w / 2,
        cy = y + h / 2;
      paths[kind] +=
        kind === "extra" ? `M${cx - 4} ${cy}h8M${cx} ${cy - 4}v8` : `M${cx - 4} ${cy}a4 4 0 1 0 8 0a4 4 0 1 0 -8 0`;
    }
    if (kind !== "missed" && !preview.bounds) {
      paths.match += `M${x - 2} ${y - 2}h${w + 4}v${h + 4}h-${w + 4}Z`;
    }
  }
  const b = preview.bounds;
  return (
    <svg className="kavla-chart__rule-preview" aria-label="Proposed filter coverage" role="img">
      <svg x={left} y={top} width={width} height={height} overflow="hidden">
        {b &&
          (b.left === b.right && b.top === b.bottom ? (
            <circle
              cx={b.left * width}
              cy={(1 - b.top) * height}
              r={4}
              fill="#ffdac1"
              stroke="#9a3412"
              strokeWidth={2}
            />
          ) : (
            <path
              d={`M${b.left * width} ${(1 - b.top) * height}H${b.right * width}V${(1 - b.bottom) * height}H${b.left * width}Z`}
              fill="#ffdac1"
              fillOpacity={0.28}
              stroke="#9a3412"
              strokeWidth={2.5}
              strokeDasharray="7 4"
            />
          ))}
        <path d={paths.match} fill="#ffdac1" fillOpacity={0.7} stroke="#9a3412" strokeWidth={1.5} />
        <path d={paths.missed} fill="none" stroke="#dc2626" strokeWidth={2} />
        <path d={paths.extra} fill="none" stroke="#0369a1" strokeWidth={2} />
      </svg>
    </svg>
  );
}
