import type { Editor } from "tldraw";
import type { KnobShape } from "./knob-types";
import { mapKnobParameters } from "./knobSQL";
import { formatKnobTime } from "./knobTime";

export function getKnobReferences(sql: string): { name: string; from: number; to: number }[] {
  const references: { name: string; from: number; to: number }[] = [];
  mapKnobParameters(
    sql,
    (name, from, modifier) => {
      references.push({ name, from, to: from + name.length + 2 + (modifier ? modifier.length + 1 : 0) });
      return `{${name}}`;
    },
    true
  );
  return references;
}

export function isKnobCodePosition(sql: string, pos: number): boolean {
  let found = false;
  const marker = "{__kavla_cursor__}";
  mapKnobParameters(sql.slice(0, pos) + marker + sql.slice(pos), (_, offset) => {
    if (offset === pos) found = true;
    return marker;
  });
  return found;
}

export function findKnob(editor: Editor, name: string): KnobShape | undefined {
  return editor
    .getCurrentPageShapes()
    .find(
      (shape): shape is KnobShape =>
        shape.type === "knob" && (shape as KnobShape).props.name.toUpperCase() === name.toUpperCase()
    );
}

export function navigateToKnob(editor: Editor, name: string): void {
  const knob = findKnob(editor, name);
  if (!knob) return;
  const bounds = editor.getShapePageBounds(knob.id);
  if (!bounds) return;
  editor.select(knob.id);
  editor.zoomToBounds(bounds, { targetZoom: editor.getZoomLevel(), animation: { duration: 200 } });
}

export function describeKnob(knob: KnobShape): string {
  if (knob.props.kind === "category" && knob.props.categoryType !== "boolean" && knob.props.categoryAll) return "All";
  if (knob.props.kind === "text") return knob.props.categoryValue || "(empty)";
  if (knob.props.kind === "timestamp") {
    const type = knob.props.temporalType ?? "timestamp";
    return formatKnobTime(knob.props.value, type) + (type === "timestamptz" ? " UTC" : "");
  }
  return knob.props.kind === "category" || knob.props.kind === "boolean"
    ? knob.props.categoryValue === ""
      ? "(empty)"
      : (knob.props.categoryValue ?? "Choose a value")
    : String(knob.props.value);
}
