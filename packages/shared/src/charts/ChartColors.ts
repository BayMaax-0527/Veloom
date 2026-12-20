/**
 * Airy Modern 16 Data Visualization Color System (ported from evercalc-next).
 * Host-owned deterministic Oklab perceptual assignment — models never supply raw CSS/hex colors.
 */

export const chartStylePalette = [
  "#518DDC", // Sky Blue
  "#32B090", // Mint Teal
  "#917FD6", // Lavender
  "#DC9D47", // Apricot Gold
  "#DE7473", // Soft Coral
  "#29ACCA", // Lake Cyan
  "#CF77A9", // Rose Pink
  "#60AC6D", // Jade Green
  "#6F87D6", // Cornflower
  "#E2865E", // Peach
  "#3CB6B7", // Glacier Cyan
  "#B780C7", // Lilac
  "#96B15D", // Sprout Green
  "#CFB254", // Lemon Gold
  "#469FD1", // Cerulean
  "#8B97A4", // Mist Gray
] as const;

export const chartDarkStylePalette = [
  "#6EAAF9",
  "#52C9A8",
  "#AD9CF3",
  "#EBAD5C",
  "#F58B88",
  "#48C2E1",
  "#E68DBE",
  "#7AC686",
  "#8AA3F3",
  "#F59A72",
  "#57CCCD",
  "#CD96DE",
  "#A8C472",
  "#DBBF65",
  "#62B9EA",
  "#93A0AF",
] as const;

export const FUNNEL_PALETTE_SLOTS = [0, 14, 5, 10, 1, 12, 2, 8] as const;

export type ChartDataScheme = "light" | "dark";
export type ChartColorRole = "category" | "metric" | "word";

export interface ChartColorOptions {
  role?: ChartColorRole;
  domain?: readonly string[];
  neighbors?: readonly string[];
  avoid?: readonly string[];
}

export const chartPaletteForScheme = (scheme: ChartDataScheme = "light") =>
  scheme === "dark" ? chartDarkStylePalette : chartStylePalette;

export const chartLabelPaint = (scheme: ChartDataScheme) => (scheme === "dark" ? "#EEF2F7" : "#141923");

export const chartStatusColors = {
  light: {
    positive: "#1E9D6E",
    negative: "#D0606B",
    warning: "#D48D35",
    info: "#3A7BD5",
    neutral: "#7C8795",
    total: "#4E5F75",
  },
  dark: {
    positive: "#54C392",
    negative: "#F1818A",
    warning: "#ECA757",
    info: "#63A0F2",
    neutral: "#93A0AF",
    total: "#ABB9CB",
  },
} as const;

const reserved = new Set<string>([
  chartStatusColors.light.positive,
  chartStatusColors.light.negative,
  chartStatusColors.light.warning,
  chartStatusColors.light.info,
  chartStatusColors.light.neutral,
  chartStatusColors.light.total,
]);

export const chartIntensityRamps = {
  light: ["#E7F4FF", "#CFE4F9", "#B4D1F0", "#97BBE4", "#7BA5D8", "#608ECB", "#4474BB", "#2D5DAE"],
  dark: ["#141E2B", "#1A2E44", "#224160", "#2C5880", "#3871A2", "#478DC5", "#5BA9E6", "#74C3FF"],
} as const;

export const chartDeviationRamps = {
  light: ["#C15059", "#D87879", "#EAB5B2", "#E4E8ED", "#A4C9EB", "#5C9DDE", "#3977C8"],
  dark: ["#F28187", "#B66568", "#6C4342", "#25292F", "#385573", "#4F83BD", "#70ADFE"],
} as const;

export const chartContentColors = {
  light: {
    surface: "#FFFFFF",
    ink: "#141923",
    secondary: "#4E5969",
    muted: "#768294",
    faint: "#9FAAB8",
    line: "#E8ECF2",
    subtle: "#F7F9FC",
    track: "#EDF1F7",
    hover: "#F1F5FA",
    accent: "#518DDC",
    borderStrong: "rgba(20, 25, 35, 0.12)",
  },
  dark: {
    surface: "#141821",
    ink: "#EEF2F7",
    secondary: "#B1BAC7",
    muted: "#828D9E",
    faint: "#586375",
    line: "#252B37",
    subtle: "#1B202C",
    track: "#222938",
    hover: "#212836",
    accent: "#6EAAF9",
    borderStrong: "rgba(255, 255, 255, 0.14)",
  },
} as const;

export interface PlotPaint {
  scheme: ChartDataScheme;
  label: string;
  ink: string;
  secondary: string;
  surface: string;
  subtle: string;
  track: string;
  muted: string;
  faint: string;
  grid: string;
  fineGrid: string;
  context: string;
  neutral: string;
  borderStrong: string;
}

