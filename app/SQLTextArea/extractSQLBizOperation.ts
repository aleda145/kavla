import {
  atom,
  createShapeId,
  getArrowBindings,
  type Editor,
  type TLArrowBinding,
  type TLArrowShape,
  type TLShapeId,
} from "tldraw";
import { getUniqueName } from "../util/getUniqueName";
import { extractTableNames } from "../util/parseSql";
import { setShapeUpstreamConnections } from "../util/shapeConnections";
import { getSQLKnobs } from "../Knob/knobSQL";
import { cancelPendingAutoPlacement, getAdjacentPlacement } from "../client/canvas/autoPlacement";
import { isBizMode, setQueryBizMode } from "../client/canvas/bizMode";
import { getOrderedDependenciesForSQL, hasBigQueryDependency, type SQLDependencyShape } from "./sqlDependencies";
import { getSQLBizStep, getSQLBizSummary } from "./sqlBizSummary";
import { getAutoExpandedSQLShapeSize } from "./sqlShapeSize";
import { planSQLBizExtraction, type BizExtractionPlan } from "./sqlBizExtraction";
import type { SQLTextAreaShape } from "./sql-text-area-types";
import { buildRemoteSQLFromDag, walkSQLDag } from "./walkSQLDag";
import { quoteIdentifier } from "../src/duckdb/sql";
import type { LocalServerContextType } from "../client/localServer/types";
import { hasDbtTemplate } from "../Dbt/dbtSQL";

type CanvasExtractionPlan =
  | { enabled: false; reason: string }
  | (Extract<BizExtractionPlan, { enabled: true }> & {
      upstreamName: string;
      original: SQLTextAreaShape;
      source: SQLDependencyShape;
    });

type ExtractionSchemas = {
  sourceColumns: { name: string; type: string }[];
  outputColumns: { name: string; type: string }[] | null;
};

const extractions = new WeakMap<Editor, ReturnType<typeof createExtractionState>>();
function createExtractionState() {
  return atom<ReadonlySet<TLShapeId>>("SQL extraction in progress", new Set());
}
function extractionState(editor: Editor) {
  let state = extractions.get(editor);
  if (!state) {
    state = createExtractionState();
    extractions.set(editor, state);
  }
  return state;
}
export function isSQLBizExtracting(editor: Editor, shapeId: TLShapeId) {
  return extractionState(editor).get().has(shapeId);
}

