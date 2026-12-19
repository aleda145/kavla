import { pythonLanguage } from "@codemirror/lang-python";
import { defaultHighlightStyle } from "@codemirror/language";
import { highlightCode } from "@lezer/highlight";
import { useMemo, type ReactNode } from "react";
import type { SchemaRegistry } from "../hooks/useSchemaRegistry";
import { StaticQueryCode } from "../SQLTextArea/StaticQueryCode";
import { analyzePython, pythonInputs, pythonLocals, referenceAttributes, referenceClass } from "./references";

interface StaticPythonHighlighterProps {
  shapeId: string;
  registry: SchemaRegistry;
  code: string;
  scrollRef?: (element: HTMLDivElement | null) => void;
  onNavigateTable: (name: string) => void;
}

export function StaticPythonHighlighter({
  code,
  registry,
  shapeId,
  scrollRef,
  onNavigateTable,
}: StaticPythonHighlighterProps) {
  const lines = useMemo(() => {
    const tree = pythonLanguage.parser.parse(code);
    const { references } = analyzePython(code, tree, pythonInputs(registry, shapeId), pythonLocals(registry, shapeId));
    const output: ReactNode[][] = [[]];
    let pos = 0;
    let index = 0;
    highlightCode(
      code,
      tree,
      defaultHighlightStyle,
      (text, classes) => {
        // A single syntax token can cover several canvas references.
        const end = pos + text.length;
        while (pos < end) {
          while (references[index]?.to <= pos) index++;
          const ref = references[index];
          const line = output[output.length - 1];
          if (!ref || ref.from > pos) {
            const to = Math.min(end, ref?.from ?? end);
            line.push(
              <span key={pos} className={classes}>
                {code.slice(pos, to)}
              </span>
            );
            pos = to;
            continue;
          }
          const to = Math.min(end, ref.to);
          const { input, column } = ref;
          line.push(
            <span
              key={pos}
              className={classes + " " + referenceClass(ref)}
              {...referenceAttributes(ref, shapeId)}
              title={
                input.preview || input.variable
                  ? undefined
                  : column
                    ? column.name + " · " + column.type
                    : input.tableName + " · Ctrl/Cmd+click to go to input"
              }
              onMouseDown={(event) => {
                if (input.local || (!event.ctrlKey && !event.metaKey)) return;
                event.preventDefault();
                event.stopPropagation();
                onNavigateTable(input.tableName);
              }}
            >
              {code.slice(pos, to)}
            </span>
          );
          pos = to;
        }
      },
      () => {
        pos++;
        output.push([]);
      }
    );
    return output;
  }, [code, registry, shapeId, onNavigateTable]);
  return <StaticQueryCode lines={lines} scrollRef={scrollRef} />;
}
