import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { EN_US_MESSAGES } from "../packages/shared/src/i18n/EnUs.js";
import { ZH_CN_MESSAGES } from "../packages/shared/src/i18n/ZhCn.js";
import { extractI18nPlaceholders } from "../packages/shared/src/I18nRuntime.js";
import {
  checkRatchetedContrastFloors,
  checkThemeContrast,
  checkVisualRules,
  loadThemeTokens,
} from "./CheckVisualRules.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function resolveSimpleColor(
  expr: string,
  map: Map<string, string>,
  baseBg: [number, number, number],
  depth = 0
): [number, number, number] {
  if (depth > 16) throw new Error(`Color cycle resolving ${expr}`);
  const s = expr.trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return parseRgb(s);
  const vm = s.match(/^var\(\s*(--[a-zA-Z0-9_-]+)\s*\)$/);
  if (vm) {
    const target = map.get(vm[1]!);
    if (!target) throw new Error(`Undefined token ${vm[1]}`);
    return resolveSimpleColor(target, map, baseBg, depth + 1);
  }
  const cm = s.match(/^color-mix\(\s*in\s+srgb\s*,\s*(.+?)\s+([\d.]+)%\s*,\s*(.+)\s*\)$/i);
  if (cm) {
    const c1 = resolveSimpleColor(cm[1]!, map, baseBg, depth + 1);
    const w1 = Number(cm[2]) / 100;
    const rhs = cm[3]!.trim();
    const c2 = rhs === "transparent" ? baseBg : resolveSimpleColor(rhs, map, baseBg, depth + 1);
    const w2 = 1 - w1;
    return [c1[0] * w1 + c2[0] * w2, c1[1] * w1 + c2[1] * w2, c1[2] * w1 + c2[2] * w2];
  }
  throw new Error(`Unsupported color expression: ${expr}`);
}

function luminance([r, g, b]: [number, number, number]): number {
  const ch = (v: number) => {
    const n = v / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
}

function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const l1 = luminance(a);
  const l2 = luminance(b);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}

function walkCodeFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === "dist" ||
      entry.name === ".git" ||
      entry.name === ".runtime"
    ) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (full.replaceAll("\\", "/").endsWith("/packages/shared/src/i18n")) continue;
      walkCodeFiles(full, out);
    } else if (/\.(ts|tsx|js|jsx|mjs|cjs|json)$/.test(entry.name)) {
      if (full.replaceAll("\\", "/").endsWith("/scripts/Batch6CssAndI18nRegression.test.ts")) continue;
      out.push(full);
    }
  }
  return out;
}

test("R1-P2-31: strict Light/Dark WCAG AA contrast checks (56/56), all Loomi hues, and SkillEmblem icon tiles pass >= 4.5:1", () => {
  const standard = checkThemeContrast(REPO_ROOT);
  assert.equal(standard.length, 50);
  assert.deepEqual(
    standard.filter((c) => !c.pass),
    []
  );

  const strict = checkThemeContrast(REPO_ROOT, { strict: true });
  assert.equal(strict.length, 56);
  const strictFailures = strict.filter((c) => !c.pass);
  assert.deepEqual(strictFailures, []);

  assert.ok(checkRatchetedContrastFloors(REPO_ROOT).every((c) => c.pass));

  const { light, dark } = loadThemeTokens(REPO_ROOT);
  const hues = ["blue", "green", "amber", "red", "purple", "teal"] as const;
  for (const theme of ["light", "dark"] as const) {
    const map = theme === "light" ? light : dark;
    const baseBg: [number, number, number] = theme === "light" ? [255, 255, 255] : [21, 21, 23];

    // SkillEmblem tile foreground (--vl-icon) on --vl-subtle must meet AA >= 4.5:1
    const iconFg = resolveSimpleColor("var(--vl-icon)", map, baseBg);
    const subtleBg = resolveSimpleColor("var(--vl-subtle)", map, baseBg);
    const tileRatio = contrastRatio(iconFg, subtleBg);
    assert.ok(tileRatio >= 4.5, `[${theme}] .vl-skill-icon-tile contrast ${tileRatio}:1 < 4.5:1`);

    // Every Loomi hue ink on its soft badge background and card surface must meet AA >= 4.5:1
    const cardBg = resolveSimpleColor("var(--vl-loomi-card-bg)", map, baseBg);
    for (const hue of hues) {
      const ink = resolveSimpleColor(`var(--vl-loomi-${hue}-ink)`, map, baseBg);
      const soft = resolveSimpleColor(`var(--vl-loomi-${hue}-soft)`, map, baseBg);
      const onCard = contrastRatio(ink, cardBg);
      const onSoft = contrastRatio(ink, soft);
      assert.ok(onCard >= 4.5, `[${theme}] --vl-loomi-${hue}-ink on card ${onCard}:1 < 4.5:1`);
      assert.ok(onSoft >= 4.5, `[${theme}] --vl-loomi-${hue}-ink on soft ${onSoft}:1 < 4.5:1`);
    }
  }

  const pluginCss = readFileSync(join(REPO_ROOT, "packages/ui/src/components/PluginWorkbench.css"), "utf8");
  assert.match(pluginCss, /\.vl-skill-icon-tile\s*\{[^}]*color:\s*var\(--vl-icon\)/s);
  assert.doesNotMatch(pluginCss, /--vl-warn-label/);

  const scopeCss = readFileSync(
    join(REPO_ROOT, "packages/ui/src/components/SettingsLoomiScopeSections.module.css"),
    "utf8"
  );
  assert.doesNotMatch(scopeCss, /--vl-warn-label/);
});