export function getSQLBizExtractionPlan(
  editor: Editor,
  shapeId: TLShapeId,
  stepPath: readonly number[],
  schemas?: ExtractionSchemas
): CanvasExtractionPlan {
  const disabled = (reason: string): CanvasExtractionPlan => ({ enabled: false, reason });
  const shape = editor.getShape<SQLTextAreaShape>(shapeId);
  if (!shape || shape.type !== "sql-text-area") return disabled("The query is no longer available.");
  if (editor.getInstanceState().isReadonly || editor.isShapeOrAncestorLocked(shape))
    return disabled("Unlock this query to extract an operation.");
  if (shape.props.isRunning) return disabled("Wait for this query to finish running.");
  if (shape.props.dbt?.readOnly) return disabled("This dbt model is a read-only file preview.");
  if (hasDbtTemplate(shape.props.text)) {
    return disabled("This operation is rendered from Jinja. Extraction cannot rewrite the original template yet.");
  }
  const summary = getSQLBizSummary(shape.props.text);
  const step = getSQLBizStep(summary, stepPath);
  if (summary.error || !step) return disabled(summary.error ?? "This operation is no longer available.");
  if (summary.steps.length === 1 && stepPath.length === 1) {
    return disabled("This is the only operation in the query; there is nothing to separate.");
  }
  const dependencies = walkSQLDag(editor, shape.props.text, shape.id, { skipBigQueryKnobValues: true });
  if (!dependencies.ok) return disabled(dependencies.error.message);
  const { orderedDependencies } = dependencies.plan;
  if (orderedDependencies.some((input) => input.id === shape.id)) {
    return disabled("The query has a circular dependency.");
  }
  const readsBigQuery = hasBigQueryDependency(orderedDependencies);
  if (step.scope)
    return disabled(
      step.scope.includes("CTE ")
        ? "Extract the enclosing CTE first to separate its operations."
        : "Extracting an operation inside a subquery or set operation is not supported yet."
    );
  if (step.label !== "CTE" && summary.steps.some((item) => item.label === "CTE")) {
    return disabled("Extract the CTE first to separate the outer operations.");
  }
  const names = extractTableNames(step.label === "CTE" ? step.detail : shape.props.text);
  if (names.length !== 1) return disabled("Extraction requires one unambiguous source table.");
  const sources = editor.getCurrentPageShapes().filter((candidate): candidate is SQLDependencyShape => {
    if (candidate.type !== "sql-text-area" && candidate.type !== "data-source") return false;
    return (candidate as SQLDependencyShape).props.name.toLowerCase() === names[0].toLowerCase();
  });
  if (sources.length !== 1) return disabled("The source must resolve to exactly one canvas table or query.");
  const source = sources[0];
  const isCurrent = (input: SQLDependencyShape) =>
    input.type !== "sql-text-area" ||
    !(input.props.isDirty || input.props.stale || input.props.isRunning || input.props.error);
  const upstreamIsCurrent = orderedDependencies.every(isCurrent);
  const sourceColumns = schemas
    ? schemas.sourceColumns
    : upstreamIsCurrent
      ? source.type === "sql-text-area"
        ? source.props.outputSchema
        : source.props.metadata
      : null;
  const outputColumns = schemas
    ? schemas.outputColumns
    : upstreamIsCurrent && isCurrent(shape)
      ? shape.props.outputSchema
      : null;
  const operation = step.label === "CONDITIONAL" ? "CLASSIFY" : step.label;
  const namePrefix = `${shape.props.name}_${operation.toLowerCase().replaceAll(" ", "_")}`;
  // A new canvas name must not capture an existing reference to a backend-only table.
  const referencedNames = new Set(
    editor
      .getCurrentPageShapes()
      .filter((candidate): candidate is SQLTextAreaShape => candidate.type === "sql-text-area")
      .flatMap((candidate) => extractTableNames(candidate.props.text).map((name) => name.toLowerCase()))
  );
  let upstreamName = getUniqueName(editor, namePrefix);
  for (let suffix = 1; referencedNames.has(upstreamName.toLowerCase()); suffix++) {
    upstreamName = getUniqueName(editor, `${namePrefix}_${suffix}`);
  }
  const plan = planSQLBizExtraction(
    shape.props.text,
    step,
    { name: source.props.name, columns: sourceColumns?.length ? sourceColumns : null },
    upstreamName,
    outputColumns,
    { allowMissingSourceSchema: readsBigQuery }
  );
  // Missing or stale schemas can be resolved on click; known unsafe rewrites stay disabled.
  if (plan.enabled && !readsBigQuery && !schemas && !outputColumns?.length) {
    return { enabled: true, needsSchema: true, direction: plan.direction, upstreamName, original: shape, source };
  }
  return plan.enabled ? { ...plan, upstreamName, original: shape, source } : plan;
}

function getDownstreamTarget(editor: Editor, original: SQLTextAreaShape, center: { x: number; y: number }) {
  const linkedIds = new Set(original.props.downstreamShapeIds ?? []);
  if (original.props.linkedTableId) linkedIds.add(original.props.linkedTableId);
  for (const binding of editor.getBindingsToShape<TLArrowBinding>(original.id, "arrow")) {
    if (binding.props.terminal !== "start") continue;
    const arrow = editor.getShape<TLArrowShape>(binding.fromId);
    const end = arrow && getArrowBindings(editor, arrow).end;
    if (end) linkedIds.add(end.toId);
  }
  const name = original.props.name.toLowerCase();
  const neighbors = editor.getCurrentPageShapes().flatMap((shape) => {
    if (shape.id === original.id) return [];
    let priority: number;
    if (shape.type === "sql-text-area") {
      const props = (shape as SQLTextAreaShape).props;
      if (
        !linkedIds.has(shape.id) &&
        !props.upstreamShapeIds?.includes(original.id) &&
        !extractTableNames(props.text).some((table) => table.toLowerCase() === name)
      ) {
        return [];
      }
      priority = 0;
    } else if (shape.type === "chart-shape" || shape.type === "sql-result-table") {
      if (
        !linkedIds.has(shape.id) &&
        (!("sourceShapeId" in shape.props) || shape.props.sourceShapeId !== original.id)
      ) {
        return [];
      }
      priority = shape.type === "sql-result-table" ? 2 : 1;
    } else {
      return [];
    }
    const bounds = editor.getShapePageBounds(shape);
    if (!bounds) return [];
    const distance = (bounds.center.x - center.x) ** 2 + (bounds.center.y - center.y) ** 2;
    return [{ id: shape.id, priority, distance }];
  });
  neighbors.sort((a, b) => a.priority - b.priority || a.distance - b.distance);
  return neighbors[0]?.id;
}

