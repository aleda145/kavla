import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useEditor, type TLShapeId } from "tldraw";
import { useSchemaRegistry } from "../hooks/useSchemaRegistry";
import { useExclusivePopup } from "../SQLTextArea/useExclusivePopup";
import { usePopupPlacement } from "../SQLTextArea/usePopupPlacement";
import { variableFocus } from "./previews";
import { VariableCard } from "./VariableCard";

// Delegate to the token marks so static code and CodeMirror share one popup.
// Leave a short grace period for crossing the gap between the word and card.
export function VariableHover({ id, children }: { id: TLShapeId; children: ReactNode }) {
  const editor = useEditor();
  const registry = useSchemaRegistry(true);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const popup = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
  };
  const dismiss = () => {
    cancel();
    setAnchor(null);
  };
  const claim = useExclusivePopup(Boolean(anchor), dismiss, "identifier");
  const position = usePopupPlacement(anchor, popup, id);

  function open(el: HTMLElement) {
    cancel();
    if (el === anchor) return;
    timer.current = setTimeout(
      () => {
        if (el.isConnected && claim(el)) setAnchor(el);
      },
      anchor ? 100 : 280
    );
  }

  function closeSoon() {
    cancel();
    if (anchor) timer.current = setTimeout(dismiss, 320);
  }

  useEffect(() => cancel, []);
  useLayoutEffect(() => {
    if (!anchor) return;
    const owner = anchor.dataset.pyOwner as TLShapeId;
    const nodes = new Set([owner, id]);
    const marks: HTMLElement[] = [];
    for (const token of editor.getContainer().querySelectorAll<HTMLElement>("[data-py-key]")) {
      if (token.dataset.pyKey !== anchor.dataset.pyKey) continue;
      nodes.add(token.dataset.pyNode as TLShapeId);
      if (token.dataset.pyColumn !== anchor.dataset.pyColumn) continue;
      marks.push(token);
      token.classList.add("kavla-variable-match");
    }
    const focus = { owner, nodes, table: anchor.dataset.pyTable === "true" };
    const state = variableFocus(editor);
    if (nodes.size > 1 || focus.table) state.set(focus);
    return () => {
      if (state.get() === focus) state.set(null);
      marks.forEach((token) => token.classList.remove("kavla-variable-match"));
    };
  }, [editor, id, anchor]);

  useEffect(() => {
    if (!anchor) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && popup.current?.contains(event.target)) return;
      dismiss();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" || !popup.current?.contains(event.target as Node)) dismiss();
    };
    const observer = new MutationObserver(() => {
      if (!anchor.isConnected) dismiss();
    });
    const root = anchor.closest(".kavla-python-code");
    if (root) observer.observe(root, { childList: true, subtree: true });
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("wheel", outside, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", dismiss);
    return () => {
      observer.disconnect();
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("wheel", outside, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", dismiss);
    };
  }, [anchor]);

  useLayoutEffect(() => {
    if (anchor && (!anchor.isConnected || !anchor.dataset.pyKey)) dismiss();
  }, [anchor, registry]);

  const data = anchor?.dataset;
  const ownerId = data?.pyOwner as TLShapeId;
  const entry = registry[ownerId];
  const preview = data?.pySource
    ? registry[data.pySource]?.previews?.find((p) => p.name === data.pyPreview)
    : undefined;

  function navigate() {
    const bounds = editor.getShapePageBounds(ownerId);
    if (!bounds) return;
    dismiss();
    editor.zoomToBounds(bounds, { targetZoom: editor.getZoomLevel(), animation: { duration: 200 } });
    editor.select(ownerId);
  }

  return (
    <div
      className="kavla-python-code h-full w-full"
      onPointerOverCapture={(event) => {
        if (event.buttons || event.pointerType === "touch") return;
        const el = (event.target as Element).closest<HTMLElement>("[data-py-key]");
        if (el) open(el);
      }}
      onPointerOutCapture={(event) => {
        const el = (event.target as Element).closest("[data-py-key]");
        if (!el || (event.relatedTarget instanceof Node && el.contains(event.relatedTarget))) return;
        closeSoon();
      }}
      onPointerDown={dismiss}
    >
      {children}
      {anchor &&
        data &&
        entry &&
        createPortal(
          <div
            ref={popup}
            role="dialog"
            aria-label={data.pyName + " variable preview"}
            data-sql-popup
            data-sql-identifier-tooltip
            className="pointer-events-auto fixed w-max max-h-[calc(100vh-16px)] max-w-[min(300px,calc(100vw-16px))] overflow-auto"
            style={{ ...position, zIndex: 1000002 }}
            onPointerEnter={cancel}
            onPointerLeave={closeSoon}
            onPointerDown={(event) => event.stopPropagation()}
            onMouseDown={(event) => {
              event.stopPropagation();
              event.preventDefault();
            }}
            onClick={(event) => event.stopPropagation()}
            onWheel={(event) => event.stopPropagation()}
            onFocus={cancel}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) closeSoon();
            }}
          >
            <VariableCard
              key={JSON.stringify([data.pyKey, data.pyColumn])}
              shapeId={id}
              name={data.pyName ?? ""}
              type={data.pyType ?? "object"}
              owner={entry.tableName}
              preview={preview}
              column={data.pyColumn}
              navigate={ownerId === id ? undefined : navigate}
            />
          </div>,
          document.body
        )}
    </div>
  );
}
