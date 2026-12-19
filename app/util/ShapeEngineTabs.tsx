import React from "react";
import { createPortal } from "react-dom";
import {
  Database,
  FileJson,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  Folder,
  Laptop,
  type LucideIcon,
} from "lucide-react";
import { siDuckdb, siGooglebigquery, siPostgresql, siPython } from "simple-icons";

export type ShapeEngineTab = {
  key: string;
  type: string | null | undefined;
  active: boolean;
  title: string;
  details?: string[];
  layerZIndex?: number;
  topOffset?: number;
};

type LanguageTab = ShapeEngineTab & { onSelect: () => void; disabled: boolean };

type EngineAppearance = {
  label: string;
  backgroundColor: string;
  iconSvg: string | null;
  IconComponent: LucideIcon;
};

export function getEngineAppearance(type: string | null | undefined): EngineAppearance {
  if (type === "sql") {
    return { label: "SQL", backgroundColor: "#fef9c3", iconSvg: null, IconComponent: FileTerminal };
  }

  if (type === "python") {
    return { label: "Python", backgroundColor: "#dcfce7", iconSvg: siPython.path, IconComponent: FileTerminal };
  }

  if (type === "local-python") {
    return { label: "Local Python", backgroundColor: "#dbeafe", iconSvg: null, IconComponent: Laptop };
  }

  if (type === "duckdb") {
    return {
      label: "DuckDB",
      backgroundColor: "#fde68a",
      iconSvg: siDuckdb.path,
      IconComponent: Database,
    };
  }

  if (type === "bigquery") {
    return {
      label: "BigQuery",
      backgroundColor: "#dbeafe",
      iconSvg: siGooglebigquery.path,
      IconComponent: Database,
    };
  }

  if (type === "directory") {
    return {
      label: "Directory",
      backgroundColor: "#dcfce7",
      iconSvg: null,
      IconComponent: Folder,
    };
  }

  if (type === "postgres") {
    return {
      label: "Postgres",
      backgroundColor: "#c7d2fe",
      iconSvg: siPostgresql.path,
      IconComponent: Database,
    };
  }

  if (type === "csv") {
    return {
      label: "CSV",
      backgroundColor: "#dcfce7",
      iconSvg: null,
      IconComponent: FileSpreadsheet,
    };
  }

  if (type === "parquet") {
    return {
      label: "Parquet",
      backgroundColor: "#fef3c7",
      iconSvg: null,
      IconComponent: FileText,
    };
  }

  if (type === "json") {
    return {
      label: "JSON",
      backgroundColor: "#ede9fe",
      iconSvg: null,
      IconComponent: FileJson,
    };
  }

  return {
    label: "Remote",
    backgroundColor: "#e5e7eb",
    iconSvg: null,
    IconComponent: Database,
  };
}

function ShapeEngineTabIcon({ type }: { type: string | null | undefined }) {
  const appearance = getEngineAppearance(type);

  if (appearance.iconSvg) {
    return (
      <svg
        role="img"
        viewBox="0 0 24 24"
        xmlns="http://www.w3.org/2000/svg"
        style={{ width: 18, height: 18, fill: "#000", flexShrink: 0, overflow: "visible" }}
        aria-hidden="true"
      >
        <path d={appearance.iconSvg} />
      </svg>
    );
  }

  const IconComponent = appearance.IconComponent;
  return <IconComponent size={18} aria-hidden="true" />;
}

