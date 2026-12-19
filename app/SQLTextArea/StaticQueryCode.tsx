import "./query-code.css";
import { defaultHighlightStyle } from "@codemirror/language";
import { Fragment, type ReactNode } from "react";

const syntaxStyles = defaultHighlightStyle.module?.getRules();

interface StaticQueryCodeProps {
  lines: ReactNode[][];
  inline?: boolean;
  scrollRef?: (element: HTMLDivElement | null) => void;
}

export function StaticQueryCode({ lines, inline, scrollRef }: StaticQueryCodeProps) {
  const styles = (
    <style href="kavla-query-highlighting" precedence="default">
      {syntaxStyles}
    </style>
  );
  if (inline) {
    return (
      <span style={{ fontFamily: "monospace", color: "#000" }}>
        {styles}
        {lines.map((line, index) => (
          <Fragment key={index}>
            {index > 0 && <br />}
            {line}
          </Fragment>
        ))}
      </span>
    );
  }

  // Match CodeMirror's gutter padding while allowing for every line-number digit.
  return (
    <div
      className="kavla-query-preview"
      ref={scrollRef}
      style={{
        width: "100%",
        height: "100%",
        overflow: scrollRef ? "auto" : "hidden",
        backgroundColor: "#fff",
        color: "#000",
        fontFamily: "monospace",
        fontSize: 14,
        lineHeight: 1.43,
        tabSize: 4,
        borderBottomLeftRadius: "inherit",
      }}
    >
      {styles}
      <div style={{ display: "flex", minHeight: "100%", width: "max-content", minWidth: "100%" }}>
        <div
          aria-hidden
          style={{
            position: "sticky",
            left: 0,
            zIndex: 1,
            backgroundColor: "#f5f5f5",
            borderRight: "1px solid #ddd",
            textAlign: "right",
            userSelect: "none",
            color: "#6c6c6c",
            padding: "4px 3px 4px 5px",
            minWidth: 21,
            boxSizing: "border-box",
          }}
        >
          {lines.map((_, index) => (
            <div key={index}>{index + 1}</div>
          ))}
        </div>
        <div style={{ padding: "4px 2px 4px 6px", whiteSpace: "pre" }}>
          {lines.map((line, index) => (
            <div key={index}>{line.length ? line : " "}</div>
          ))}
        </div>
      </div>
    </div>
  );
}
