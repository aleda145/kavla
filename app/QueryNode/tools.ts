import { BaseBoxShapeTool } from "tldraw";

export class QueryNodeTool extends BaseBoxShapeTool {
  static override id = "query-node";
  static override initial = "idle";
  override shapeType = "query-node";

  override onPointerDown() {
    const { currentPagePoint } = this.editor.inputs;
    this.editor.createShape({
      type: this.shapeType,
      x: currentPagePoint.x - 150, // Half of default width 300
      y: currentPagePoint.y - 150, // Half of default height 300
    });
    this.editor.setCurrentTool("select");
  }
}
