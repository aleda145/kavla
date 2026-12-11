import type { CSSProperties, ReactElement } from "react";
import { STROKE_SIZES, SVGContainer, useDefaultColorTheme, useUniqueSafeId, type Box, type TLArrowShape } from "tldraw";
import type { ArrowCrossings } from "./arrowCrossings";

type Props = {
  children: ReactElement;
  shape: TLArrowShape;
  marks: ArrowCrossings;
  bounds: Box;
  pageToLocal: string;
  mode: "canvas" | "indicator" | "export";
};

export function ArrowCrossingView({ children, shape, marks, bounds, pageToLocal, mode }: Props) {
  const id = useUniqueSafeId();
  const theme = useDefaultColorTheme();
  const stroke = STROKE_SIZES[shape.props.size] * shape.props.scale;
  const mask = `url(#${id})`;
  const artwork = (
    <>
      <defs>
        <mask id={id} maskUnits="userSpaceOnUse" x={bounds.x} y={bounds.y} width={bounds.w} height={bounds.h}>
          <rect x={bounds.x} y={bounds.y} width={bounds.w} height={bounds.h} fill="white" stroke="none" />
          <g transform={pageToLocal} fill="black" stroke="none">
            {marks.cuts.map((box, i) => (
              <rect key={i} x={box.x} y={box.y} width={box.w} height={box.h} />
            ))}
            {marks.steps.map(({ left, right, y }, i) => (
              <rect key={i} x={left} y={y - stroke * 2} width={right - left} height={stroke * 4} />
            ))}
          </g>
        </mask>
      </defs>
      <g
        transform={pageToLocal}
        fill="none"
        strokeLinejoin="round"
        strokeLinecap="butt"
        stroke={mode === "indicator" ? undefined : theme[shape.props.color].solid}
        strokeWidth={mode === "indicator" ? undefined : stroke}
      >
        {marks.steps.map(({ left, right, y, height }, i) => (
          <path key={i} d={`M ${left - stroke} ${y} H ${left} v ${-height} H ${right} V ${y} h ${stroke}`} />
        ))}
      </g>
    </>
  );

  if (mode === "canvas") {
    return (
      <>
        <div className="kavla-crossing-arrow" style={{ "--kavla-crossing-mask": mask } as CSSProperties}>
          {children}
        </div>
        <SVGContainer>{artwork}</SVGContainer>
      </>
    );
  }

  // tldraw's SVG exporter normalizes the native arrow by its shape scale.
  const scale = mode === "export" ? shape.props.scale : 1;
  return (
    <g transform={`scale(${1 / scale})`}>
      <g mask={mask}>
        <g transform={`scale(${scale})`}>{children}</g>
      </g>
      {artwork}
    </g>
  );
}
