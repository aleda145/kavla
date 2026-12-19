import type { KnobShape } from "../Knob/knob-types";
import { formatKnobTime } from "../Knob/knobTime";

export function pythonKnob({ props }: KnobShape) {
  const { kind, categoryValue, value } = props;
  if (kind === "timestamp") {
    const time = formatKnobTime(value, props.temporalType);
    return {
      type: props.temporalType === "date" ? "date" : "datetime",
      value: props.temporalType === "timestamptz" ? time + "+00:00" : time,
    };
  }
  if (kind === "boolean" || (kind === "category" && props.categoryType === "boolean")) {
    return { type: "bool", value: categoryValue === "true" ? true : categoryValue === "false" ? false : undefined };
  }
  if (kind === "category" && props.categoryAll) return { type: "NoneType", value: null };
  if (kind === "category" || kind === "text") {
    return { type: "str", value: kind === "text" ? (categoryValue ?? "") : categoryValue };
  }
  return { type: Number.isInteger(value) ? "int" : "float", value: Number.isFinite(value) ? value : undefined };
}