export function plotPaint(scheme: ChartDataScheme = "light"): PlotPaint {
  const dark = scheme === "dark";
  const colors = chartContentColors[scheme];
  return {
    scheme,
    label: chartLabelPaint(scheme),
    ink: colors.ink,
    secondary: colors.secondary,
    surface: colors.surface,
    subtle: colors.subtle,
    track: colors.track,
    muted: colors.muted,
    faint: colors.faint,
    grid: colors.line,
    fineGrid: dark ? "#232B3A" : "#E8EDF4",
    context: dark ? "#566173" : "#B5C0CE",
    neutral: dark ? "#252C3B" : "#EDF1F7",
    borderStrong: colors.borderStrong,
  };
}

function rangeIndex(
  value: number,
  [min, max]: readonly [number, number],
  center: number | undefined,
  steps: number
): number {
  let ratio = 0.5;
  if (center === undefined) {
    if (max !== min) ratio = (value - min) / (max - min);
  } else {
    const radius = Math.max(Math.abs(min - center), Math.abs(max - center));
    if (radius) ratio += (value - center) / (2 * radius);
  }
  return Math.round(Math.min(1, Math.max(0, ratio)) * (steps - 1));
}

export function chartColorScale(
  domain: readonly [number, number],
  center?: number,
  scheme: ChartDataScheme = "light"
): { color: (value: number) => string; legend: readonly string[] } {
  const colors = center !== undefined ? chartDeviationRamps[scheme] : chartIntensityRamps[scheme];
  const index = (value: number) => rangeIndex(value, domain, center, colors.length);
  const lo = Math.min(index(domain[0]), index(domain[1]));
  const hi = Math.max(index(domain[0]), index(domain[1]));
  return {
    color: (value: number) => colors[index(value)]!,
    legend: colors.slice(lo, hi + 1),
  };
}

export function mixHex(base: string, target: string, weight: number): string {
  const clamp = (value: number) => Math.max(0, Math.min(255, Math.round(value)));
  const ratio = Math.max(0, Math.min(1, weight));
  const channels = [1, 3, 5].map((start) => {
    const a = Number.parseInt(base.slice(start, start + 2), 16);
    const b = Number.parseInt(target.slice(start, start + 2), 16);
    return clamp(a * (1 - ratio) + b * ratio)
      .toString(16)
      .padStart(2, "0");
  });
  return `#${channels.join("").toUpperCase()}`;
}

