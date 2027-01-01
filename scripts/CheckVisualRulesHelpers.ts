import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

export interface VisualRuleViolation {
  file: string;
  rule:
    | "undefined-token"
    | "no-component-dark-selector"
    | "no-hex-literal"
    | "no-color-literal"
    | "no-primitive-color-leak"
    | "font-size-scale"
    | "font-weight-scale"
    | "border-radius-scale"
    | "z-index-scale"
    | "spacing-grid"
    | "legacy-token-alias"
    | "wcag-contrast"
    | "jsx-inline-color-literal"
    | "jsx-svg-color-literal"
    | "jsx-inline-font-size-ceiling"
    | "cascade-layer-order"
    | "token-category-mismatch"
    | "legacy-non-vl-token-ceiling"
    | "ghost-vl-class-ceiling";
  detail: string;
}

export interface ContrastCheckResult {
  theme: "light" | "dark";
  pair: string;
  fg: string;
  bg: string;
  ratio: number;
  minRatio: number;
  pass: boolean;
}

export interface VisualRulesReport {
  scannedCssFiles: number;
  jsxInlineFontSizes: number;
  jsxInlineColorLiterals: number;
  jsxSvgColorLiterals: number;
  legacyNonVlTokens: number;
  ghostVlClasses: number;
  violations: VisualRuleViolation[];
  contrastChecks: ContrastCheckResult[];
}

export const MAX_JSX_INLINE_COLOR_LITERALS = 0;
export const MAX_JSX_INLINE_FONT_SIZES = 0;
export const MAX_LEGACY_NON_VL_TOKENS = 0;
export const MAX_GHOST_VL_CLASSES = 0;

/** Downward-only legacy baseline for CSS Modules pending `@layer components` migration (`R1-P3-12`). */
export const LEGACY_UNLAYERED_MODULE_CSS_FILES: ReadonlySet<string> = new Set();

/** Downward-only legacy per-file baseline for JSX SVG color literal attributes (`R1-P2-31`). */
export const LEGACY_JSX_SVG_COLOR_LITERAL_BUDGET: Readonly<Record<string, number>> = {
  "packages/ui/src/components/ChatAttachments.tsx": 6,
  "packages/ui/src/components/PluginsSkillsDirectory.tsx": 24,
};

export const JSX_SVG_COLOR_ATTRS = new Set([
  "fill",
  "stroke",
  "color",
  "stopColor",
  "floodColor",
  "lightingColor",
]);
export const JSX_HARDCODED_COLOR_RE =
  /^(?:#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?|oklch|oklab|lch|lab|hwb|color)\()/i;

export const LEGACY_NON_VL_TOKENS = new Set([
  "--primary-bg",
  "--primary-bg-hover",
  "--primary-fg",
  "--shadow-sm",
  "--shadow-md",
  "--bg-canvas",
  "--bg-surface",
  "--bg-subtle",
  "--bg-hover",
  "--bg-selected",
  "--ink",
  "--ink-2",
  "--ink-3",
  "--icon",
  "--icon-active",
  "--border",
  "--border-strong",
  "--status-ready",
  "--running-blue",
  "--danger",
  "--danger-soft",
]);

export const JSX_COLOR_STYLE_PROPS = new Set([
  "color",
  "backgroundColor",
  "borderColor",
  "borderTopColor",
  "borderRightColor",
  "borderBottomColor",
  "borderLeftColor",
  "outlineColor",
  "textDecorationColor",
  "accentColor",
  "background",
  "fill",
  "stroke",
]);

export const SPACING_PROPS = new Set([
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "padding-inline",
  "padding-inline-start",
  "padding-inline-end",
  "padding-block",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "margin-inline",
  "margin-inline-start",
  "margin-inline-end",
  "margin-block",
  "gap",
  "row-gap",
  "column-gap",
]);

export const ODD_SPACING_VALUES = new Set(["2.5", "3", "5", "5.5", "7", "9", "11", "13", "15", "17", "19"]);
export const ALLOWED_WEIGHTS = new Set(["400", "500", "600", "inherit"]);

export function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

export function walkFiles(dir: string, exts: Set<string>, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, exts, out);
    else if (exts.has(extname(entry.name))) out.push(full);
  }
  return out;
}

/**
 * Balanced-brace scanner that extracts the direct declaration body of EVERY rule block,
 * including outer rules that contain nested CSS rules (`&:hover { ... }`, `@media { ... }`).
 * String literals are skipped so braces inside `content: "}"` never confuse nesting depth.
 */
export function extractRuleBodies(css: string): string[] {
  const bodies: string[] = [];
  const stack: string[] = [];
  let inQuote: string | null = null;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i]!;
    if (inQuote) {
      if (ch === "\\" && i + 1 < css.length) {
        if (stack.length > 0) stack[stack.length - 1] += ch + css[i + 1]!;
        i++;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      if (stack.length > 0) stack[stack.length - 1] += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      if (stack.length > 0) stack[stack.length - 1] += ch;
      continue;
    }
    if (ch === "{") {
      if (stack.length > 0) {
        // End any pending prelude text before nested block with a separator so declarations stay isolated
        const top = stack[stack.length - 1]!;
        const lastSemi = top.lastIndexOf(";");
        stack[stack.length - 1] = lastSemi >= 0 ? top.slice(0, lastSemi + 1) + "\n" : "";
      }
      stack.push("");
    } else if (ch === "}") {
      const finished = stack.pop();
      if (finished !== undefined && finished.trim().length > 0) {
        bodies.push(finished);
      }
    } else if (stack.length > 0) {
      stack[stack.length - 1] += ch;
    }
  }
  return bodies;
}

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

