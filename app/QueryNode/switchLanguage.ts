import type { Editor, TLShapeId } from "tldraw";
import { setShapeUpstreamConnections } from "../util/shapeConnections";
import { initialPython, initialSQL } from "./defaults";
import { pythonReference } from "../Python/types";
import { getSelectedAreaSource } from "../SQLTextArea/selected-area";
import { isSQLShape, isQueryNode, type QueryLanguage } from "./types";

export function switchLanguage(editor: Editor, id: TLShapeId, language: QueryLanguage) {
  const node = editor.getShape(id);
  if (!isQueryNode(node) || node.props.isRunning || node.props.language === language) return;
  if (editor.getIsReadonly() || editor.isShapeOrAncestorLocked(id)) return;
  const { text, inactiveText, lastRunStats } = node.props;
  const area = isSQLShape(node) && inactiveText === undefined ? getSelectedAreaSource(editor, text, node) : null;
  const row = area?.bindings[0];
  const pythonDraft = row ? `df = ${pythonReference(row.name)}.copy()\nreturn df` : initialPython;
  editor.markHistoryStoppingPoint("switch-query-language");
  editor.run(() => {
    // Inputs belong to the draft. The result table, charts and consumers belong to the node.
    editor.updateShape({
      id,
      type: node.type,
      props: {
        language,
        text: inactiveText ?? (language === "python" ? pythonDraft : initialSQL),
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
    const savedInputs = node.props.inactiveUpstreamShapeIds ?? (area?.chart ? [area.chart.id] : []);
    const inputs = savedInputs.filter((input): input is TLShapeId => {
      if (!page.has(input as TLShapeId)) return false;
      const shape = editor.getShape(input as TLShapeId);
      return (
        isQueryNode(shape) || shape?.type === "data-source" || shape?.type === "knob" || shape?.type === "chart-shape"
      );
    });
    setShapeUpstreamConnections(editor, id, inputs);
  });
  editor.markHistoryStoppingPoint("switched-query-language");
}
