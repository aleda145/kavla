import type { Editor, TLShapeId } from "tldraw";
import { setShapeUpstreamConnections } from "../util/shapeConnections";
import { initialPython, initialSQL } from "./defaults";
import { isQueryNode, type QueryLanguage } from "./types";

export function switchLanguage(editor: Editor, id: TLShapeId, language: QueryLanguage) {
  const node = editor.getShape(id);
  if (!isQueryNode(node) || node.props.isRunning || node.props.language === language) return;
  if (editor.getIsReadonly() || editor.isShapeOrAncestorLocked(id)) return;
  const { text, inactiveText, lastRunStats } = node.props;
  editor.markHistoryStoppingPoint("switch-query-language");
  editor.run(() => {
    // Inputs belong to the draft. The result table, charts and consumers belong to the node.
    editor.updateShape({
      id,
      type: node.type,
      props: {
        language,
        text: inactiveText ?? (language === "python" ? initialPython : initialSQL),
        inactiveText: text,
        inactiveUpstreamShapeIds: node.props.upstreamShapeIds ?? [],
        isDirty: true,
        stale: !!lastRunStats,
        error: null,
        query: null,
        queryStartTime: null,
        runnerName: null,
      },
    });
    const page = editor.getCurrentPageShapeIds();
    const inputs = (node.props.inactiveUpstreamShapeIds ?? []).filter((input): input is TLShapeId => {
      if (!page.has(input as TLShapeId)) return false;
      const shape = editor.getShape(input as TLShapeId);
      return (
        isQueryNode(shape) ||
        shape?.type === "data-source" ||
        shape?.type === "knob" ||
        (language === "sql" && shape?.type === "chart-shape")
      );
    });
    setShapeUpstreamConnections(editor, id, inputs);
  });
  editor.markHistoryStoppingPoint("switched-query-language");
}