export function parseColorLiteral(raw: string): Rgba | null {
  const s = raw.trim().toLowerCase();
  if (s === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
  if (hex) {
    const h = hex[1]!;
    if (h.length === 3) {
      return {
        r: parseInt(h[0]! + h[0]!, 16),
        g: parseInt(h[1]! + h[1]!, 16),
        b: parseInt(h[2]! + h[2]!, 16),
        a: 1,
      };
    }
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: 1,
    };
  }
  const rgba = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/);
  if (rgba) {
    return {
      r: Number(rgba[1]),
      g: Number(rgba[2]),
      b: Number(rgba[3]),
      a: rgba[4] !== undefined ? Number(rgba[4]) : 1,
    };
  }
  return null;
}

export function compositeOver(fg: Rgba, bg: Rgba): Rgba {
  const a = fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

function splitTopLevelCommas(str: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of str) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

export function resolveColorValue(
  expr: string,
  tokens: Map<string, string>,
  baseBg: Rgba,
  depth = 0
): Rgba | null {
  if (depth > 16) return null;
  const s = expr.trim();
  const direct = parseColorLiteral(s);
  if (direct) return direct;

  const varMatch = s.match(/^var\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,\s*(.+))?\)$/);
  if (varMatch) {
    const val = tokens.get(varMatch[1]!) ?? varMatch[2];
    return val ? resolveColorValue(val, tokens, baseBg, depth + 1) : null;
  }

  const mixMatch = s.match(/^color-mix\(\s*in\s+srgb\s*,(.+)\)$/i);
  if (mixMatch) {
    const parts = splitTopLevelCommas(mixMatch[1]!);
    if (parts.length !== 2) return null;
    const parsePart = (part: string): { colorExpr: string; pct: number | null } => {
      const m = part.match(/^(.+?)\s+([\d.]+)%$/);
      return m ? { colorExpr: m[1]!.trim(), pct: Number(m[2]) / 100 } : { colorExpr: part.trim(), pct: null };
    };
    const p1 = parsePart(parts[0]!);
    const p2 = parsePart(parts[1]!);
    const c1 = resolveColorValue(p1.colorExpr, tokens, baseBg, depth + 1);
    const c2 = resolveColorValue(p2.colorExpr, tokens, baseBg, depth + 1);
    if (!c1 || !c2) return null;
    const w1 = p1.pct ?? (p2.pct !== null ? 1 - p2.pct : 0.5);
    const w2 = p2.pct ?? 1 - w1;
    const outA = c1.a * w1 + c2.a * w2;
    if (outA <= 0) return { r: 0, g: 0, b: 0, a: 0 };
    return {
      r: (c1.r * c1.a * w1 + c2.r * c2.a * w2) / outA,
      g: (c1.g * c1.a * w1 + c2.g * c2.a * w2) / outA,
      b: (c1.b * c1.a * w1 + c2.b * c2.a * w2) / outA,
      a: outA,
    };
  }
  return null;
}

function relativeLuminance(c: Rgba): number {
  const ch = (v: number) => {
    const n = v / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
}

export function contrastRatio(fg: Rgba, bg: Rgba): number {
  const bgOpaque = bg.a < 1 ? compositeOver(bg, { r: 255, g: 255, b: 255, a: 1 }) : bg;
  const fgOpaque = fg.a < 1 ? compositeOver(fg, bgOpaque) : fg;
  const l1 = relativeLuminance(fgOpaque);
  const l2 = relativeLuminance(bgOpaque);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

export function parseTokenMap(css: string): Map<string, string> {
  const map = new Map<string, string>();
  const clean = stripComments(css);
  const re = /(--[a-zA-Z0-9_-]+)\s*:\s*([^;{}]+);/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) {
    map.set(m[1]!, m[2]!.trim());
  }
  return map;
}

export function loadThemeTokens(repoRoot: string): { light: Map<string, string>; dark: Map<string, string> } {
  const tokDir = join(repoRoot, "packages/ui/src/styles/tokens");
  const primitives = parseTokenMap(readFileSync(join(tokDir, "TokenPrimitives.css"), "utf8"));
  const lightSem = parseTokenMap(readFileSync(join(tokDir, "TokenSemanticLight.css"), "utf8"));
  const darkSem = parseTokenMap(readFileSync(join(tokDir, "TokenSemanticDark.css"), "utf8"));
  const light = new Map([...primitives, ...lightSem]);
  const dark = new Map([...primitives, ...lightSem, ...darkSem]);
  return { light, dark };
}

/**
 * All historical `R1-P2-31` contrast pairs have been promoted to strict >= 4.5:1 WCAG AA.
 * Kept exported as an empty downward-locked list for test/API compatibility.
 */
export const PENDING_AA_CONTRAST_RATCHET_PAIRS: ReadonlyArray<{
  theme: "light" | "dark";
  fg: string;
  bg: string;
  floorRatio: number;
}> = [];
