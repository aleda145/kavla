import { useEffect, useLayoutEffect, useRef } from "react";

/**
 * Calls `onEscape` whenever Escape is pressed while `enabled` is true.
 *
 * The listener runs in the capture phase on `window` so modals close even when
 * focus has moved outside the dialog (for example after clicking a
 * non-focusable part of it) or when another handler stops the event from
 * bubbling. The event is also stopped so the canvas does not process the same
 * Escape press.
 */
export function useEscapeKey(onEscape: () => void, enabled = true) {
  const onEscapeRef = useRef(onEscape);
  useLayoutEffect(() => {
    onEscapeRef.current = onEscape;
  }, [onEscape]);

  useEffect(() => {
    if (!enabled) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      onEscapeRef.current();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [enabled]);
}
