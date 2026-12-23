import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { Editor, TLShapeId } from "tldraw";
import { getSelectedAreaReferences } from "./selected-area";
import { navigateToSelectedArea, showChartReference } from "./selected-area-navigation";
import { INTERACTIVE_HOVER_TOOLTIP_CLASS, type HoverSource } from "./grace-period-hover";

export function getSelectedAreaHoverSource(
  editor: Editor,
  shapeId: TLShapeId,
  areaNames: string[],
  onTooltipActive?: (active: boolean) => void
): HoverSource {
  return (view, pos, side, dismiss) => {
    if (!areaNames.length) return null;
    const reference = getSelectedAreaReferences(view.state.doc.toString(), areaNames).find(
      ({ from, to }) => (pos > from || (pos === from && side > 0)) && (pos < to || (pos === to && side < 0))
    );
    if (!reference) return null;
    return {
      pos: reference.from,
      end: reference.to,
      above: true,
      // Check the rendered token before a delayed close, even at canvas zoom
      // levels where the pointer maps to a neighboring character.
      isHovered: () => !!view.contentDOM.querySelector(`[data-chart-reference="${reference.from}"]:hover`),
      create() {
        const dom = document.createElement("div");
        dom.className = INTERACTIVE_HOVER_TOOLTIP_CLASS;
        dom.setAttribute("role", "dialog");
        dom.setAttribute("aria-label", `${reference.name} chart preview`);
        dom.style.zIndex = "1000000";
        dom.style.border = "none";
        onTooltipActive?.(true);
        const hide = showChartReference(editor, shapeId, reference.name, dom, dismiss);
        return {
          dom,
          offset: { x: 0, y: 8 },
          destroy() {
            hide?.();
            onTooltipActive?.(false);
          },
        };
      },
    };
  };
}

export function createSelectedAreaEditorExtensions(editor: Editor, shapeId: TLShapeId, areaNames: string[]) {
  return [
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;
        constructor(view: EditorView) {
          this.decorations = this.build(view);
        }
        update(update: ViewUpdate) {
          if (update.docChanged || update.viewportChanged) this.decorations = this.build(update.view);
        }
        build(view: EditorView) {
          return Decoration.set(
            getSelectedAreaReferences(view.state.doc.toString(), areaNames).map(({ from, to }) =>
              Decoration.mark({
                class: "cm-selected-area",
                attributes: { "data-chart-reference": String(from) },
              }).range(from, to)
            )
          );
        }
      },
      {
        decorations: (plugin) => plugin.decorations,
        eventHandlers: {
          mousedown(event) {
            if ((!event.ctrlKey && !event.metaKey) || !(event.target as HTMLElement).closest(".cm-selected-area"))
              return false;
            event.preventDefault();
            event.stopPropagation();
            navigateToSelectedArea(editor, shapeId);
            return true;
          },
        },
      }
    ),
    EditorView.baseTheme({
      ".cm-selected-area": {
        backgroundColor: "#fce7f3",
        color: "#831843 !important",
        borderBottom: "2px solid #db2777",
        borderRadius: "3px",
      },
      ".cm-selected-area *": { color: "inherit !important", backgroundColor: "transparent", borderBottom: "none" },
      ".cm-selected-area:hover": { cursor: "pointer" },
    }),
  ];
}
