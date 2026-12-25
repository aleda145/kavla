import { interpolateRgb, rgb } from "d3";
import {
  DefaultColorStyle,
  DefaultColorThemePalette,
  type StyleProp,
  type TLDefaultColorStyle,
  type TLDefaultColorTheme,
  type TLDefaultColorThemeColor,
} from "tldraw";

export type CanvasColor = TLDefaultColorStyle | `#${string}`;

export function isHex(value: unknown): value is `#${string}` {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
}

export function isCanvasColor(value: string): value is CanvasColor {
  return isHex(value) || DefaultColorStyle.values.some((name) => name === value);
}

function customColor(hex: string, theme: TLDefaultColorTheme): TLDefaultColorThemeColor {
  const { r, g, b } = rgb(hex);
  const linear = (channel: number) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  const text = luminance > 0.179 ? "#000" : "#fff";
  const tint = interpolateRgb(theme.background, hex);
  return {
    solid: hex,
    fill: hex,
    semi: tint(0.16),
    pattern: tint(0.8),
    note: { fill: hex, text },
    highlight: { srgb: hex, p3: hex },
    frame: { stroke: hex, fill: tint(0.06), headingStroke: hex, headingFill: hex, text },
  };
}

// Built-in shapes, the next-shape style and the mobile panel all use this exact
// StyleProp as a map key. Keep its identity and the original named-color validator.
export const canvasColorStyle: StyleProp<CanvasColor> = DefaultColorStyle;
canvasColorStyle.validate = (value) => (isHex(value) ? value : DefaultColorStyle.type.validate(value));
canvasColorStyle.validateUsingKnownGoodVersion = (_, value) => canvasColorStyle.validate(value);

// tldraw indexes the theme by the saved style when rendering and exporting.
// Resolve hex keys on demand so dragging the picker doesn't grow a global palette.
function withCustomColors(theme: TLDefaultColorTheme) {
  return new Proxy(theme, {
    get(target, key, receiver) {
      return isHex(key) ? customColor(key, target) : Reflect.get(target, key, receiver);
    },
  });
}

DefaultColorThemePalette.lightMode = withCustomColors(DefaultColorThemePalette.lightMode);
DefaultColorThemePalette.darkMode = withCustomColors(DefaultColorThemePalette.darkMode);
