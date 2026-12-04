import { useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes } from "react";
import { createPortal } from "react-dom";
import "./table-download-menu.css";

export type ActionButtonOption = { key: string; label: string; onSelect: () => void };

export function ActionButtonMenu({
  options,
  onPreview,
  children,
  ...button
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  options: ActionButtonOption[];
  onPreview?: (key: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const focusFirst = useRef(false);
  const hasMenu = options.length > 1;
  const visible = open && hasMenu && !button.disabled;

  useLayoutEffect(() => {
    if (visible) return () => onPreview?.(null);
  }, [visible, onPreview]);

  useLayoutEffect(() => {
    if (!visible || !trigger.current || !popup.current) return;
    const rect = trigger.current.getBoundingClientRect();
    const menu = popup.current;
    const left = rect.right + menu.offsetWidth > window.innerWidth && rect.left > window.innerWidth - rect.right;
    // The padding bridges the gap so the pointer can travel from the trigger to the menu.
    menu.style.paddingInline = left ? "0 8px" : "8px 0";
    const x = left ? rect.left - menu.offsetWidth : rect.right;
    const y = rect.top + (rect.height - menu.offsetHeight) / 2;
    menu.style.left = `${Math.max(0, Math.min(x, window.innerWidth - menu.offsetWidth))}px`;
    menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - menu.offsetHeight - 4))}px`;
    if (focusFirst.current) {
      menu.querySelector("button")?.focus({ preventScroll: true });
      focusFirst.current = false;
    }
  }, [visible, options.length]);

  useEffect(() => {
    if (!visible) {
      setOpen(false);
      return;
    }
    const dismiss = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !trigger.current?.contains(event.target) &&
        !popup.current?.contains(event.target)
      )
        setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [visible]);

  function activate(keyboard: boolean) {
    if (!hasMenu) {
      options[0]?.onSelect();
      return;
    }
    if (keyboard && visible) popup.current?.querySelector("button")?.focus();
    else focusFirst.current = keyboard;
    setOpen(true);
  }

  return (
    <div
      style={{ position: "relative", pointerEvents: "all", width: "100%" }}
      title={button.disabled ? button.title : undefined}
      onPointerDown={(event) => event.stopPropagation()}
      onMouseEnter={() => hasMenu && !button.disabled && setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget) && !popup.current?.contains(event.relatedTarget))
          setOpen(false);
      }}
      onKeyDown={(event) => {
        if (visible && event.key === "Escape") {
          event.stopPropagation();
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <button
        {...button}
        type="button"
        ref={trigger}
        aria-expanded={hasMenu ? Boolean(visible) : undefined}
        onPointerDown={(event) => {
          event.stopPropagation();
          if (hasMenu && event.pointerType === "touch") setOpen(true);
        }}
        onClick={(event) => {
          event.stopPropagation();
          activate(event.detail === 0);
        }}
      >
        {children}
      </button>
      {visible &&
        createPortal(
          <div
            ref={popup}
            className="kavla-action-menu-popup"
            onPointerDown={(event) => event.stopPropagation()}
            onMouseEnter={() => setOpen(true)}
            onMouseLeave={() => setOpen(false)}
            onWheel={(event) => event.stopPropagation()}
          >
            <div className="kavla-table-download-menu" role="group" aria-label={button["aria-label"] ?? button.title}>
              {options.map((option) => (
                <button
                  key={option.key}
                  type="button"
                  onMouseEnter={() => onPreview?.(option.key)}
                  onFocus={() => onPreview?.(option.key)}
                  onMouseLeave={() => onPreview?.(null)}
                  onBlur={() => onPreview?.(null)}
                  onClick={(event) => {
                    event.stopPropagation();
                    setOpen(false);
                    if (event.detail === 0) trigger.current?.focus();
                    option.onSelect();
                  }}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
