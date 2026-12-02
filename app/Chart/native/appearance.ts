import { interpolateRgb, interpolateRgbBasis, scaleSequentialLog } from "d3";
import type { ChartShape } from "../chart-shape-types";
import type { ColorGroup } from "./chart-data";

export const defaultChartColor = "#8b5cf6";
const selectionColor = "#fde047";

// The legend and both renderers share the same count-to-color mapping.
export const densityColors = ["#ddd6fe", defaultChartColor, "#6d28d9", "#4c1d95"];
export function densityScale(maximum: number, selected = false) {
  return scaleSequentialLog(interpolateRgbBasis(selected ? ["#fef08a", "#eab308", "#854d0e"] : densityColors))
    .domain([1, Math.max(2, maximum)])
    .clamp(true);
}

export function pointStyle(count: number) {
  return count <= 200
    ? { radius: 5, stroke: 2 }
    : count <= 2000
      ? { radius: 3.5, stroke: 1.25 }
      : { radius: 2, stroke: 0.75 };
}

export const chartPalette = [
  defaultChartColor,
  "#ea580c",
  "#166534",
  "#3b82f6",
  "#eab308",
  "#b91c1c",
  "#00a99a",
  "#ec4899",
];
export type GroupColors = ReadonlyMap<ColorGroup, string>;

// Both null and undefined ("Other") are valid legend entries.
export type LegendHighlight = { group: ColorGroup };

export function groupOpacity(group: ColorGroup, highlight?: LegendHighlight) {
  return highlight && highlight.group !== group ? 0.15 : 1;
}

// Blend once per group so overlapping marks and translucent density bins keep their original opacity.
export function selectionTint(colors?: GroupColors) {
  const tints = new Map<string, string>();
  if (colors?.size) {
    for (const color of [defaultChartColor, ...colors.values()]) {
      tints.set(color, interpolateRgb(color, selectionColor)(0.4));
    }
  }
  return (color: string) => tints.get(color) ?? selectionColor;
}

export function groupLabel(group: ColorGroup) {
  if (group === undefined) return "Other";
  if (group === "Other") return '"Other"';
  return group ?? "(null)";
}

export function groupColorKey(column: string, group: ColorGroup) {
  return JSON.stringify([column, JSON.stringify(group) ?? "other"]);
}

export function readGroupColorOverrides(value: ChartShape["meta"][string]): ChartShape["meta"] {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function createGroupColors(
  groups: ColorGroup[],
  column: string | null,
  savedColors: ChartShape["meta"][string]
): GroupColors {
  const overrides = readGroupColorOverrides(savedColors);
  const colors = new Map<ColorGroup, string>();
  let index = 0;
  for (const group of groups) {
    const defaultColor = group === undefined ? "#64748b" : chartPalette[index++ % chartPalette.length];
    const override = column === null ? undefined : overrides[groupColorKey(column, group)];
    colors.set(group, typeof override === "string" && /^#[0-9a-f]{6}$/i.test(override) ? override : defaultColor);
  }
  return colors;
}

export function groupColor(group: ColorGroup, colors?: GroupColors) {
  return colors?.get(group) ?? defaultChartColor;
}

export function densityOpacity(count: number, maximum: number) {
  return 0.25 + 0.75 * (maximum > 1 ? Math.log(Math.max(1, count)) / Math.log(maximum) : 0);
}

export const hexColors = ["#2a9d8f", "#84bd78", "#f0d261", "#f69b45", "#df543b", "#9d2844"];
export function hexColor(count: number, maximum: number) {
  const t = maximum <= 1 ? 0 : Math.log(count) / Math.log(maximum);
  return hexColors[Math.min(hexColors.length - 1, Math.floor(t * hexColors.length))];
}
