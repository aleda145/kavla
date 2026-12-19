import type { DragEvent } from "react";

export const tableDragType = "application/x-kavla-table-id";

export function tableDragProps(id: string) {
  return {
    draggable: true,
    onDragStart(event: DragEvent) {
      event.stopPropagation();
      event.dataTransfer.effectAllowed = "copy";
      event.dataTransfer.setData(tableDragType, id);
    },
  };
}
