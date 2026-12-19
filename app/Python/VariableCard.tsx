import { useEffect, useRef, useState } from "react";
import type { TLShapeId } from "tldraw";
import { usePopupPlacement } from "../SQLTextArea/usePopupPlacement";
import { pythonTypeColor, pythonTypeLabel } from "./typeLabels";
import type { Distribution, PreviewDetails } from "./previews";

const count = new Intl.NumberFormat();

function TypeLabel({ type, dtype, size }: { type: string; dtype?: string; size?: number | string }) {
  const container = pythonTypeLabel(type);
  const element = dtype && pythonTypeLabel(dtype);
  const label = element && element !== container ? `${container}[${element}]` : container;
  const color = pythonTypeColor(element || container);
  const text = size === undefined ? label : `${label} · ${size}`;
  return (
    <span title={text} className={`max-w-[52%] truncate px-1 text-[11px] ${color || "text-gray-500"}`}>
      {text}
    </span>
  );
}

function Histogram({ bins, edges }: { bins: number[]; edges: string[] }) {
  const [active, setActive] = useState<number | null>(null);
  const max = Math.max(...bins, 1);
  const range = (i: number) => edges[i] + (i === bins.length - 1 ? " ≤ x ≤ " : " ≤ x < ") + edges[i + 1];

  return (
    <>
      <div className="flex h-14 gap-px border-b border-gray-300" onPointerLeave={() => setActive(null)}>
        {bins.map((n, i) => (
          <button
            key={i}
            type="button"
            aria-label={range(i) + ", " + count.format(n) + " values"}
            className="flex min-w-0 flex-1 cursor-crosshair items-end"
            onPointerEnter={() => setActive(i)}
            onFocus={() => setActive(i)}
            onBlur={() => setActive(null)}
          >
            {n > 0 && (
              <span
                className={`w-full border border-b-0 border-black ${i === active ? "bg-yellow-400" : "bg-yellow-300"}`}
                style={{ height: (n / max) * 100 + "%", minHeight: 2 }}
              />
            )}
          </button>
        ))}
      </div>
      <div className="mt-1 flex justify-between gap-2 text-[10px] text-gray-600">
        {active === null ? (
          <>
            <span className="truncate" title={edges[0]}>
              {edges[0]}
            </span>
            <span className="truncate" title={edges.at(-1)}>
              {edges.at(-1)}
            </span>
          </>
        ) : (
          <>
            <span className="min-w-0 break-all">{range(active)}</span>
            <b className="text-black">{count.format(bins[active])}</b>
          </>
        )}
      </div>
    </>
  );
}

function DistributionView({ stats, shape }: { stats: Distribution; shape?: string }) {
  const { size, sample, missing, infinite, distinct, counts, edges, top = [] } = stats;
  const total = (sample ?? 0) - (missing ?? 0) - (infinite ?? 0);
  const other = total - top.reduce((sum, row) => sum + row.count, 0);
  const rows = other > 0 ? [...top, { value: "Other", count: other }] : top;
  const max = Math.max(1, ...rows.map((row) => row.count));
  const summary = [
    shape,
    sample !== undefined && sample < size
      ? `Sample of ${count.format(sample)} / ${count.format(size)}`
      : !shape && count.format(size) + " values",
    distinct !== undefined && count.format(distinct) + " distinct",
    missing && count.format(missing) + " missing",
    infinite && count.format(infinite) + " infinite",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="border-t border-gray-200 p-2 text-[11px]">
      <div
        className="mb-1.5 font-sans text-gray-600 tabular-nums"
        title={stats.mean !== undefined ? `Mean ${stats.mean} · Median ${stats.median}` : undefined}
      >
        {summary}
      </div>
      {counts && edges ? (
        <Histogram bins={counts} edges={edges} />
      ) : top.length ? (
        <div className="space-y-1">
          {rows.map((row, i) => (
            <div key={i} className="grid grid-cols-[36%_1fr_3em] items-center gap-2">
              <span className="truncate" title={row.value}>
                {row.value}
              </span>
              <div className="h-2.5 bg-gray-100" title={((row.count / total) * 100).toFixed(1) + "%"}>
                <div
                  className="h-full min-w-px border border-black bg-yellow-300"
                  style={{ width: (100 * row.count) / max + "%" }}
                />
              </div>
              <span className="text-right">{count.format(row.count)}</span>
            </div>
          ))}
        </div>
      ) : (
        <span className="text-gray-500">{size ? "No distribution available" : "Empty collection"}</span>
      )}
    </div>
  );
}

interface PreviewRow {
  name: string;
  type: string;
  preview: PreviewDetails;
  summary?: string;
}

function ChildPreview({
  shapeId,
  anchor,
  row,
  cancel,
  closeSoon,
}: {
  shapeId: TLShapeId;
  anchor: HTMLElement;
  row: PreviewRow;
  cancel: () => void;
  closeSoon: () => void;
}) {
  const popup = useRef<HTMLDivElement>(null);
  const position = usePopupPlacement(anchor, popup, shapeId, true);

  // Keep the entire chain inside the original popup for dismissal and focus.
  return (
    <div
      ref={popup}
      role="dialog"
      aria-label={row.name + " preview"}
      data-sql-popup
      className="fixed z-10 w-max max-h-[calc(100vh-16px)] max-w-[min(300px,calc(100vw-16px))] overflow-auto"
      style={position}
      onPointerEnter={cancel}
      onPointerLeave={closeSoon}
      onFocus={cancel}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) closeSoon();
      }}
    >
      <VariableCard shapeId={shapeId} name={row.name} type={row.type} preview={row.preview} />
    </div>
  );
}

