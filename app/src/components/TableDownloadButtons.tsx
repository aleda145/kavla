import { useEffect, useRef, useState } from "react";
import { Download, Loader2 } from "lucide-react";
import { ActionButtonMenu } from "./ActionButtonMenu";
import type { TableDownloadFormat } from "../../util/downloadTable";

interface TableDownloadButtonsProps {
  buttonClassName: string;
  disabled?: boolean;
  disabledTitle?: string;
  onDownload: (format: TableDownloadFormat) => Promise<void>;
}

export function TableDownloadButtons({
  buttonClassName,
  disabled = false,
  disabledTitle = "Result data is not available locally",
  onDownload,
}: TableDownloadButtonsProps) {
  const isDownloadingRef = useRef(false);
  const resetTimeoutRef = useRef<number | null>(null);
  const [downloadingFormat, setDownloadingFormat] = useState<TableDownloadFormat | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimeoutRef.current !== null) {
        window.clearTimeout(resetTimeoutRef.current);
      }
    };
  }, []);

  const startDownload = async (format: TableDownloadFormat) => {
    if (disabled || isDownloadingRef.current) {
      return;
    }

    isDownloadingRef.current = true;
    setDownloadingFormat(format);

    try {
      await onDownload(format);
    } finally {
      resetTimeoutRef.current = window.setTimeout(() => {
        isDownloadingRef.current = false;
        setDownloadingFormat(null);
        resetTimeoutRef.current = null;
      }, 1000);
    }
  };

  const isDownloading = downloadingFormat !== null;
  const isDisabled = disabled || isDownloading;

  return (
    <ActionButtonMenu
      options={(["parquet", "csv", "json"] as const).map((format) => ({
        key: format,
        label: format === "parquet" ? "Parquet" : format.toUpperCase(),
        onSelect: () => void startDownload(format),
      }))}
      disabled={isDisabled}
      title={disabled ? disabledTitle : isDownloading ? "Downloading" : "Download"}
      className={buttonClassName}
      style={{
        width: "100%",
        minWidth: isDownloading ? 84 : undefined,
        justifyContent: "center",
        touchAction: "none",
        backgroundColor: "#fff",
        padding: "0 4px",
        opacity: isDisabled ? 0.5 : 1,
        cursor: isDisabled ? "not-allowed" : "pointer",
      }}
    >
      {isDownloading ? (
        <Loader2 size={14} className="animate-spin" aria-hidden="true" />
      ) : (
        <Download size={14} aria-hidden="true" />
      )}
      <span className="kavla-control-label" style={{ fontSize: 10 }}>
        {isDownloading ? "Downloading" : "Download"}
      </span>
    </ActionButtonMenu>
  );
}
