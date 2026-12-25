import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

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
export const LEGACY_UNLAYERED_MODULE_CSS_FILES: ReadonlySet<string> = new Set([
  "packages/ui/src/components/SpaceOrganizerPanel.module.css",
  "packages/ui/src/components/SpaceSelection.module.css",
]);

/** Downward-only legacy per-file baseline for JSX SVG color literal attributes (`R1-P2-31`). */
export const LEGACY_JSX_SVG_COLOR_LITERAL_BUDGET: Readonly<Record<string, number>> = {
  "packages/ui/src/components/ChatAttachments.tsx": 6,
  "packages/ui/src/components/PluginsSkillsDirectory.tsx": 31,
};

const JSX_SVG_COLOR_ATTRS = new Set(["fill", "stroke", "color", "stopColor", "floodColor", "lightingColor"]);
const JSX_HARDCODED_COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?|oklch|oklab|lch|lab|hwb|color)\()/i;

const LEGACY_NON_VL_TOKENS = new Set([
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

const JSX_COLOR_STYLE_PROPS = new Set([
  "color",
  "backgroundColor",
  "borderColor",
  "background",
  "fill",
  "stroke",
]);

const SPACING_PROPS = new Set([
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

const ODD_SPACING_VALUES = new Set(["2.5", "3", "5", "5.5", "7", "9", "11", "13", "15", "17", "19"]);
const ALLOWED_WEIGHTS = new Set(["400", "500", "600", "inherit"]);

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function walkFiles(dir: string, exts: Set<string>, out: string[] = []): string[] {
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

function extractRuleBodies(css: string): string[] {
  const bodies: string[] = [];
  const re = /\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css)) !== null) {
    bodies.push(m[1]!);
  }
  return bodies;
}

// ── Color Parsing & WCAG AA Luminance Math ──
interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseColorLiteral(raw: string): Rgba | null {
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

function compositeOver(fg: Rgba, bg: Rgba): Rgba {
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

function resolveColorValue(expr: string, tokens: Map<string, string>, baseBg: Rgba, depth = 0): Rgba | null {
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

function contrastRatio(fg: Rgba, bg: Rgba): number {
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
 * Upward-only non-regression floors for contrast pairs pending semantic token adjustment (`R1-P2-31`).
 * Strict AA mode (`checkThemeContrast(repoRoot, { strict: true })`) evaluates these at >= 4.5:1.
 */
export const PENDING_AA_CONTRAST_RATCHET_PAIRS: ReadonlyArray<{
  theme: "light" | "dark";
  fg: string;
  bg: string;
  floorRatio: number;
}> = [
  { theme: "light", fg: "--vl-warn-label", bg: "--vl-bg", floorRatio: 2.79 },
  { theme: "light", fg: "--vl-warn-label", bg: "--vl-warn-soft", floorRatio: 2.58 },
  { theme: "light", fg: "--vl-loomi-amber-ink", bg: "--vl-loomi-card-bg", floorRatio: 2.79 },
  { theme: "light", fg: "--vl-loomi-amber-ink", bg: "--vl-loomi-amber-soft", floorRatio: 2.58 },
  { theme: "light", fg: "--vl-on-vivid", bg: "--vl-success", floorRatio: 2.28 },
  { theme: "dark", fg: "--vl-on-vivid", bg: "--vl-success", floorRatio: 2.28 },
];

function evaluateContrastPairs(
  light: Map<string, string>,
  dark: Map<string, string>,
  checks: ReadonlyArray<{ theme: "light" | "dark"; fg: string; bg: string; minRatio: number }>
): ContrastCheckResult[] {
  const results: ContrastCheckResult[] = [];
  for (const item of checks) {
    const map = item.theme === "light" ? light : dark;
    const fallbackBg =
      item.theme === "light" ? { r: 255, g: 255, b: 255, a: 1 } : { r: 21, g: 21, b: 23, a: 1 };
    const baseBg = resolveColorValue("var(--vl-bg)", map, fallbackBg) ?? fallbackBg;
    const bgCol = resolveColorValue(`var(${item.bg})`, map, baseBg);
    const bgOpaque = bgCol ? (bgCol.a < 1 ? compositeOver(bgCol, baseBg) : bgCol) : baseBg;
    const fgCol = resolveColorValue(`var(${item.fg})`, map, bgOpaque);
    const ratio = fgCol && bgCol ? Math.round(contrastRatio(fgCol, bgOpaque) * 100) / 100 : 0;
    results.push({
      theme: item.theme,
      pair: `${item.fg} on ${item.bg}`,
      fg: item.fg,
      bg: item.bg,
      ratio,
      minRatio: item.minRatio,
      pass: ratio >= item.minRatio,
    });
  }
  return results;
}

export function checkRatchetedContrastFloors(repoRoot: string): ContrastCheckResult[] {
  const { light, dark } = loadThemeTokens(repoRoot);
  return evaluateContrastPairs(
    light,
    dark,
    PENDING_AA_CONTRAST_RATCHET_PAIRS.map((p) => ({
      theme: p.theme,
      fg: p.fg,
      bg: p.bg,
      minRatio: p.floorRatio,
    }))
  );
}

export function checkThemeContrast(repoRoot: string, options?: { strict?: boolean }): ContrastCheckResult[] {
  const { light, dark } = loadThemeTokens(repoRoot);
  const checks: Array<{ theme: "light" | "dark"; fg: string; bg: string; minRatio: number }> = [
    // Light theme AA checks
    { theme: "light", fg: "--vl-ink", bg: "--vl-bg", minRatio: 4.5 },
    { theme: "light", fg: "--vl-ink", bg: "--vl-side", minRatio: 4.5 },
    { theme: "light", fg: "--vl-ink", bg: "--vl-subtle", minRatio: 4.5 },
    { theme: "light", fg: "--vl-ink", bg: "--vl-modal-canvas", minRatio: 4.5 },
    { theme: "light", fg: "--vl-ink", bg: "--vl-modal-group", minRatio: 4.5 },
    { theme: "light", fg: "--vl-ink", bg: "--vl-code-bg", minRatio: 4.5 },
    { theme: "light", fg: "--vl-ink-2", bg: "--vl-bg", minRatio: 4.5 },
    { theme: "light", fg: "--vl-ink-2", bg: "--vl-side", minRatio: 4.5 },
    { theme: "light", fg: "--vl-ink-2", bg: "--vl-subtle", minRatio: 4.5 },
    { theme: "light", fg: "--vl-primary-fg", bg: "--vl-primary-bg", minRatio: 4.5 },
    { theme: "light", fg: "--vl-on-danger", bg: "--vl-danger", minRatio: 4.5 },
    { theme: "light", fg: "--vl-on-vivid", bg: "--vl-success-ink", minRatio: 4.5 },
    { theme: "light", fg: "--vl-success-ink", bg: "--vl-success-soft", minRatio: 4.5 },
    { theme: "light", fg: "--vl-warning-ink", bg: "--vl-warn-soft", minRatio: 4.5 },
    { theme: "light", fg: "--vl-tooltip-fg", bg: "--vl-tooltip-bg", minRatio: 4.5 },
    { theme: "light", fg: "--vl-on-accent", bg: "--vl-accent", minRatio: 4.5 },
    { theme: "light", fg: "--vl-accent", bg: "--vl-bg", minRatio: 4.5 },
    { theme: "light", fg: "--vl-accent", bg: "--vl-accent-soft", minRatio: 4.5 },
    { theme: "light", fg: "--vl-danger", bg: "--vl-danger-soft", minRatio: 4.5 },
    { theme: "light", fg: "--vl-muted", bg: "--vl-bg", minRatio: 4.5 },
    { theme: "light", fg: "--vl-on-modal-switch", bg: "--vl-modal-switch-on", minRatio: 4.5 },
    { theme: "light", fg: "--vl-danger", bg: "--vl-loomi-card-inset", minRatio: 4.5 },
    { theme: "light", fg: "--vl-success-ink", bg: "--vl-loomi-card-inset", minRatio: 4.5 },
    { theme: "light", fg: "--vl-warning-ink", bg: "--vl-loomi-card-inset", minRatio: 4.5 },
    // Dark theme AA checks
    { theme: "dark", fg: "--vl-ink", bg: "--vl-bg", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-ink", bg: "--vl-side", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-ink", bg: "--vl-layer-1", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-ink", bg: "--vl-layer-2", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-ink", bg: "--vl-modal-canvas", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-ink", bg: "--vl-code-bg", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-ink-2", bg: "--vl-bg", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-ink-2", bg: "--vl-layer-2", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-muted", bg: "--vl-layer-2", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-primary-fg", bg: "--vl-primary-bg", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-on-accent", bg: "--vl-accent", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-accent", bg: "--vl-bg", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-accent", bg: "--vl-accent-soft", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-on-danger", bg: "--vl-danger", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-danger", bg: "--vl-danger-soft", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-success-ink", bg: "--vl-success-soft", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-warning-ink", bg: "--vl-warn-soft", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-warn-label", bg: "--vl-bg", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-warn-label", bg: "--vl-warn-soft", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-loomi-amber-ink", bg: "--vl-loomi-card-bg", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-loomi-amber-ink", bg: "--vl-loomi-amber-soft", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-tooltip-fg", bg: "--vl-tooltip-bg", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-on-modal-switch", bg: "--vl-modal-switch-on", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-danger", bg: "--vl-loomi-card-inset", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-success-ink", bg: "--vl-loomi-card-inset", minRatio: 4.5 },
    { theme: "dark", fg: "--vl-warning-ink", bg: "--vl-loomi-card-inset", minRatio: 4.5 },
  ];

  if (options?.strict) {
    for (const pending of PENDING_AA_CONTRAST_RATCHET_PAIRS) {
      checks.push({ theme: pending.theme, fg: pending.fg, bg: pending.bg, minRatio: 4.5 });
    }
  }

  return evaluateContrastPairs(light, dark, checks);
}

export function auditJsxInlineStyles(
  relPath: string,
  src: string
): {
  fontSizeHits: Array<{ line: number; raw: string }>;
  colorHits: Array<{ line: number; prop: string; raw: string }>;
  svgColorHits: Array<{ line: number; prop: string; raw: string }>;
} {
  const fontSizeHits: Array<{ line: number; raw: string }> = [];
  const colorHits: Array<{ line: number; prop: string; raw: string }> = [];
  const svgColorHits: Array<{ line: number; prop: string; raw: string }> = [];
  if (!relPath.endsWith(".tsx") || relPath.endsWith(".test.tsx")) {
    return { fontSizeHits, colorHits, svgColorHits };
  }
  const sf = ts.createSourceFile(relPath, src, ts.ScriptTarget.ES2023, false, ts.ScriptKind.TSX);
  const visit = (node: ts.Node): void => {
    if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && node.initializer) {
      const attrName = node.name.text;
      if (
        attrName === "style" &&
        ts.isJsxExpression(node.initializer) &&
        node.initializer.expression &&
        ts.isObjectLiteralExpression(node.initializer.expression)
      ) {
        for (const prop of node.initializer.expression.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const propName = ts.isIdentifier(prop.name)
            ? prop.name.text
            : ts.isStringLiteral(prop.name)
              ? prop.name.text
              : "";
          const line = sf.getLineAndCharacterOfPosition(prop.getStart(sf)).line + 1;
          if (propName === "fontSize") {
            if (ts.isNumericLiteral(prop.initializer)) {
              fontSizeHits.push({ line, raw: prop.initializer.text });
            } else if (ts.isStringLiteralLike(prop.initializer)) {
              const v = prop.initializer.text.trim();
              if (!v.startsWith("var(") && !v.endsWith("em") && v !== "inherit" && v !== "0") {
                fontSizeHits.push({ line, raw: v });
              }
            }
          } else if (JSX_COLOR_STYLE_PROPS.has(propName) && ts.isStringLiteralLike(prop.initializer)) {
            const v = prop.initializer.text.trim();
            if (JSX_HARDCODED_COLOR_RE.test(v)) {
              colorHits.push({ line, prop: propName, raw: v });
            }
          }
        }
      } else if (JSX_SVG_COLOR_ATTRS.has(attrName)) {
        let rawVal: string | null = null;
        if (ts.isStringLiteral(node.initializer)) {
          rawVal = node.initializer.text.trim();
        } else if (
          ts.isJsxExpression(node.initializer) &&
          node.initializer.expression &&
          ts.isStringLiteralLike(node.initializer.expression)
        ) {
          rawVal = node.initializer.expression.text.trim();
        }
        if (rawVal && JSX_HARDCODED_COLOR_RE.test(rawVal)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          svgColorHits.push({ line, prop: attrName, raw: rawVal });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { fontSizeHits, colorHits, svgColorHits };
}

function collectJsxGhostVlClasses(
  relPath: string,
  content: string,
  definedVlClasses: ReadonlySet<string>
): string[] {
  const kind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.ES2023, false, kind);
  const hits: string[] = [];
  const checkStr = (raw: string) => {
    for (const tok of raw.split(/\s+/)) {
      if (/^vl-[a-z0-9][a-z0-9-]*$/.test(tok) && !definedVlClasses.has(tok)) {
        hits.push(tok);
      }
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isJsxAttribute(node) && node.name.getText(sf) === "className" && node.initializer) {
      if (ts.isStringLiteral(node.initializer)) {
        checkStr(node.initializer.text);
      } else if (ts.isJsxExpression(node.initializer) && node.initializer.expression) {
        const walkExpr = (expr: ts.Node): void => {
          if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
            checkStr(expr.text);
          } else {
            ts.forEachChild(expr, walkExpr);
          }
        };
        walkExpr(node.initializer.expression);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

export function checkVisualRules(repoRoot: string): VisualRulesReport {
  const uiSrc = join(repoRoot, "packages/ui/src");
  const allCss = walkFiles(uiSrc, new Set([".css"]));
  const allTs = walkFiles(uiSrc, new Set([".ts", ".tsx"]));
  const violations: VisualRuleViolation[] = [];

  // 1. Collect every genuinely defined custom property & global vl-* class across CSS and runtime TS/TSX setters
  const definedVars = new Set<string>();
  const definedVlClasses = new Set<string>();
  for (const file of allCss) {
    const clean = stripComments(readFileSync(file, "utf8"));
    for (const m of clean.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
      definedVars.add(m[1]!);
    }
    if (!file.endsWith(".module.css")) {
      for (const m of clean.matchAll(/\.(vl-[a-z0-9][a-z0-9-]*)/g)) {
        definedVlClasses.add(m[1]!);
      }
    }
  }
  for (const file of allTs) {
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/setProperty\(\s*["'](--[a-zA-Z0-9_-]+)["']/g)) {
      definedVars.add(m[1]!);
    }
    for (const m of src.matchAll(/["'](--[a-zA-Z0-9_-]+)["']\s*:/g)) {
      definedVars.add(m[1]!);
    }
  }

  // 1b. Audit TSX/TS inline var(--...) references + JSX style/SVG color literals & ghost vl-* class ratchets
  let jsxInlineFontSizes = 0;
  let jsxInlineColorLiterals = 0;
  let jsxSvgColorLiterals = 0;
  let ghostVlClasses = 0;
  const ghostClassSamples: string[] = [];
  for (const file of allTs) {
    const rel = relative(repoRoot, file).replaceAll("\\", "/");
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
      const tok = m[1]!;
      if (!definedVars.has(tok)) {
        violations.push({
          file: rel,
          rule: "undefined-token",
          detail: `TS/TSX 引用了未定义的 CSS token: ${tok}`,
        });
      }
    }
    const jsxAudit = auditJsxInlineStyles(rel, src);
    jsxInlineFontSizes += jsxAudit.fontSizeHits.length;
    jsxInlineColorLiterals += jsxAudit.colorHits.length;
    jsxSvgColorLiterals += jsxAudit.svgColorHits.length;
    for (const hit of jsxAudit.colorHits) {
      violations.push({
        file: rel,
        rule: "jsx-inline-color-literal",
        detail: `第 ${hit.line} 行 JSX style.${hit.prop} 禁止裸写色值 "${hit.raw}"，须改用语义 CSS token`,
      });
    }
    const allowedSvgBudget = LEGACY_JSX_SVG_COLOR_LITERAL_BUDGET[rel] ?? 0;
    if (jsxAudit.svgColorHits.length > allowedSvgBudget) {
      for (const hit of jsxAudit.svgColorHits.slice(allowedSvgBudget)) {
        violations.push({
          file: rel,
          rule: "jsx-svg-color-literal",
          detail: `第 ${hit.line} 行 JSX 属性 ${hit.prop}="${hit.raw}" 禁止裸写色值，须改用 currentColor 或语义 CSS token`,
        });
      }
    }
    if (!rel.endsWith(".test.ts") && !rel.endsWith(".test.tsx")) {
      const ghosts = collectJsxGhostVlClasses(rel, src, definedVlClasses);
      ghostVlClasses += ghosts.length;
      for (const g of ghosts) {
        if (ghostClassSamples.length < 10) ghostClassSamples.push(`${rel}:${g}`);
      }
    }
  }

  if (jsxInlineFontSizes > MAX_JSX_INLINE_FONT_SIZES) {
    violations.push({
      file: "packages/ui/src",
      rule: "jsx-inline-font-size-ceiling",
      detail: `JSX 内联硬编码 fontSize 数量（${jsxInlineFontSizes}）超过单向收敛上限（${MAX_JSX_INLINE_FONT_SIZES}），请改用 var(--vl-text-*) 或 CSS Modules`,
    });
  }
  if (ghostVlClasses > MAX_GHOST_VL_CLASSES) {
    violations.push({
      file: "packages/ui/src",
      rule: "ghost-vl-class-ceiling",
      detail: `JSX 中引用未定义全局 vl-* 类名数量（${ghostVlClasses}）超过上限（${MAX_GHOST_VL_CLASSES}），样本: ${ghostClassSamples.join(", ")}`,
    });
  }

  // 2. Audit non-token CSS files (dead ThemeTokens.css whitelist removed)
  const CANONICAL_LAYER_DECL_RE =
    /@layer\s+tokens\s*,\s*base\s*,\s*vendor\s*,\s*components\s*,\s*themes\s*,\s*overrides\s*;/;
  const uiIndexHtml = join(repoRoot, "packages/ui/index.html");
  if (existsSync(uiIndexHtml)) {
    const html = readFileSync(uiIndexHtml, "utf8");
    if (!CANONICAL_LAYER_DECL_RE.test(html)) {
      violations.push({
        file: "packages/ui/index.html",
        rule: "cascade-layer-order",
        detail:
          "packages/ui/index.html <head> 缺少标准层序声明 @layer tokens, base, vendor, components, themes, overrides;",
      });
    }
  }

  let scannedCssFiles = 0;
  let legacyNonVlTokens = 0;
  const legacyTokenSamples: string[] = [];
  for (const file of allCss) {
    const rel = relative(repoRoot, file).replaceAll("\\", "/");
    if (rel.includes("/styles/vendor/") || rel.endsWith("/Theme.css")) {
      const cleanEntry = stripComments(readFileSync(file, "utf8"));
      if (!CANONICAL_LAYER_DECL_RE.test(cleanEntry)) {
        violations.push({
          file: rel,
          rule: "cascade-layer-order",
          detail: "缺少标准层序声明 @layer tokens, base, vendor, components, themes, overrides;",
        });
      }
      continue;
    }
    if (
      rel.includes("/styles/tokens/") ||
      rel.includes("/styles/base/") ||
      rel.endsWith("/ComponentStyles.css") ||
      rel.endsWith("/LoomV2.css")
    ) {
      continue;
    }
    scannedCssFiles++;
    const clean = stripComments(readFileSync(file, "utf8"));

    if (rel.endsWith(".module.css")) {
      const hasAnyLayer = /@layer\b/.test(clean);
      const hasLayerBlock = /@layer\s+(?:tokens|base|vendor|components|themes|overrides)\s*\{/.test(clean);
      if (!hasAnyLayer) {
        if (clean.trim().length > 0 && !LEGACY_UNLAYERED_MODULE_CSS_FILES.has(rel)) {
          violations.push({
            file: rel,
            rule: "cascade-layer-order",
            detail:
              "独立 CSS Module 必须声明规范层序并将规则包裹于 @layer（如 @layer components { ... }），禁止无层样式覆盖级联层",
          });
        }
      } else {
        const trimmed = clean.trimStart();
        if (!CANONICAL_LAYER_DECL_RE.test(trimmed.slice(0, 160)) || !hasLayerBlock) {
          violations.push({
            file: rel,
            rule: "cascade-layer-order",
            detail:
              "独立 CSS Module 使用 @layer 前必须在文件顶部声明 @layer tokens, base, vendor, components, themes, overrides; 并包裹规则于规范层块中",
          });
        }
      }
    }

    if (/\[data-theme\s*=/.test(clean)) {
      violations.push({
        file: rel,
        rule: "no-component-dark-selector",
        detail: "组件样式禁止包含 [data-theme=...] 选择器，暗色差异须沉淀到 styles/tokens/",
      });
    }

    for (const m of clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
      const tok = m[1]!;
      if (!definedVars.has(tok)) {
        violations.push({ file: rel, rule: "undefined-token", detail: `引用了未定义的 token: ${tok}` });
      }
      if (tok.startsWith("--vl-palette-")) {
        violations.push({
          file: rel,
          rule: "no-primitive-color-leak",
          detail: `组件样式禁止直引 Layer 1 原语色值 ${tok}，须使用语义 token`,
        });
      }
      if (tok === "--vl-accent-blue" || tok === "--vl-accent-blue-hover" || tok === "--vl-accent-blue-soft") {
        violations.push({
          file: rel,
          rule: "legacy-token-alias",
          detail: `组件样式应使用去颜色化语义 token（--vl-accent*），禁止使用 ${tok}`,
        });
      }
      if (LEGACY_NON_VL_TOKENS.has(tok)) {
        legacyNonVlTokens += 1;
        if (legacyTokenSamples.length < 10) legacyTokenSamples.push(`${rel}:${tok}`);
      }
    }

    if (/var\(--shadow-(?:sm|md)\)/.test(clean)) {
      violations.push({
        file: rel,
        rule: "legacy-token-alias",
        detail: "请使用 --vl-elevation-soft / --vl-elevation-prominent 替代旧 --shadow-sm/md",
      });
    }

    for (const body of extractRuleBodies(clean)) {
      const declRe = /(?:^|(?<=[;\n]))[ \t]*([a-z-]+)\s*:\s*([^;{}]+)(?:;|$)/g;
      let dm: RegExpExecArray | null;
      while ((dm = declRe.exec(body)) !== null) {
        const prop = dm[1]!;
        const val = dm[2]!.replace(/\s*!important\s*$/, "").trim();
        if (prop.startsWith("--")) continue;

        if (prop === "font-size") {
          if (!val.startsWith("var(") && !val.endsWith("em") && val !== "inherit" && val !== "0") {
            violations.push({
              file: rel,
              rule: "font-size-scale",
              detail: `字号未走整数字阶 token: font-size: ${val}`,
            });
          }
        } else if (prop === "font-weight") {
          if (!ALLOWED_WEIGHTS.has(val) && !val.startsWith("var(")) {
            violations.push({
              file: rel,
              rule: "font-weight-scale",
              detail: `非标准字重（仅允许 400/500/600）: font-weight: ${val}`,
            });
          }
        } else if (prop === "border-radius") {
          const parts = val.split(/\s+/);
          const bad = parts.find((p) => p !== "0" && p !== "50%" && p !== "inherit" && !p.startsWith("var("));
          if (bad) {
            violations.push({
              file: rel,
              rule: "border-radius-scale",
              detail: `圆角未走阶梯 token: border-radius: ${val}`,
            });
          }
        } else if (prop === "z-index") {
          if (val !== "0" && val !== "-1" && val !== "auto" && !val.startsWith("var(--vl-z-")) {
            violations.push({
              file: rel,
              rule: "z-index-scale",
              detail: `z-index 未使用 --vl-z-* 分层 token: z-index: ${val}`,
            });
          }
        } else if (
          SPACING_PROPS.has(prop) &&
          !(val.includes("calc(") && (val.includes("var(") || val.includes("clamp(")))
        ) {
          for (const pm of val.matchAll(/(?<![.\d])(\d+(?:\.\d+)?)px\b/g)) {
            const num = Number(pm[1]!);
            if (ODD_SPACING_VALUES.has(pm[1]!) || (num > 19 && num % 4 !== 0)) {
              violations.push({
                file: rel,
                rule: "spacing-grid",
                detail: `间距偏离 4/8 网格: ${prop}: ${val}`,
              });
              break;
            }
          }
        }

        for (const vm of val.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
          const tok = vm[1]!;
          if (prop === "color" && /-(?:bg|surface|fill|radius|space|shadow|z-)(?:-|$)/.test(tok)) {
            violations.push({
              file: rel,
              rule: "token-category-mismatch",
              detail: `color 属性误用了非文字语义 token ${tok} (${prop}: ${val})`,
            });
          } else if (
            (prop === "background" || prop === "background-color") &&
            /-(?:radius|space|text|weight|leading|z-)(?:-|$)/.test(tok)
          ) {
            violations.push({
              file: rel,
              rule: "token-category-mismatch",
              detail: `${prop} 属性误用了非背景语义 token ${tok} (${prop}: ${val})`,
            });
          } else if (prop === "border-radius" && !tok.includes("radius")) {
            violations.push({
              file: rel,
              rule: "token-category-mismatch",
              detail: `border-radius 属性误用了非圆角语义 token ${tok} (${prop}: ${val})`,
            });
          } else if (prop === "font-size" && !tok.includes("text") && !tok.includes("size")) {
            violations.push({
              file: rel,
              rule: "token-category-mismatch",
              detail: `font-size 属性误用了非字号语义 token ${tok} (${prop}: ${val})`,
            });
          }
        }

        if (!prop.includes("mask")) {
          const noUrl = val.replace(/url\([^)]*\)/g, "");
          const hex = noUrl.match(/#[0-9a-fA-F]{3,8}\b/);
          if (hex) {
            violations.push({
              file: rel,
              rule: "no-hex-literal",
              detail: `组件 CSS 禁止裸写色值 ${hex[0]} (${prop}: ${val})`,
            });
          } else {
            const fnCol = noUrl.match(/\b(?:rgba?|hsla?|oklch|oklab|lch|lab|hwb|color)\([^)]+\)/i);
            if (fnCol) {
              violations.push({
                file: rel,
                rule: "no-color-literal",
                detail: `组件 CSS 禁止裸写函数色值 ${fnCol[0]} (${prop}: ${val})`,
              });
            }
          }
        }
      }
    }
  }

  if (legacyNonVlTokens > MAX_LEGACY_NON_VL_TOKENS) {
    violations.push({
      file: "packages/ui/src",
      rule: "legacy-non-vl-token-ceiling",
      detail: `组件样式引用旧非 --vl-* 别名 token 数量（${legacyNonVlTokens}）超过上限（${MAX_LEGACY_NON_VL_TOKENS}），样本: ${legacyTokenSamples.join(", ")}`,
    });
  }

  // 3. Contrast verification (strict AA pairs + non-regression floors on pending R1-P2-31 pairs)
  const hasTokenDir = existsSync(join(repoRoot, "packages/ui/src/styles/tokens"));
  const contrastChecks = hasTokenDir ? checkThemeContrast(repoRoot) : [];
  for (const c of contrastChecks) {
    if (!c.pass) {
      violations.push({
        file: `packages/ui/src/styles/tokens/${c.theme === "light" ? "TokenSemanticLight.css" : "TokenSemanticDark.css"}`,
        rule: "wcag-contrast",
        detail: `[${c.theme}] ${c.pair} 对比度 ${c.ratio}:1 低于下限 ${c.minRatio}:1`,
      });
    }
  }
  if (hasTokenDir) {
    for (const c of checkRatchetedContrastFloors(repoRoot)) {
      if (!c.pass) {
        violations.push({
          file: `packages/ui/src/styles/tokens/${c.theme === "light" ? "TokenSemanticLight.css" : "TokenSemanticDark.css"}`,
          rule: "wcag-contrast",
          detail: `[${c.theme}] ${c.pair} 对比度 ${c.ratio}:1 跌破棘轮下限 ${c.minRatio}:1`,
        });
      }
    }
  }

  return {
    scannedCssFiles,
    jsxInlineFontSizes,
    jsxInlineColorLiterals,
    jsxSvgColorLiterals,
    legacyNonVlTokens,
    ghostVlClasses,
    violations,
    contrastChecks,
  };
}

const isMainEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const report = checkVisualRules(repoRoot);
  if (report.violations.length > 0) {
    console.error(`Visual Design Rules FAILED: ${report.violations.length} violation(s)`);
    for (const v of report.violations.slice(0, 40)) {
      console.error(`  [${v.rule}] ${v.file}: ${v.detail}`);
    }
    if (report.violations.length > 40) {
      console.error(`  ... and ${report.violations.length - 40} more`);
    }
    process.exitCode = 1;
  } else {
    console.log(
      JSON.stringify({
        status: "ok",
        scannedCssFiles: report.scannedCssFiles,
        contrastChecksPassed: report.contrastChecks.length,
        jsxInlineFontSizes: report.jsxInlineFontSizes,
        jsxInlineColorLiterals: report.jsxInlineColorLiterals,
        legacyNonVlTokens: report.legacyNonVlTokens,
        ghostVlClasses: report.ghostVlClasses,
        violations: 0,
      })
    );
  }
}
