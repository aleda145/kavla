import { Rectangle2d, ShapeUtil, type TLResizeInfo, resizeBox } from "tldraw";
import { getUniqueName } from "../util/getUniqueName";
import { useData } from "../client/useLocalServer";
import { PythonQuery } from "../Python/PythonQuery";
import { SQLQuery } from "../SQLTextArea/SQLQuery";
import { getAutoExpandedSQLShapeSize } from "../SQLTextArea/sqlShapeSize";
import { isPythonShape, type QueryNodeShape } from "./types";
import { queryNodeProps } from "./props";
import { queryNodeMigrations } from "./migrations";
import { initialSQL } from "./defaults";

export class QueryNodeUtil extends ShapeUtil<QueryNodeShape> {
  private updateSourceName: ((payload: { prevName: string; nextName: string }) => void) | null = null;
  static override type = "query-node" as const;
  static override props = queryNodeProps;
  static override migrations = queryNodeMigrations;

  getDefaultProps(): QueryNodeShape["props"] {
    return {
      w: 400,
      h: 300,
      language: "sql",
      text: initialSQL,
      linkedTableId: null,
      error: null,
      isRunning: false,
      query: null,
      name: getUniqueName(this.editor, "query"),
      downstreamShapeIds: null,
      upstreamShapeIds: null,
      stale: false,
      isDirty: false,
      queryStartTime: null,
      showTable: true, // Default to showing the table
      runnerName: null,
      lastRunStats: null,
      outputSchema: null,
      columnStats: null,
      isManuallyResized: false,
    };
  }

  getGeometry(shape: QueryNodeShape) {
    return new Rectangle2d({
      width: shape.props.w,
      height: shape.props.h,
      isFilled: true,
    });
  }

  override onBeforeCreate(next: QueryNodeShape): QueryNodeShape | void {
    if (isPythonShape(next) || next.props.isManuallyResized) return;
    const size = getAutoExpandedSQLShapeSize(next.props.text, next.props);
    if (size.w === next.props.w && size.h === next.props.h) return;
    return { ...next, props: { ...next.props, ...size } };
  }

  override onBeforeUpdate(prev: QueryNodeShape, next: QueryNodeShape): QueryNodeShape | void {
    const prevName = prev.props.name;
    const nextName = next.props.name;

    if (prevName !== nextName) {
      if (this.updateSourceName) {
        this.updateSourceName({ prevName, nextName });
      } else {
        console.error("updateSourceName function not initialized");
      }
    }

    if (
      prev.props.language !== next.props.language ||
      isPythonShape(next) ||
      prev.props.text === next.props.text ||
      next.props.isManuallyResized
    )
      return;
    const size = getAutoExpandedSQLShapeSize(next.props.text, next.props);
    if (size.w === next.props.w && size.h === next.props.h) return;
    return { ...next, props: { ...next.props, ...size } };
  }

  component(shape: QueryNodeShape) {
    this.updateSourceName = useData().updateSourceName;
    return isPythonShape(shape) ? <PythonQuery shape={shape} /> : <SQLQuery shape={shape} />;
  }

  indicator(shape: QueryNodeShape) {
    return <rect width={shape.props.w} height={shape.props.h} rx={12} ry={12} />;
  }

  override onResize(shape: QueryNodeShape, info: TLResizeInfo<QueryNodeShape>) {
    const resized = resizeBox(shape, info, { minWidth: 340, minHeight: 275 });
    return {
      ...resized,
      props: {
        ...resized.props,
        isManuallyResized: true,
      },
    };
  }
}
