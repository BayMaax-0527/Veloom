import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CURATED_OPEN_MCP_CATALOG } from "../apps/desktop/src/PluginMarketplaceCuratedData.js";
import { CURATED_DOMESTIC_OFFICIAL_CATALOG } from "../apps/desktop/src/PluginMarketplaceDomesticData.js";
import { CURATED_LOCAL_RUNTIME_CATALOG } from "../apps/desktop/src/PluginMarketplaceLocalData.js";
import { SPACE_INBOX_DIR_NAME } from "../packages/shared/src/SpaceInbox.js";
import {
  HOST_WORKSPACE_READ_TOOL_NAMES,
  HOST_WORKSPACE_TOOL_NAMES,
} from "../packages/workspace-mcp/src/OfficeWriteApproval.js";

export interface ContractParityViolation {
  rule:
    | "acp-prompt-tool-parity"
    | "api-prompt-tool-parity"
    | "host-tool-bridge"
    | "bundled-plugin-icon"
    | "skill-tool-parity"
    | "showcase-integrity";
  subject: string;
  detail: string;
}

export interface ContractParityReport {
  status: "ok" | "failed";
  acpToolsCount: number;
  apiToolsCount: number;
  pluginMcpToolsCount: number;
  bundledPluginsChecked: number;
  showcaseFilesChecked: number;
  violations: ContractParityViolation[];
}

const VELOOM_TOOL_IDENT_RE = /\bveloom_[a-z][a-z0-9_]*\b/g;

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "dist") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function extractStringLiteralsWithToolNames(source: string): Set<string> {
  const found = new Set<string>();
  const withoutXmlTags = source.replace(/<\/?veloom_[a-z0-9_]+(?:\s[^>]*)?>/g, " ");
  for (const match of withoutXmlTags.matchAll(VELOOM_TOOL_IDENT_RE)) {
    const token = match[0]!;
    if (token === "veloom_ui" || token === "veloom_app" || token === "veloom_chart") continue;
    found.add(token);
  }
  return found;
}

