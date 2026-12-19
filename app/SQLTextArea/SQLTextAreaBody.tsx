import type { EditorValidationIssue } from "./editor-validation";
import { LazySQLEditor } from "./LazySQLEditor";
import { SQLBizBody } from "./SQLBizBody";
import type { SQLTextAreaShape } from "./sql-text-area-types";

interface SQLTextAreaBodyProps {
  bizMode: boolean;
  allowBizAnalysis: boolean;
  shape: SQLTextAreaShape;
  text: string;
  onFormat: (value?: string) => void;
  onRun: () => void;
  onTextChange: (value: string) => void;
  validator: (sql: string) => Promise<EditorValidationIssue | null>;
}

export function SQLTextAreaBody({
  bizMode,
  allowBizAnalysis,
  shape,
  text,
  onFormat,
  onRun,
  onTextChange,
  validator,
}: SQLTextAreaBodyProps) {
  return (
    <div
      style={{
        display: bizMode ? "flex" : undefined,
        flexDirection: bizMode ? "column" : undefined,
        flex: 1,
        minHeight: 0,
        minWidth: 0,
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
  );
}
