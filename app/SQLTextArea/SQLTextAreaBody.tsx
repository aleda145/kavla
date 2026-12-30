import type { EditorValidationIssue } from "./editor-validation";
import { LazySQLEditor } from "./LazySQLEditor";
import { SQLTextAreaActionBar } from "./SQLTextAreaActionBar";
import { SQLBizBody } from "./SQLBizBody";
import type { SQLTextAreaShape } from "./sql-text-area-types";

interface SQLTextAreaBodyProps {
  bizMode: boolean;
  allowBizAnalysis: boolean;
  hasFooter: boolean;
  isRemoteRunning: boolean;
  shape: SQLTextAreaShape;
  text: string;
  onCancel: () => void;
  onChainQuery: () => void;
  onCreateChart: () => void;
  onFormat: (value?: string) => void;
  onRun: () => void;
  onStore: () => void;
  onTextChange: (value: string) => void;
  onToggleTable: () => void;
  validator: (sql: string) => Promise<EditorValidationIssue | null>;
}

export function SQLTextAreaBody({
  bizMode,
  allowBizAnalysis,
  hasFooter,
  isRemoteRunning,
  shape,
  text,
  onCancel,
  onChainQuery,
  onCreateChart,
  onFormat,
  onRun,
  onStore,
  onTextChange,
  onToggleTable,
  validator,
}: SQLTextAreaBodyProps) {
  return (
    <div
      style={{
        display: "flex",
        flex: 1,
        minHeight: 0,
      }}
    >
      <div
        style={{
          display: bizMode ? "flex" : undefined,
          flexDirection: bizMode ? "column" : undefined,
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          borderBottomLeftRadius: hasFooter ? 0 : 8,
          overflow: "hidden",
        }}
      >
        {bizMode ? (
          <SQLBizBody text={text} shape={shape} allowAnalysis={allowBizAnalysis} />
        ) : (
          <LazySQLEditor
            shapeId={shape.id}
            text={text}
            onChange={onTextChange}
            onRun={onRun}
            onFormat={onFormat}
            validator={validator}
          />
        )}
      </div>

      <SQLTextAreaActionBar
        hasFooter={hasFooter}
        isRemoteRunning={isRemoteRunning}
        shape={shape}
        onCancel={onCancel}
        onChainQuery={onChainQuery}
        onCreateChart={onCreateChart}
        onRun={onRun}
        onStore={onStore}
        onToggleTable={onToggleTable}
      />
    </div>
  );
}