test("R1-P3-12, R4-P3-05, R4-P3-06: CSS cascade layers wrapped and dead CSS rules removed with zero visual rule violations", () => {
  const canonicalLayerRe =
    /@layer\s+tokens\s*,\s*base\s*,\s*vendor\s*,\s*components\s*,\s*themes\s*,\s*overrides\s*;/;
  for (const rel of [
    "packages/ui/src/components/SpaceOrganizerPanel.module.css",
    "packages/ui/src/components/SpaceSelection.module.css",
  ]) {
    const css = readFileSync(join(REPO_ROOT, rel), "utf8");
    assert.match(css, canonicalLayerRe, `${rel} must declare canonical cascade layer order`);
    assert.match(css, /@layer\s+components\s*\{/, `${rel} must wrap rules in @layer components`);
  }

  const unifiedDocStage = readFileSync(
    join(REPO_ROOT, "packages/ui/src/styles/theme/ThemeUnifiedDocStage.css"),
    "utf8"
  );
  assert.doesNotMatch(unifiedDocStage, /\.word-block-idx\b/);
  assert.doesNotMatch(unifiedDocStage, /\.selection-bar\b/);

  const loomiCardsCss = readFileSync(
    join(REPO_ROOT, "packages/ui/src/components/LoomiCards.module.css"),
    "utf8"
  );
  assert.doesNotMatch(loomiCardsCss, /\.tagDanger\b/);
  assert.doesNotMatch(loomiCardsCss, /\.btnSuccessSoft\b/);

  const proactiveCss = readFileSync(
    join(REPO_ROOT, "packages/ui/src/components/ProactiveAgentView.module.css"),
    "utf8"
  );
  for (const deadCls of [
    "panel",
    "body",
    "brief",
    "item",
    "choice",
    "link",
    "decision",
    "option",
    "top",
    "foot",
    "product",
    "actions",
    "titleRow",
  ]) {
    assert.doesNotMatch(
      proactiveCss,
      new RegExp(`\\.${deadCls}\\b`),
      `ProactiveAgentView.module.css should not keep dead class .${deadCls}`
    );
  }

  const authTermCss = readFileSync(
    join(REPO_ROOT, "packages/ui/src/components/SettingsCliAuthTerminal.module.css"),
    "utf8"
  );
  assert.doesNotMatch(authTermCss, /\.loading\b/);

  const loomiExportCss = readFileSync(
    join(REPO_ROOT, "packages/ui/src/components/LoomiExportDialog.module.css"),
    "utf8"
  );
  assert.doesNotMatch(loomiExportCss, /\.backdrop\b/);

  const devWorkbenchPart2Css = readFileSync(
    join(REPO_ROOT, "packages/ui/src/styles/theme/ThemeRightDevWorkbenchPart2.css"),
    "utf8"
  );
  assert.doesNotMatch(devWorkbenchPart2Css, /\.sheet-footer-filter\b/);
  assert.doesNotMatch(devWorkbenchPart2Css, /\.sheet-filter-ico\b/);
  assert.doesNotMatch(devWorkbenchPart2Css, /\.sheet-filter-clear\b/);

  const report = checkVisualRules(REPO_ROOT);
  assert.deepEqual(report.violations, []);
});

test("R1-P2-30: zero stale '对话与输入' or 'Chat & Input' settings path references in i18n dictionaries and SpeechService", () => {
  for (const lang of ["zh", "en"] as const) {
    const dir = join(REPO_ROOT, "packages/shared/src/i18n", lang);
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".ts")) continue;
      const src = readFileSync(join(dir, file), "utf8");
      assert.doesNotMatch(src, /对话与输入/, `Stale '对话与输入' found in ${lang}/${file}`);
      assert.doesNotMatch(src, /Chat & Input/, `Stale 'Chat & Input' found in ${lang}/${file}`);
    }
  }
  const speechSrc = readFileSync(join(REPO_ROOT, "apps/desktop/src/SpeechService.ts"), "utf8");
  assert.doesNotMatch(speechSrc, /对话与输入/);
  assert.doesNotMatch(speechSrc, /Chat & Input/);

  const marketplaceLocalSrc = readFileSync(
    join(REPO_ROOT, "apps/desktop/src/PluginMarketplaceLocalData.ts"),
    "utf8"
  );
  assert.doesNotMatch(marketplaceLocalSrc, /对话与输入/);
  assert.ok(marketplaceLocalSrc.includes("「设置 → 语音输入」"));

  assert.ok(ZH_CN_MESSAGES["mr.dictation.needInstall"].includes("设置 → 语音输入"));
  assert.ok(EN_US_MESSAGES["mr.dictation.needInstall"].includes("Settings → Voice Input"));
  assert.ok(ZH_CN_MESSAGES["palette.act.settingsChat"].includes("对话与执行"));
  assert.ok(EN_US_MESSAGES["palette.act.settingsChat"].includes("Chat & Execution"));
  assert.ok(ZH_CN_MESSAGES["sp.providers.acpDesc"].includes("对话与执行"));
  assert.ok(EN_US_MESSAGES["sp.providers.acpDesc"].includes("Chat & Execution"));
  assert.ok(ZH_CN_MESSAGES["lt.models.noDefaultEngine"].includes("对话与执行"));
  assert.ok(EN_US_MESSAGES["lt.models.noDefaultEngine"].includes("Chat & Execution"));
});