export function ShapeEngineTabs({
  tabs,
  languageTabs,
  style,
  children,
}: {
  tabs: ShapeEngineTab[];
  languageTabs?: LanguageTab[];
  style?: React.CSSProperties;
  children?: React.ReactNode;
}) {
  const [openTabPopover, setOpenTabPopover] = React.useState<{
    key: string;
    rect: DOMRect;
    title: string;
    details?: string[];
  } | null>(null);

  if (!tabs.length && !languageTabs?.length && !children) {
    return null;
  }

  const openPopover = (event: React.MouseEvent<HTMLElement> | React.FocusEvent<HTMLElement>, tab: ShapeEngineTab) => {
    setOpenTabPopover({
      key: tab.key,
      rect: event.currentTarget.getBoundingClientRect(),
      title: tab.title,
      details: tab.details,
    });
  };

  const renderTab = (tab: ShapeEngineTab | LanguageTab) => {
    const appearance = getEngineAppearance(tab.type);
    const control = "onSelect" in tab ? tab : null;
    const backgroundColor = control && !tab.active ? "#f1f5f9" : appearance.backgroundColor;
    const closePopover = () => setOpenTabPopover((current) => (current?.key === tab.key ? null : current));
    const common = {
      title: tab.title,
      "aria-label": control ? appearance.label : tab.title,
      onMouseEnter: (event: React.MouseEvent<HTMLElement>) => openPopover(event, tab),
      onMouseLeave: closePopover,
      onFocus: (event: React.FocusEvent<HTMLElement>) => openPopover(event, tab),
      onBlur: closePopover,
      style: {
        width: 40,
        height: 40,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        border: "2px solid #000",
        borderBottomColor: tab.active ? backgroundColor : "#000",
        borderTopLeftRadius: 10,
        borderTopRightRadius: 10,
        backgroundColor,
        padding: tab.active ? "0 0 3px" : 0,
        boxShadow: tab.active ? "none" : "2px 2px 0px 0px rgba(0,0,0,0.15)",
        cursor: control ? (control.disabled || tab.active ? "default" : "pointer") : "help",
      },
    };
    return (
      <div
        key={tab.key}
        style={{
          position: "relative",
          top: tab.topOffset ?? (tab.active ? 0 : 4),
          marginRight: "-2px",
          zIndex: tab.layerZIndex ?? (tab.active ? 3 : 1),
        }}
      >
        {control ? (
          <button
            {...common}
            type="button"
            aria-pressed={tab.active}
            disabled={control.disabled}
            className="text-black focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-black"
            onPointerDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              closePopover();
              control.onSelect();
            }}
          >
            <ShapeEngineTabIcon type={tab.type} />
          </button>
        ) : (
          <div {...common} tabIndex={0}>
            <ShapeEngineTabIcon type={tab.type} />
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      <div
        style={{
          display: "flex",
          alignItems: "flex-end",
          padding: "8px 12px 0 12px",
          marginBottom: "-2px",
          gap: 0,
          position: "relative",
          ...style,
        }}
      >
        {languageTabs?.length ? (
          <div
            role="group"
            aria-label="Query language"
            style={{ display: "flex", flexShrink: 0, marginRight: 10, position: "relative", zIndex: 0 }}
          >
            {languageTabs.map(renderTab)}
          </div>
        ) : null}
        {tabs.map(renderTab)}
        {children}
      </div>
      {openTabPopover &&
        createPortal(
          <div
            style={{
              position: "fixed",
              left: openTabPopover.rect.left + openTabPopover.rect.width / 2,
              top: openTabPopover.rect.top - 12,
              transform: "translate(-50%, -100%)",
              minWidth: 220,
              maxWidth: 280,
              pointerEvents: "none",
              zIndex: 999999,
            }}
          >
            <div
              style={{
                position: "absolute",
                left: "50%",
                bottom: -8,
                width: 14,
                height: 14,
                transform: "translateX(-50%) rotate(45deg)",
                backgroundColor: "#fff",
                borderRight: "2px solid #000",
                borderBottom: "2px solid #000",
              }}
            />
            <div
              style={{
                backgroundColor: "#fff",
                border: "2px solid #000",
                borderRadius: 10,
                padding: "10px 12px",
                boxShadow: "4px 4px 0px 0px rgba(0,0,0,1)",
              }}
            >
              <div
                style={{
                  fontSize: 10,
                  fontWeight: 900,
                  textTransform: "uppercase",
                  letterSpacing: "0.6px",
                  marginBottom: openTabPopover.details?.length ? 6 : 0,
                }}
              >
                {openTabPopover.title}
              </div>
              {openTabPopover.details?.map((detail) => (
                <div
                  key={detail}
                  style={{
                    fontSize: 11,
                    lineHeight: 1.35,
                    color: "#111",
                    fontWeight: 700,
                  }}
                >
                  {detail}
                </div>
              ))}
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
