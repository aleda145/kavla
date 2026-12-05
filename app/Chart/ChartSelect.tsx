import { Check, ChevronDown } from "lucide-react";
import { useId } from "react";
import {
  TldrawUiDropdownMenuContent,
  TldrawUiDropdownMenuItem,
  TldrawUiDropdownMenuRoot,
  TldrawUiDropdownMenuTrigger,
} from "tldraw";
import { getColumnTypeColor } from "../util/column-colors";

type ChartOption<T> = { value: T; label: string; type?: string; menuLabel?: string };
const typeColor = (type?: string) => (type && getColumnTypeColor(type)) || "bg-white";

export function ChartSelect<T extends string | null>({
  title,
  value,
  options,
  onSelect,
  onActivate,
  placeholder = "Select...",
  disabled = false,
}: {
  title: string;
  value: T;
  options: ChartOption<T>[];
  onSelect: (value: T) => void;
  onActivate?: () => void;
  placeholder?: string;
  disabled?: boolean;
}) {
  const id = useId();
  const selected = options.find((option) => option.value === value);
  const label = selected?.label ?? (value === null ? placeholder : disabled ? value : `${value} (unavailable)`);
  const unavailable = disabled || !options.length;
  const trigger = (
    <button
      type="button"
      className={`kavla-chart__select-trigger ${typeColor(selected?.type)}`}
      aria-labelledby={`${id} ${id}-value`}
      title={selected?.type ? `${label} (${selected.type})` : label}
      onPointerDown={onActivate}
      onFocus={onActivate}
      disabled={unavailable}
    >
      <span id={`${id}-value`}>{label}</span>
      <ChevronDown size={14} aria-hidden="true" />
    </button>
  );
  return (
    <div className="kavla-chart__field">
      <span id={id}>{title}</span>
      {unavailable ? (
        trigger
      ) : (
        <TldrawUiDropdownMenuRoot id={id}>
          <TldrawUiDropdownMenuTrigger>{trigger}</TldrawUiDropdownMenuTrigger>
          <TldrawUiDropdownMenuContent className="kavla-chart__select-menu" alignOffset={0} sideOffset={4}>
            {options.map((option) => (
              <TldrawUiDropdownMenuItem key={JSON.stringify(option.value)}>
                <button
                  type="button"
                  className={`kavla-chart__select-option ${typeColor(option.type)}`}
                  title={option.type ? `${option.menuLabel ?? option.label} (${option.type})` : option.label}
                  onClick={() => onSelect(option.value)}
                >
                  <span>{option.menuLabel ?? option.label}</span>
                  {option.value === value && <Check size={14} aria-label="Selected" />}
                </button>
              </TldrawUiDropdownMenuItem>
            ))}
          </TldrawUiDropdownMenuContent>
        </TldrawUiDropdownMenuRoot>
      )}
    </div>
  );
}