function PreviewRows({ shapeId, rows, total }: { shapeId: TLShapeId; rows: PreviewRow[]; total?: number }) {
  const [active, setActive] = useState<{ index: number; anchor: HTMLElement } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancel = () => clearTimeout(timer.current);
  useEffect(() => cancel, []);

  function open(index: number, anchor: HTMLElement) {
    cancel();
    if (active?.index === index) return;
    // Allow crossing adjacent rows on the way into an already open preview.
    timer.current = setTimeout(() => setActive({ index, anchor }), active ? 180 : 120);
  }

  function closeSoon() {
    cancel();
    if (active) timer.current = setTimeout(() => setActive(null), 320);
  }

  return (
    <>
      <div
        className="max-h-48 overflow-y-auto"
        onScroll={() => {
          cancel();
          setActive(null);
        }}
      >
        {rows.map((row, index) => (
          <button
            key={index}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={active?.index === index}
            className={`flex w-full cursor-help items-center justify-between gap-2 px-2 py-1 text-left hover:bg-slate-200 focus:bg-slate-200 ${active?.index === index ? "bg-slate-200" : ""}`}
            onPointerEnter={(event) => open(index, event.currentTarget)}
            onPointerLeave={closeSoon}
            onFocus={(event) => open(index, event.currentTarget)}
            onBlur={closeSoon}
          >
            <span className="truncate">{row.name}</span>
            {row.summary !== undefined ? (
              <span className="max-w-[52%] truncate text-gray-600">{row.summary}</span>
            ) : (
              <TypeLabel type={row.type} />
            )}
          </button>
        ))}
        {total !== undefined && total > rows.length && (
          <div className="px-2 py-1 text-gray-500">{total - rows.length} more</div>
        )}
      </div>
      {active && rows[active.index] && (
        <ChildPreview
          key={active.index}
          shapeId={shapeId}
          anchor={active.anchor}
          row={rows[active.index]}
          cancel={cancel}
          closeSoon={closeSoon}
        />
      )}
    </>
  );
}

interface VariableCardProps {
  shapeId: TLShapeId;
  name: string;
  type: string;
  owner?: string;
  preview?: PreviewDetails;
  column?: string;
  navigate?: () => void;
}

export function VariableCard({ shapeId, name, type, owner, preview, column, navigate }: VariableCardProps) {
  const columns = preview?.columns;
  const field = column !== undefined ? columns?.find((item) => item.name === column) : undefined;
  const stats = field ?? preview?.stats;
  const label = field?.name ?? column ?? name;
  const signature = type === "function" && preview?.value;
  const value = signature ? undefined : preview?.value;
  const dimensions = preview?.shape?.map((n) => count.format(n)).join(" × ");
  const size = columns ? dimensions : preview?.entries ? preview.size : undefined;

  return (
    <div
      className={`max-w-full rounded border-2 border-black bg-white font-mono text-xs text-black ${stats || columns || preview?.entries ? "w-[272px]" : "w-fit"}`}
    >
      <div className="flex items-center justify-between gap-3 px-2 py-1.5">
        <div className="min-w-0 break-words">
          {navigate ? (
            <button
              type="button"
              className="cursor-pointer text-left font-bold hover:underline"
              onClick={navigate}
              title={"Go to " + owner}
            >
              {signature || label}
            </button>
          ) : (
            <b>{signature || label}</b>
          )}
          {value != null && <span className="whitespace-pre-wrap"> = {value}</span>}
        </div>
        <TypeLabel type={field?.dtype ?? type} dtype={preview?.stats?.dtype} size={field ? undefined : size} />
      </div>
      {!preview ? (
        <div className="px-2 pb-1.5 font-sans text-gray-500">Run {owner} to preview</div>
      ) : stats ? (
        <DistributionView
          stats={stats}
          shape={!field && preview.shape && preview.shape.length > 1 ? dimensions : undefined}
        />
      ) : column !== undefined ? (
        <div className="px-2 pb-1.5 text-gray-500">Column not sampled</div>
      ) : columns ? (
        <>
          <div className="flex justify-between border-y border-gray-200 bg-gray-100 px-2 py-1 font-sans text-[10px] font-bold uppercase tracking-wide">
            <span>Column</span>
            <span>Type</span>
          </div>
          <PreviewRows
            shapeId={shapeId}
            total={preview.shape?.[1]}
            rows={columns.map((item) => ({
              name: item.name,
              type: item.dtype ?? "object",
              preview: { stats: item },
            }))}
          />
        </>
      ) : preview.entries ? (
        <div className="border-t border-gray-200">
          <PreviewRows
            shapeId={shapeId}
            total={preview.size}
            rows={preview.entries.map(({ key, value, type, detail }) => ({
              name: key,
              type: type ?? "object",
              summary: value === type ? pythonTypeLabel(type) : value,
              preview: detail ?? (type === value ? {} : { value }),
            }))}
          />
        </div>
      ) : null}
    </div>
  );
}