test("R1-P3-08 & R4-P3-06: 100% zh/en i18n parity, dead proxy/orphan keys pruned, and zero unexpected orphan keys remain", () => {
  const zhKeys = Object.keys(ZH_CN_MESSAGES).sort();
  const enKeys = Object.keys(EN_US_MESSAGES).sort();
  assert.deepEqual(zhKeys, enKeys);

  for (const key of zhKeys) {
    const zhPh = [...extractI18nPlaceholders(ZH_CN_MESSAGES[key as keyof typeof ZH_CN_MESSAGES])].sort();
    const enPh = [...extractI18nPlaceholders(EN_US_MESSAGES[key as keyof typeof EN_US_MESSAGES])].sort();
    assert.deepEqual(enPh, zhPh, `Placeholder mismatch for ${key}`);
  }

  const zhKeySet = new Set(zhKeys);
  const removedSamples = [
    "sc.net.proxyHeading",
    "sc.net.proxyToggleLabel",
    "sc.net.proxyTestBtn",
    "sc.data.tabsAria",
    "rt.dialog.coreExportRiskTitle",
    "modelRetry.menuLabel",
    "apt.sidechat.quoteLabel",
    "connector.mail.revokeOAuth",
    "webSearch.settingsTitle",
    "quote.invalid",
    "ah.clearSearch",
    "sf.cat.all",
    "sf.cat.allTitle",
  ];
  for (const key of removedSamples) {
    assert.ok(!zhKeySet.has(key), `Expected dead i18n key ${key} to be removed`);
  }

  const literalSet = new Set<string>();
  const codeFiles = [
    ...walkCodeFiles(join(REPO_ROOT, "apps")),
    ...walkCodeFiles(join(REPO_ROOT, "packages")),
    ...walkCodeFiles(join(REPO_ROOT, "scripts")),
    ...walkCodeFiles(join(REPO_ROOT, "plugins")),
  ];
  for (const file of codeFiles) {
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/(["'`])([a-zA-Z0-9_.-]+)\1/g)) {
      literalSet.add(m[2]!);
    }
  }

  const orphans = zhKeys.filter((k) => !literalSet.has(k));
  assert.deepEqual(orphans, []);
});
