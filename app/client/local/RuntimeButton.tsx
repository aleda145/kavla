import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import { createPortal } from "react-dom";

type OpenPanel = { trigger: RefObject<HTMLButtonElement | null>; pinned: boolean } | null;
const RuntimePanels = createContext<[OpenPanel, Dispatch<SetStateAction<OpenPanel>>] | null>(null);

export function RuntimeButtonGroup({ children }: { children: ReactNode }) {
  const panel = useState<OpenPanel>(null);
  return <RuntimePanels.Provider value={panel}>{children}</RuntimePanels.Provider>;
}

interface RuntimeButtonProps {
  label: string;
  trigger: RefObject<HTMLButtonElement | null>;
  icon: ReactNode;
  active: boolean;
  activeColor: string;
  children: (close: () => void) => ReactNode;
}

export function RuntimeButton({ label, trigger, icon, active, activeColor, children }: RuntimeButtonProps) {
  const group = useContext(RuntimePanels);
  if (!group) throw new Error("RuntimeButton requires a RuntimeButtonGroup");
  const [current, setCurrent] = group;
  const open = current?.trigger === trigger;
  const close = () => setCurrent((previous) => (previous?.trigger === trigger ? null : previous));
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const panel = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelClose = () => clearTimeout(timer.current);
  const show = () => {
    cancelClose();
    setCurrent((previous) => (previous?.trigger === trigger ? previous : { trigger, pinned: false }));
  };
  const scheduleClose = () => {
    cancelClose();
    if (current?.pinned) return;
    timer.current = setTimeout(() => {
      if (panel.current?.contains(document.activeElement) || trigger.current === document.activeElement) return;
      close();
    }, 150);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  useLayoutEffect(() => {
    if (!open) return;
    const update = () => {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(360, window.innerWidth - 16);
      setPosition({
        left: Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)),
        top: rect.bottom + 8,
      });
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (!trigger.current?.contains(event.target) && !panel.current?.contains(event.target)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (panel.current?.contains(document.activeElement)) trigger.current?.focus();
        close();
      }
    };
    window.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="dialog"
        onPointerEnter={(event) => {
          if (event.pointerType === "mouse" && !current?.pinned) show();
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            show();
            requestAnimationFrame(() => panel.current?.querySelector("button")?.focus());
          }
        }}
        onPointerLeave={scheduleClose}
        onFocus={show}
        onBlur={scheduleClose}
        onClick={() => {
          cancelClose();
          setCurrent({ trigger, pinned: true });
          requestAnimationFrame(() => panel.current?.focus());
        }}
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          height: 24,
          padding: "2px 6px",
          border: "2px solid #000",
          borderRadius: 4,
          boxShadow: "2px 2px 0 0 #000",
          cursor: "pointer",
          backgroundColor: active ? activeColor : "#f1f5f9",
          color: active ? "#000" : "#94a3b8",
          transition: "color 0.2s ease",
        }}
      >
        {icon}
      </button>
      {open &&
        createPortal(
          <div
            ref={panel}
            tabIndex={-1}
            role="dialog"
            aria-label={label}
            onPointerEnter={cancelClose}
            onPointerLeave={scheduleClose}
            onFocus={() => {
              cancelClose();
              setCurrent({ trigger, pinned: true });
            }}
            onBlur={scheduleClose}
            onWheel={(event) => event.stopPropagation()}
            style={{
              position: "fixed",
              ...position,
              width: "min(360px, calc(100vw - 16px))",
              maxHeight: `calc(100vh - ${position.top + 8}px)`,
              overflowY: "auto",
              zIndex: 2147483647,
              border: "2px solid #000",
              borderRadius: 4,
              boxShadow: "4px 4px 0 #000",
            }}
          >
            {children(close)}
          </div>,
          document.body
        )}
    </>
  );
}