export async function extractSQLBizOperation(
  editor: Editor,
  shapeId: TLShapeId,
  stepPath: readonly number[],
  expectedSQL: string,
  data: Pick<LocalServerContextType, "runRemoteQuery">
) {
  if (isSQLBizExtracting(editor, shapeId)) throw new Error("This query is already being extracted.");
  const state = extractionState(editor);
  state.set(new Set([...state.get(), shapeId]));
  try {
    const initial = getSQLBizExtractionPlan(editor, shapeId, stepPath);
    if (!initial.enabled) throw new Error(initial.reason);
    if (initial.original.props.text !== expectedSQL)
      throw new Error("The query changed. Reopen the operation before extracting it.");
    if (!initial.needsSchema) return applySQLBizExtraction(editor, initial);
    const pageId = editor.getCurrentPageId();
    const sourceSQL = `SELECT * FROM ${quoteIdentifier(initial.source.props.name)}`;
    const compile = (sql: string) => {
      const dag = walkSQLDag(editor, sql, shapeId, { skipBigQueryKnobValues: true });
      if (!dag.ok) throw new Error(dag.error.message);
      if (hasBigQueryDependency(dag.plan.orderedDependencies)) {
        throw new Error("The query now reads from BigQuery. Try extracting again to use the saved schema.");
      }
      return { ...dag.plan, sql: buildRemoteSQLFromDag(sql, dag.plan.orderedDependencies, editor, shapeId) };
    };
    const sourceRun = compile(sourceSQL);
    const outputRun = compile(expectedSQL);
    const assertUnchanged = () => {
      const latest = getSQLBizExtractionPlan(editor, shapeId, stepPath);
      if (!latest.enabled) throw new Error(latest.reason);
      if (
        editor.getCurrentPageId() !== pageId ||
        latest.original.props.text !== expectedSQL ||
        latest.source.id !== initial.source.id ||
        latest.upstreamName !== initial.upstreamName ||
        compile(sourceSQL).sql !== sourceRun.sql ||
        compile(expectedSQL).sql !== outputRun.sql
      ) {
        throw new Error("The query or its inputs changed while running. Nothing was extracted; try again.");
      }
    };
    const run = async (sql: string, execution: typeof sourceRun.executionState) =>
      data.runRemoteQuery({
        sql,
        sourceName: execution.sourceName,
        sourceType: execution.sourceType,
        sourceNative: execution.sourceNativePreview,
        shapeId: createShapeId(),
        transient: true,
        includeSampleRows: false,
      });
    // Run the actual upstream SQL and its dependencies without replacing any saved results.
    const sourceResult = await run(sourceRun.sql, sourceRun.executionState);
    assertUnchanged();
    const schemas = { sourceColumns: sourceResult.schema, outputColumns: null };
    const checked = getSQLBizExtractionPlan(editor, shapeId, stepPath, schemas);
    if (!checked.enabled) throw new Error(checked.reason);
    if (checked.needsSchema) throw new Error("The upstream query did not return a schema.");
    const upstream: SQLTextAreaShape = {
      ...checked.original,
      id: createShapeId(),
      props: { ...checked.original.props, name: checked.upstreamName, text: checked.upstreamSQL },
    };
    // Execute the proposed pipeline before creating shapes or reconnecting arrows.
    const rewrittenSQL = buildRemoteSQLFromDag(
      checked.outputSQL,
      [...outputRun.orderedDependencies, upstream],
      editor,
      shapeId
    );
    const outputResult = await run(rewrittenSQL, outputRun.executionState);
    assertUnchanged();
    const plan = getSQLBizExtractionPlan(editor, shapeId, stepPath, {
      sourceColumns: sourceResult.schema,
      outputColumns: outputResult.schema,
    });
    if (!plan.enabled) throw new Error(plan.reason);
    if (plan.needsSchema) throw new Error("The query did not return a schema.");
    return applySQLBizExtraction(editor, plan);
  } finally {
    const running = new Set(state.get());
    running.delete(shapeId);
    state.set(running);
  }
}