export function hexToRgba(hex: string, alpha: number): string {
  const a = Math.round(Math.max(0, Math.min(1, alpha)) * 1000) / 1000;
  if (!/^#[0-9a-fA-F]{6}$/u.test(hex)) return hex;
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  return `rgba(${r},${g},${b},${a})`;
}

export function relativeLuminanceHex(hex: string): number {
  if (!/^#[0-9a-fA-F]{6}$/u.test(hex)) return 0.5;
  const channels = [1, 3, 5].map((s) => {
    const c = Number.parseInt(hex.slice(s, s + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

export function adaptiveCellLabelColor(fillHex: string): string {
  return relativeLuminanceHex(fillHex) > 0.28 ? "#141923" : "#EEF2F7";
}

export function chartTintedSurface(
  color: string,
  scheme: ChartDataScheme = "light",
  depth = 0
): { fill: string; stroke: string; ink: string; secondaryInk: string } {
  const dark = scheme === "dark";
  const surface = dark ? "#141821" : "#FFFFFF";
  const fillWeight = dark ? Math.max(0.16, 0.28 - depth * 0.05) : Math.max(0.12, 0.22 - depth * 0.05);
  const strokeWeight = dark ? 0.44 : 0.42;
  return {
    fill: mixHex(surface, color, fillWeight),
    stroke: mixHex(surface, color, strokeWeight),
    ink: dark ? "#EEF2F7" : "#141923",
    secondaryInk: dark ? "#B1BAC7" : "#4E5969",
  };
}

export function chartSchemeColor(hex: string, scheme: ChartDataScheme = "light"): string {
  if (scheme !== "dark") return hex;
  const upper = hex.toUpperCase();
  const index = (chartStylePalette as readonly string[]).indexOf(upper);
  if (index >= 0) return chartDarkStylePalette[index]!;
  return hex;
}

export function waterfallHatchSegments(
  bars: ReadonlyArray<{
    x0: number;
    x1: number;
    yMin: number;
    yMax: number;
    total?: boolean;
  }>,
  xSpan: number,
  yDomain: readonly [number, number],
  plotW: number,
  plotH: number,
  stepPx = 6
): Array<{ x0: number; x1: number; y0: number; y1: number }> {
  const [yLo, yHi] = yDomain;
  const ySpan = yHi - yLo;
  if (xSpan <= 0 || ySpan <= 0 || plotW <= 8 || plotH <= 8) return [];
  const scaleX = plotW / xSpan;
  const scaleY = plotH / ySpan;
  const insetPx = 1.5;
  const cornerSkip = 3.2;
  const cStep = stepPx * Math.SQRT2;
  const segments: Array<{ x0: number; x1: number; y0: number; y1: number }> = [];
  for (const bar of bars) {
    if (!bar.total) continue;
    const px0 = bar.x0 * scaleX + insetPx;
    const px1 = bar.x1 * scaleX - insetPx;
    const pyTop = (yHi - bar.yMax) * scaleY + insetPx;
    const pyBot = (yHi - bar.yMin) * scaleY - insetPx;
    if (px1 - px0 < 3 || pyBot - pyTop < 3) continue;
    const cMin = px0 + pyTop + cornerSkip;
    const cMax = px1 + pyBot - cornerSkip;
    for (let c = cMin; c <= cMax; c += cStep) {
      const sx = Math.max(px0, c - pyBot);
      const ex = Math.min(px1, c - pyTop);
      if (ex - sx < 0.8) continue;
      const sy = c - sx;
      const ey = c - ex;
      segments.push({
        x0: sx / scaleX,
        x1: ex / scaleX,
        y0: yHi - sy / scaleY,
        y1: yHi - ey / scaleY,
      });
    }
  }
  return segments;
}

export function chartIdentityIndex(identity: string): number {
  let value = 2166136261;
  for (const character of identity.normalize("NFC").trim()) {
    value = Math.imul(value ^ character.codePointAt(0)!, 16777619);
  }
  value = Math.imul(value ^ (value >>> 16), 0x7feb352d);
  value = Math.imul(value ^ (value >>> 15), 0x846ca68b);
  return (value ^ (value >>> 16)) >>> 0;
}

export const CHART_POINT_SHAPES = ["circle", "diamond", "square", "triangle", "hexagon"] as const;
export type ChartPointShape = (typeof CHART_POINT_SHAPES)[number];

export const chartIdentityMarker = (identity: string): ChartPointShape =>
  CHART_POINT_SHAPES[chartIdentityIndex(identity) % CHART_POINT_SHAPES.length]!;

export const chartIdentityLineDash = (identity: string): readonly number[] =>
  [[], [6, 3], [2, 3], [8, 3, 2, 3]][Math.floor(chartIdentityIndex(identity) / 7) % 4]!;

interface Tone {
  hex: string;
  lab: [number, number, number];
}

function tone(hex: string): Tone {
  const [r, g, b] = [1, 3, 5].map((start) => {
    const channel = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return {
    hex,
    lab: [
      0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    ],
  };
}

const catalog = chartStylePalette.map(tone);
const gap = (a: Tone, b: Tone) => Math.hypot(a.lab[0] - b.lab[0], a.lab[1] - b.lab[1], a.lab[2] - b.lab[2]);
const colorDrawSeed = 3920850845;
const contrastStrengths = [1, 0.9, 0.8, 0.67, 0.5, 0.35];

const colorDrawRank = (role: ChartColorRole, key: string, color: string): number => {
  let value = colorDrawSeed ^ 0x811c9dc5;
  for (const character of [role, key, color].join(":")) {
    value = Math.imul(value ^ character.charCodeAt(0), 0x01000193);
  }
  value = Math.imul(value ^ (value >>> 16), 0x7feb352d);
  value = Math.imul(value ^ (value >>> 15), 0x846ca68b);
  return (value ^ (value >>> 16)) >>> 0;
};

function extendTone(index: number): Tone {
  const hue = (index * 137.507764 * Math.PI) / 180;
  const light = 0.675 + ((index * 3) % 7) * 0.008;
  let chroma = 0.105 + (index % 4) * 0.006;
  for (;;) {
    const a = chroma * Math.cos(hue);
    const b = chroma * Math.sin(hue);
    const l = (light + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (light - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (light - 0.0894841775 * a - 1.291485548 * b) ** 3;
    const rgb = [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ];
    if (rgb.every((v) => v >= 0 && v <= 1)) {
      const hex =
        "#" +
        rgb
          .map((v) =>
            Math.round((v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055) * 255)
              .toString(16)
              .padStart(2, "0")
          )
          .join("")
          .toUpperCase();
      return tone(hex);
    }
    chroma *= 0.95;
  }
}

const colorsForRole = (role: ChartColorRole) =>
  catalog.filter((t) => role === "word" || !reserved.has(t.hex));

export function assignChartCategoryColors(
  identities: readonly string[],
  previous: Readonly<Record<string, string>> = {},
  { role = "category", domain = [], neighbors = [], avoid = [] }: ChartColorOptions = {}
): Record<string, string> {
  const normalize = (key: string) => key.normalize("NFC").trim();
  const names = [...new Set([...domain, ...identities].map(normalize))].sort();
  const explicit = new Map(Object.entries(previous).map(([key, value]) => [normalize(key), value]));
  const blocked = new Set([...neighbors, ...avoid].map((color) => color.toUpperCase()));
  const candidates = colorsForRole(role).filter((t) => !blocked.has(t.hex));
  const result: Record<string, string> = Object.create(null);
  const used = new Set<string>();
  const knownNames = [...new Set([...explicit.keys(), ...names])].sort();
  const occupied = new Set(candidates.map((t) => t.hex));

  for (let i = 0; candidates.length < knownNames.length; i++) {
    const next = extendTone(i);
    if (occupied.has(next.hex) || blocked.has(next.hex) || reserved.has(next.hex)) continue;
    occupied.add(next.hex);
    candidates.push(next);
  }

  for (const key of knownNames) {
    const color = explicit.get(key)?.toUpperCase();
    if (color && /^#[0-9A-F]{6}$/u.test(color) && !blocked.has(color) && !used.has(color)) {
      result[key] = color;
      used.add(color);
    }
  }

  if (knownNames.every((key) => Object.hasOwn(result, key))) {
    for (const original of identities) result[original] = result[normalize(original)]!;
    return result;
  }

  const missing = knownNames.filter((key) => !Object.hasOwn(result, key));
  const nearby = neighbors.filter((color) => /^#[0-9A-F]{6}$/iu.test(color)).map(tone);
  const retained = [...used].map(tone);
  const minimumGap = role === "word" ? 0.025 : 0.09;
  const lightnessPenalty = (item: Tone) => Number(role === "metric" && item.lab[0] > 0.785);

  if (missing.length <= catalog.length) {
    const ordered = missing.map((key) =>
      candidates
        .filter((item) => !used.has(item.hex))
        .sort(
          (a, b) =>
            lightnessPenalty(a) - lightnessPenalty(b) ||
            colorDrawRank(role, key, a.hex) - colorDrawRank(role, key, b.hex)
        )
    );
    for (const strength of contrastStrengths) {
      const minimum = minimumGap * strength;
      const eligible = ordered.map((colors) =>
        colors.filter(
          (item) =>
            nearby.every((other) => gap(item, other) >= 0.075 * strength) &&
            retained.every((other) => gap(item, other) >= minimum)
        )
      );
      let attempts = 0;
      const chosen: Tone[] = [];
      const draw = (index: number): boolean => {
        if (index === missing.length) return true;
        if (++attempts > 2048) return false;
        for (const item of eligible[index]!) {
          if (!chosen.every((other) => gap(item, other) >= minimum)) continue;
          chosen.push(item);
          if (draw(index + 1)) return true;
          chosen.pop();
        }
        return false;
      };
      if (!draw(0)) continue;
      missing.forEach((key, index) => {
        result[key] = chosen[index]!.hex;
      });
      for (const original of identities) result[original] = result[normalize(original)]!;
      return result;
    }
  }

  const spread = new Map(candidates.map((candidate) => [candidate.hex, 1]));
  const addContrast = (selected: Tone) => {
    for (const peer of candidates) {
      spread.set(peer.hex, Math.min(spread.get(peer.hex)!, gap(peer, selected)));
    }
  };
  for (const selected of [...neighbors, ...used]) {
    if (/^#[0-9A-F]{6}$/iu.test(selected)) addContrast(tone(selected));
  }
  for (const key of missing) {
    const available = candidates
      .filter((item) => !used.has(item.hex))
      .sort(
        (a, b) =>
          lightnessPenalty(a) - lightnessPenalty(b) ||
          colorDrawRank(role, key, a.hex) - colorDrawRank(role, key, b.hex)
      );
    const strength =
      contrastStrengths.find((factor) =>
        available.some((item) => spread.get(item.hex)! >= minimumGap * factor)
      ) ?? 0;
    const best = available.find((item) => spread.get(item.hex)! >= minimumGap * strength);
    if (!best) continue;
    result[key] = best.hex;
    used.add(best.hex);
    addContrast(best);
  }
  for (const original of identities) result[original] = result[normalize(original)]!;
  return result;
}

export function chartCategoryMarkers(identities: readonly string[]): Record<string, ChartPointShape> {
  const family = CHART_POINT_SHAPES;
  const assigned: Record<string, ChartPointShape> = Object.create(null);
  let available = new Set<ChartPointShape>(family);
  for (const key of [...new Set(identities)].sort()) {
    if (!available.size) available = new Set<ChartPointShape>(family);
    const start = chartIdentityIndex(key) % family.length;
    const chosen = family
      .slice(start)
      .concat(family.slice(0, start))
      .find((marker) => available.has(marker))!;
    assigned[key] = chosen;
    available.delete(chosen);
  }
  return assigned;
}
