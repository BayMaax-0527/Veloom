import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  ALLOWED_WEIGHTS,
  type ContrastCheckResult,
  compositeOver,
  contrastRatio,
  extractRuleBodies,
  JSX_COLOR_STYLE_PROPS,
  JSX_HARDCODED_COLOR_RE,
  JSX_SVG_COLOR_ATTRS,
  LEGACY_JSX_SVG_COLOR_LITERAL_BUDGET,
  LEGACY_NON_VL_TOKENS,
  LEGACY_UNLAYERED_MODULE_CSS_FILES,
  loadThemeTokens,
  MAX_GHOST_VL_CLASSES,
  MAX_JSX_INLINE_FONT_SIZES,
  MAX_LEGACY_NON_VL_TOKENS,
  ODD_SPACING_VALUES,
  PENDING_AA_CONTRAST_RATCHET_PAIRS,
  resolveColorValue,
  SPACING_PROPS,
  stripComments,
  type VisualRulesReport,
  type VisualRuleViolation,
  walkFiles,
} from "./CheckVisualRulesHelpers.js";

export {
  type ContrastCheckResult,
  LEGACY_JSX_SVG_COLOR_LITERAL_BUDGET,
  LEGACY_UNLAYERED_MODULE_CSS_FILES,
  loadThemeTokens,
  MAX_GHOST_VL_CLASSES,
  MAX_JSX_INLINE_COLOR_LITERALS,
  MAX_JSX_INLINE_FONT_SIZES,
  MAX_LEGACY_NON_VL_TOKENS,
  PENDING_AA_CONTRAST_RATCHET_PAIRS,
  parseTokenMap,
  type VisualRulesReport,
  type VisualRuleViolation,
} from "./CheckVisualRulesHelpers.js";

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
    // Promoted from R1-P2-31 ratchet to strict WCAG AA >= 4.5:1
    { theme: "light", fg: "--vl-warn-label", bg: "--vl-bg", minRatio: 4.5 },
    { theme: "light", fg: "--vl-warn-label", bg: "--vl-warn-soft", minRatio: 4.5 },
    { theme: "light", fg: "--vl-loomi-amber-ink", bg: "--vl-loomi-card-bg", minRatio: 4.5 },
    { theme: "light", fg: "--vl-loomi-amber-ink", bg: "--vl-loomi-amber-soft", minRatio: 4.5 },
    { theme: "light", fg: "--vl-on-vivid", bg: "--vl-success", minRatio: 4.5 },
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
    { theme: "dark", fg: "--vl-on-vivid", bg: "--vl-success", minRatio: 4.5 },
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
          } else if (JSX_COLOR_STYLE_PROPS.has(propName)) {
            const inspectColorExpr = (expr: ts.Expression): void => {
              if (ts.isParenthesizedExpression(expr)) {
                inspectColorExpr(expr.expression);
              } else if (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
                inspectColorExpr(expr.expression);
              } else if (ts.isStringLiteralLike(expr)) {
                const v = expr.text.trim();
                if (JSX_HARDCODED_COLOR_RE.test(v)) {
                  const hitLine = sf.getLineAndCharacterOfPosition(expr.getStart(sf)).line + 1;
                  colorHits.push({ line: hitLine, prop: propName, raw: v });
                }
              } else if (ts.isConditionalExpression(expr)) {
                inspectColorExpr(expr.whenTrue);
                inspectColorExpr(expr.whenFalse);
              } else if (ts.isTemplateExpression(expr)) {
                const head = expr.head.text.trim();
                if (JSX_HARDCODED_COLOR_RE.test(head)) {
                  const hitLine = sf.getLineAndCharacterOfPosition(expr.getStart(sf)).line + 1;
                  colorHits.push({ line: hitLine, prop: propName, raw: head });
                }
                for (const span of expr.templateSpans) {
                  inspectColorExpr(span.expression);
                }
              }
            };
            inspectColorExpr(prop.initializer);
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
    if (file.endsWith(".test.ts") || file.endsWith(".test.tsx")) continue;
    const src = stripComments(readFileSync(file, "utf8")).replace(/\/\/.*$/gm, "");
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