function applySQLBizExtraction(
  editor: Editor,
  plan: Extract<CanvasExtractionPlan, { enabled: true; needsSchema: false }>
) {
  const { original } = plan;
  const bounds = editor.getShapePageBounds(original);
  if (!bounds) throw new Error("The query cannot be positioned on the canvas.");
  const upstreamId = createShapeId();
  const downstream = plan.direction === "downstream";
  const extractedSize = getAutoExpandedSQLShapeSize(downstream ? plan.outputSQL : plan.upstreamSQL);
  const rotation = downstream ? editor.getShapePageTransform(original).rotation() : 0;
  const cos = Math.abs(Math.cos(rotation));
  const sin = Math.abs(Math.sin(rotation));
  const pageSize = {
    w: cos * extractedSize.w + sin * extractedSize.h,
    h: sin * extractedSize.w + cos * extractedSize.h,
  };
  const target = getAdjacentPlacement(
    editor,
    original,
    pageSize,
    downstream ? getDownstreamTarget(editor, original, bounds.center) : plan.source.id,
    downstream ? "RIGHT" : "LEFT"
  );
  const mark = editor.markHistoryStoppingPoint("extract-query-operation");
  const bizMode = isBizMode(editor, original.id);
  try {
    editor.run(() => {
      // The existing output id/name and result metadata stay with the final stage.
      // Charts, result tables, Lens widgets, and downstream SQL keep their references.
      editor.createShape<SQLTextAreaShape>({
        id: upstreamId,
        type: "sql-text-area",
        parentId: downstream ? original.parentId : editor.getCurrentPageId(),
        x: downstream ? original.x : target.x,
        y: downstream ? original.y : target.y,
        rotation: downstream ? original.rotation : 0,
        opacity: downstream ? original.opacity : undefined,
        meta: { autoPlacement: false },
        props: {
          name: plan.upstreamName,
          text: plan.upstreamSQL,
          ...(downstream ? { w: original.props.w, h: original.props.h } : extractedSize),
          isManuallyResized: true,
          isDirty: true,
          showTable: false,
          outputSchema: plan.upstreamSchema,
        },
      });
      const upstream = editor.getShape<SQLTextAreaShape>(upstreamId);
      if (!upstream) throw new Error("The extracted query could not be created.");
      const outputProps = { text: plan.outputSQL, isManuallyResized: true };
      if (downstream) {
        const center = editor.getPointInParentSpace(original, {
          x: target.x + pageSize.w / 2,
          y: target.y + pageSize.h / 2,
        });
        const localCos = Math.cos(original.rotation);
        const localSin = Math.sin(original.rotation);
        editor.updateShapes<SQLTextAreaShape>([
          {
            id: original.id,
            type: "sql-text-area",
            x: center.x - (localCos * extractedSize.w - localSin * extractedSize.h) / 2,
            y: center.y - (localSin * extractedSize.w + localCos * extractedSize.h) / 2,
            index: upstream.index,
            props: { ...outputProps, ...extractedSize },
          },
          { id: upstreamId, type: "sql-text-area", index: original.index },
        ]);
      } else {
        editor.updateShape<SQLTextAreaShape>({ id: original.id, type: "sql-text-area", props: outputProps });
      }
      for (const [id, sql] of [
        [upstreamId, plan.upstreamSQL],
        [original.id, plan.outputSQL],
      ] as const) {
        const { immediateUpstreamIds } = getOrderedDependenciesForSQL(editor, sql);
        setShapeUpstreamConnections(editor, id, [
          ...immediateUpstreamIds,
          ...getSQLKnobs(editor, sql).map((knob) => knob.id),
        ]);
      }
      // The new connection can make an unplaced query eligible for auto placement.
      cancelPendingAutoPlacement(editor, original.id);
    });
  } catch (error) {
    editor.bailToMark(mark);
    throw error;
  }
  setQueryBizMode(editor, upstreamId, bizMode);
  const extracted =
    plan.direction === "upstream"
      ? { id: upstreamId, name: plan.upstreamName }
      : { id: original.id, name: original.props.name };
  editor.select(extracted.id);
  return extracted;
}