function collectRegisteredAcpWorkspaceTools(repoRoot: string): Set<string> {
  const tools = new Set<string>();
  const sources = [
    join(repoRoot, "packages", "workspace-mcp", "src", "Server.ts"),
    join(repoRoot, "packages", "workspace-mcp", "src", "HostToolsRegistration.ts"),
  ];
  for (const file of sources) {
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/server\.registerTool\(\s*["'](veloom_[a-z0-9_]+)["']/g)) {
      tools.add(m[1]!);
    }
  }
  const loomToolsFile = join(repoRoot, "packages", "shared", "src", "LoomTools.ts");
  if (existsSync(loomToolsFile)) {
    const text = readFileSync(loomToolsFile, "utf8");
    for (const m of text.matchAll(/name:\s*["'](veloom_[a-z0-9_]+)["']/g)) {
      tools.add(m[1]!);
    }
  }
  return tools;
}

function collectRegisteredApiTools(repoRoot: string): Set<string> {
  const tools = new Set<string>();
  const desktopFiles = walkFiles(join(repoRoot, "apps", "desktop", "src")).filter(
    (f) => f.endsWith(".ts") && !f.endsWith(".test.ts")
  );
  const sharedLoom = join(repoRoot, "packages", "shared", "src", "LoomTools.ts");
  for (const file of [...desktopFiles, sharedLoom]) {
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(
      /(?:name\s*:\s*|TOOL_NAME\s*=\s*|TOOLS_NAME\s*=\s*)["'](veloom_[a-z0-9_]+)["']/g
    )) {
      tools.add(m[1]!);
    }
    for (const m of text.matchAll(/(?:export\s+)?const\s+[A-Z0-9_]+\s*=\s*["'](veloom_[a-z0-9_]+)["']/g)) {
      tools.add(m[1]!);
    }
  }
  return tools;
}

function collectBundledPluginMcpTools(repoRoot: string, violations: ContractParityViolation[]): Set<string> {
  const tools = new Set<string>();
  const pluginFiles = walkFiles(join(repoRoot, "plugins"));
  for (const file of pluginFiles) {
    if (file.endsWith("plugin.json")) {
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as {
          mcpServers?: Array<{ lazyToolDefs?: Array<{ name?: string }> }>;
        };
        for (const srv of parsed.mcpServers ?? []) {
          for (const def of srv.lazyToolDefs ?? []) {
            if (typeof def.name === "string" && def.name.startsWith("veloom_")) {
              tools.add(def.name);
            }
          }
        }
      } catch (err) {
        violations.push({
          rule: "bundled-plugin-icon",
          subject: relative(repoRoot, file),
          detail: `Malformed bundled plugin manifest JSON: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    } else if (file.endsWith(".mjs") || file.endsWith(".ts")) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/name:\s*["'](veloom_[a-z0-9_]+)["']/g)) {
        tools.add(m[1]!);
      }
    }
  }
  return tools;
}

function collectBundledPluginIds(
  repoRoot: string,
  violations: ContractParityViolation[]
): Array<{ id: string; relPath: string }> {
  const out: Array<{ id: string; relPath: string }> = [];
  for (const file of walkFiles(join(repoRoot, "plugins"))) {
    if (!file.endsWith("plugin.json")) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { id?: unknown };
      if (typeof parsed.id === "string" && parsed.id.trim()) {
        out.push({ id: parsed.id.trim(), relPath: relative(repoRoot, file) });
      }
    } catch (err) {
      violations.push({
        rule: "bundled-plugin-icon",
        subject: relative(repoRoot, file),
        detail: `Malformed bundled plugin manifest JSON: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  return out;
}

function collectBuiltinBrandingPluginIds(repoRoot: string): Set<string> {
  const ids = new Set<string>();
  const presPath = join(repoRoot, "packages", "ui", "src", "components", "PluginPresentation.ts");
  const sharedOffice = join(repoRoot, "packages", "shared", "src", "OfficeConnectorTypes.ts");
  const sharedMarket = join(repoRoot, "packages", "shared", "src", "PluginMarketplaceTypes.ts");
  const constToId = new Map<string, string>();
  for (const f of [sharedOffice, sharedMarket]) {
    if (!existsSync(f)) continue;
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(/export\s+const\s+([A-Z0-9_]+PLUGIN_ID)\s*=\s*["']([^"']+)["']/g)) {
      constToId.set(m[1]!, m[2]!);
    }
  }
  if (existsSync(presPath)) {
    const text = readFileSync(presPath, "utf8");
    const blockMatch = /const\s+BUILTIN_PLUGIN_BRANDING[\s\S]*?=\s*\{([\s\S]*?)\n\};/.exec(text);
    const body = blockMatch?.[1] ?? "";
    for (const m of body.matchAll(/\[([A-Z0-9_]+PLUGIN_ID)\]\s*:/g)) {
      const resolved = constToId.get(m[1]!);
      if (resolved) ids.add(resolved);
    }
    for (const m of body.matchAll(/["']([a-z0-9._-]+)["']\s*:\s*\{/g)) {
      ids.add(m[1]!);
    }
  }
  return ids;
}

function collectCuratedCatalogLogoPluginIds(): Set<string> {
  const ids = new Set<string>();
  const all = [
    ...CURATED_LOCAL_RUNTIME_CATALOG,
    ...CURATED_OPEN_MCP_CATALOG,
    ...CURATED_DOMESTIC_OFFICIAL_CATALOG,
  ];
  for (const item of all) {
    if (!item.logoUrl?.trim()) continue;
    const spec = item.installSpec;
    if ("pluginId" in spec && typeof spec.pluginId === "string" && spec.pluginId.trim()) {
      ids.add(spec.pluginId.trim());
    }
    if (item.installedPluginId?.trim()) {
      ids.add(item.installedPluginId.trim());
    }
  }
  return ids;
}

const REQUIRED_SHOWCASE_REL_PATHS = [
  "00-从这里开始学习.md",
  "文档/云帆3.0企业版项目验收与复盘报告.docx",
  "表格/云帆2026年度经营与试点数据看板.xlsx",
  "演示/云帆2026复盘与2027路线图汇报.pptx",
  "PDF/云帆3.0企业版产品白皮书与验收签核表.pdf",
  "PDF/历史纸质审批扫描件样例.pdf",
  "PDF/附页-合规与等保说明.pdf",
  "脑图/云帆2027年度战略与发布规划.vmap",
  "图表/季度营收与毛利率趋势.vchart",
  "图表/企业版销售转化漏斗.vchart",
  "图表/Q4净利润增减瀑布图.vchart",
  "交互与素材/新品发布预算试算器.html",
  "交互与素材/季度架构示意图.svg",
  "交互与素材/数据看板预览.png",
  "交互与素材/晨会纪要录音样例.wav",
  "交互与素材/晨会逐字稿.md",
  "数据原件/2026区域月度营收.csv",
  "数据原件/试点客户配置.json",
  "轻代码/BudgetCalc.ts",
  "轻代码/BudgetCalc.test.ts",
  `${SPACE_INBOX_DIR_NAME}/未归档-华南区补录草稿.md`,
];

export function checkContractParity(repoRoot: string): ContractParityReport {
  const violations: ContractParityViolation[] = [];

  const acpTools = collectRegisteredAcpWorkspaceTools(repoRoot);
  const apiTools = collectRegisteredApiTools(repoRoot);
  const pluginMcpTools = collectBundledPluginMcpTools(repoRoot, violations);

  // Rule A: ACP guidance, Loomi kernel & Goal round prompt tool references must exist in ACP workspace-mcp or plugin MCPs
  const acpAvailable = new Set<string>([...acpTools, ...pluginMcpTools]);
  for (const relFile of [
    "apps/desktop/src/WorkbenchGuidance.ts",
    "apps/desktop/src/GoalDriverHelpers.ts",
    "apps/desktop/src/LoomiContext.ts",
  ]) {
    const abs = join(repoRoot, relFile);
    if (!existsSync(abs)) continue;
    const refs = extractStringLiteralsWithToolNames(readFileSync(abs, "utf8"));
    for (const toolName of refs) {
      if (!acpAvailable.has(toolName)) {
        violations.push({
          rule: "acp-prompt-tool-parity",
          subject: `${relFile} -> ${toolName}`,
          detail: `Prompt references "${toolName}" for ACP sessions, but it is not registered in workspace-mcp or bundled plugin MCPs.`,
        });
      }
    }
  }

  // Rule B: API system prompt, workbench kernel, Loomi kernel & Goal round prompt tool references must exist in API tools or plugin MCPs
  const apiAvailable = new Set<string>([...apiTools, ...pluginMcpTools]);
  for (const relFile of [
    "apps/desktop/src/SharedTurn.ts",
    "apps/desktop/src/WorkbenchKernelPrompt.ts",
    "apps/desktop/src/LoomiContext.ts",
    "apps/desktop/src/GoalDriverHelpers.ts",
  ]) {
    const abs = join(repoRoot, relFile);
    if (!existsSync(abs)) continue;
    const refs = extractStringLiteralsWithToolNames(readFileSync(abs, "utf8"));
    for (const toolName of refs) {
      if (!apiAvailable.has(toolName)) {
        violations.push({
          rule: "api-prompt-tool-parity",
          subject: `${relFile} -> ${toolName}`,
          detail: `Prompt references "${toolName}" for API sessions, but it is not registered in API toolset or bundled plugin MCPs.`,
        });
      }
    }
  }

  // Rule C: Every HOST_WORKSPACE_TOOL_NAMES entry must be wired across registration, handler, approval UI, and Plan Mode
  const hostRegSrc = readFileSync(
    join(repoRoot, "packages", "workspace-mcp", "src", "HostToolsRegistration.ts"),
    "utf8"
  );
  const hostHandlerSrc = readFileSync(
    join(repoRoot, "apps", "desktop", "src", "AcpHostWorkspaceTools.ts"),
    "utf8"
  );
  const acpBuiltinLabelsPath = join(repoRoot, "apps", "desktop", "src", "AcpBuiltinToolLabels.ts");
  const acpInteractionsSrc = [
    readFileSync(join(repoRoot, "apps", "desktop", "src", "AcpInteractions.ts"), "utf8"),
    existsSync(acpBuiltinLabelsPath) ? readFileSync(acpBuiltinLabelsPath, "utf8") : "",
  ].join("\n");
  const acpPromptsSrc = readFileSync(join(repoRoot, "apps", "desktop", "src", "MainAcpPrompts.ts"), "utf8");

  for (const toolName of HOST_WORKSPACE_TOOL_NAMES) {
    if (!hostRegSrc.includes(`"${toolName}"`)) {
      violations.push({
        rule: "host-tool-bridge",
        subject: toolName,
        detail: `Declared in HOST_WORKSPACE_TOOL_NAMES but missing from HostToolsRegistration.ts.`,
      });
    }
    if (!acpInteractionsSrc.includes(`"${toolName}"`)) {
      violations.push({
        rule: "host-tool-bridge",
        subject: toolName,
        detail: `Declared in HOST_WORKSPACE_TOOL_NAMES but missing human-friendly label in AcpInteractions.ts.`,
      });
    }
    const handlerRecognizes =
      hostHandlerSrc.includes(`"${toolName}"`) ||
      (toolName === "veloom_read_pdf" && hostHandlerSrc.includes("PDF_READ_TOOL_NAME")) ||
      (toolName === "veloom_edit_pdf" && hostHandlerSrc.includes("PDF_EDIT_TOOL_NAME")) ||
      (toolName === "veloom_present_files" && hostHandlerSrc.includes("PRESENT_FILES_TOOL_NAME")) ||
      (toolName === "veloom_get_goal" && hostHandlerSrc.includes("GET_GOAL_TOOL_NAME")) ||
      (toolName === "veloom_update_goal" && hostHandlerSrc.includes("UPDATE_GOAL_TOOL_NAME"));
    if (!handlerRecognizes) {
      violations.push({
        rule: "host-tool-bridge",
        subject: toolName,
        detail: `Declared in HOST_WORKSPACE_TOOL_NAMES but not dispatched in AcpHostWorkspaceTools.ts.`,
      });
    }
  }
  if (!acpPromptsSrc.includes("...HOST_WORKSPACE_READ_TOOL_NAMES")) {
    for (const readTool of HOST_WORKSPACE_READ_TOOL_NAMES) {
      if (!acpPromptsSrc.includes(`"${readTool}"`)) {
        violations.push({
          rule: "host-tool-bridge",
          subject: readTool,
          detail: `Read-only host tool "${readTool}" must be allowlisted in PLAN_MODE_SAFE_WORKSPACE_MCP_TOOLS.`,
        });
      }
    }
  }

  // Rule D: Every bundled plugin manifest must have a dedicated icon (inline SVG or curated catalog logoUrl)
  const bundledPlugins = collectBundledPluginIds(repoRoot, violations);
  const builtinBrandingIds = collectBuiltinBrandingPluginIds(repoRoot);
  const curatedLogoIds = collectCuratedCatalogLogoPluginIds();
  for (const plugin of bundledPlugins) {
    if (!builtinBrandingIds.has(plugin.id) && !curatedLogoIds.has(plugin.id)) {
      violations.push({
        rule: "bundled-plugin-icon",
        subject: `${plugin.id} (${plugin.relPath})`,
        detail: `Bundled plugin "${plugin.id}" lacks a dedicated icon in BUILTIN_PLUGIN_BRANDING or curated marketplace catalog (would fall back to single-letter badge).`,
      });
    }
  }

  // Rule E: Bundled SKILL.md references to veloom_* tools must resolve to real tools
  const allKnownTools = new Set<string>([...apiTools, ...acpTools, ...pluginMcpTools]);
  for (const file of walkFiles(join(repoRoot, "plugins"))) {
    if (extname(file).toLowerCase() !== ".md") continue;
    const refs = extractStringLiteralsWithToolNames(readFileSync(file, "utf8"));
    for (const toolName of refs) {
      if (!allKnownTools.has(toolName)) {
        violations.push({
          rule: "skill-tool-parity",
          subject: `${relative(repoRoot, file)} -> ${toolName}`,
          detail: `Bundled skill references "${toolName}", which is not registered in API, ACP workspace-mcp, or plugin MCP tools.`,
        });
      }
    }
  }

  // Rule F: Showcase kit completeness (examples/showcase)
  const showcaseRoot = join(repoRoot, "examples", "showcase");
  for (const rel of REQUIRED_SHOWCASE_REL_PATHS) {
    const abs = join(showcaseRoot, rel);
    if (!existsSync(abs) || !statSync(abs).isFile() || statSync(abs).size === 0) {
      violations.push({
        rule: "showcase-integrity",
        subject: `examples/showcase/${rel}`,
        detail: `Required showcase asset is missing or empty. Run "npm run showcase:build" to regenerate.`,
      });
    }
  }

  return {
    status: violations.length === 0 ? "ok" : "failed",
    acpToolsCount: acpTools.size,
    apiToolsCount: apiTools.size,
    pluginMcpToolsCount: pluginMcpTools.size,
    bundledPluginsChecked: bundledPlugins.length,
    showcaseFilesChecked: REQUIRED_SHOWCASE_REL_PATHS.length,
    violations,
  };
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const report = checkContractParity(repoRoot);
  if (report.violations.length > 0) {
    console.error(`Contract Parity Gate FAILED: ${report.violations.length} violation(s)`);
    for (const v of report.violations) {
      console.error(`  [${v.rule}] ${v.subject}: ${v.detail}`);
    }
    process.exit(1);
  }
  console.log(
    JSON.stringify({
      status: report.status,
      acpToolsCount: report.acpToolsCount,
      apiToolsCount: report.apiToolsCount,
      pluginMcpToolsCount: report.pluginMcpToolsCount,
      bundledPluginsChecked: report.bundledPluginsChecked,
      showcaseFilesChecked: report.showcaseFilesChecked,
      violations: 0,
    })
  );
}
