import { Copy } from "lucide-react";
import { useToasts } from "tldraw";

const copyButtonClass =
  "h-9 px-3 border-2 border-black text-black font-bold text-xs flex items-center justify-center gap-2 rounded cursor-pointer transition-all active:translate-y-[1px] shadow-[2px_2px_0px_0px_rgba(0,0,0,0.2)] hover:shadow-[3px_3px_0px_0px_rgba(0,0,0,1)]";

export function ErrorPanel({
  errorMessage,
  label,
  maxRows = Infinity,
}: {
  errorMessage: string;
  label: string;
  maxRows?: number;
}) {
  const { addToast } = useToasts();
  const copyError = () => {
    void navigator.clipboard.writeText(errorMessage);
    addToast({ title: "Copied to clipboard" });
  };

  return (
    <div
      style={{
        display: "flex",
        background: "#fef2f2",
        borderBottomLeftRadius: 8,
        borderBottomRightRadius: 8,
      }}
    >
      <textarea
        readOnly
        aria-label={label}
        onPointerDown={(event) => event.stopPropagation()}
        style={{
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          textAlign: "left",
          border: "none",
          outline: "none",
          resize: "none",
          padding: "8px",
          background: "transparent",
          color: "red",
          fontFamily: "inherit",
          fontSize: "12px",
          whiteSpace: "pre-wrap",
          boxSizing: "border-box",
          fontWeight: "bold",
          borderBottomLeftRadius: 8,
        }}
        value={errorMessage}
        rows={Math.min(errorMessage.split("\n").length + 1, maxRows)}
      />
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          justifyContent: "flex-end",
          alignItems: "center",
          padding: 8,
          backgroundColor: "#fee2e2",
          gap: 6,
          borderBottomRightRadius: 8,
        }}
      >
        <button
          type="button"
          onClick={copyError}
          onPointerDown={(event) => {
            event.stopPropagation();
            if (event.pointerType === "touch") copyError();
          }}
          className={copyButtonClass}
          style={{ width: "40px", padding: "8px", justifyContent: "center", touchAction: "none" }}
          title="Copy Error"
        >
          <Copy size={16} />
        </button>
      </div>
    </div>
  );
}
