import { computed, type Computed } from "@tldraw/state";
import type { Editor, TLShape } from "tldraw";

const pages = new WeakMap<Editor, Computed<TLShape[]>>();

// getCurrentPageShapes changes on every pen stroke. Share one filtered signal
// and preserve page order for name resolution and linked query lookup.
export function sqlPageShapes(editor: Editor) {
  let page = pages.get(editor);
  if (!page) {
    page = computed(
      "SQL inputs on current page",
      () =>
        editor
          .getCurrentPageShapes()
          .filter(
            ({ type }) =>
              type === "sql-text-area" ||
              type === "python-text-area" ||
              type === "data-source" ||
              type === "chart-shape" ||
              type === "knob"
          ),
      {
        isEqual: (a: TLShape[], b: TLShape[]) => a.length === b.length && a.every((shape, i) => shape === b[i]),
      }
    );
    pages.set(editor, page);
  }
  return page.get();
}
