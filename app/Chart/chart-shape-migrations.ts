import { createShapePropsMigrationIds, createShapePropsMigrationSequence } from "tldraw";

const versions = createShapePropsMigrationIds("chart-shape", {
  RemoveAutoArrowIds: 1,
  RemoveEditMode: 2,
  AddYAxisScale: 3,
  AddIsStacked: 4,
  AddLimit: 5,
  RemoveGeneratedWidgetState: 6,
  AddBarAggregation: 7,
  ReplaceAreaWithLine: 8,
  AddMapLayer: 9,
});

export const ChartShapeMigrations = createShapePropsMigrationSequence({
  sequence: [
    {
      id: versions.RemoveAutoArrowIds,
      up(props) {
        delete props.autoArrowIds;
      },
      down(props) {
        props.autoArrowIds = null;
      },
    },
    {
      id: versions.RemoveEditMode,
      up(props) {
        delete props.editMode;
      },
      down(props) {
        props.editMode = true;
      },
    },
    {
      id: versions.AddYAxisScale,
      up(props) {
        props.yAxisScale = "auto";
      },
      down(props) {
        delete props.yAxisScale;
      },
    },
    {
      id: versions.AddIsStacked,
      up(props) {
        props.isStacked = false;
      },
      down(props) {
        delete props.isStacked;
      },
    },
    {
      id: versions.AddLimit,
      up(props) {
        props.limit = null;
      },
      down(props) {
        delete props.limit;
      },
    },
    {
      id: versions.RemoveGeneratedWidgetState,
      up(props) {
        delete props.renderMode;
        delete props.generatedWidget;
      },
      down(props) {
        props.renderMode = "basic";
        props.generatedWidget = null;
      },
    },
    {
      id: versions.AddBarAggregation,
      up(props) {
        props.barAggregation = props.chartType === "bar" ? "first" : "sum";
      },
      down(props) {
        delete props.barAggregation;
      },
    },
    {
      id: versions.ReplaceAreaWithLine,
      up(props) {
        if (props.chartType === "area") props.chartType = "line";
      },
      // Earlier versions already support line charts.
      down() {},
    },
    {
      id: versions.AddMapLayer,
      up(props) {
        // Early map documents used version 8 for mapLayer and still allowed area charts.
        if (props.chartType === "area") props.chartType = "line";
        props.mapLayer ??= props.chartType === "map" ? "points" : "hexagons";
      },
      down(props) {
        delete props.mapLayer;
      },
    },
  ],
});
