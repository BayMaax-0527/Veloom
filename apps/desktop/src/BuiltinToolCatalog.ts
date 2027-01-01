import type { ApiToolDefinition } from "@veloom/acp-gateway";

export const LOAD_BUILTIN_TOOLS_NAME = "veloom_load_tools";

export type BuiltinToolSuiteId = "office" | "pdf" | "browser" | "collab";

interface SuiteDescriptor {
  id: BuiltinToolSuiteId;
  label: string;
  summary: string;
}

const SUITE_DESCRIPTORS: readonly SuiteDescriptor[] = [
  {
    id: "office",
    label: "Office",
    summary: "Edit/create Excel (.xlsx), Word (.docx), PowerPoint (.pptx), and charts",
  },
  {
    id: "pdf",
    label: "PDF",
    summary: "Read, annotate, fill forms, merge/split, and watermark PDF documents",
  },
  {
    id: "browser",
    label: "Browser",
    summary: "Operate the built-in right-pane browser (open, snapshot, click, type, extract)",
  },
  {
    id: "collab",
    label: "Collab & Goals",
    summary: "Spawn subagents, coordinate team tasks, cross-session messaging, and persistent goals",
  },
];

export function classifyBuiltinToolSuite(toolName: string): BuiltinToolSuiteId | null {
  if (
    /^veloom_(?:edit|create|write|build|update|inspect|generate)_(?:xlsx|docx|pptx|office|chart|mindmap)/i.test(
      toolName
    ) ||
    /^veloom_document_(?:render|convert|recalculate)$/i.test(toolName)
  ) {
    return "office";
  }
  if (/^veloom_.*pdf/i.test(toolName)) {
    return "pdf";
  }
  if (/^veloom_browser_/i.test(toolName)) {
    return "browser";
  }
  if (
    /^veloom_(?:subagent|spawn_subagent|list_agents|send_agent_message|wait_agent|interrupt_agent|team_|goal_|get_goal|create_goal|update_goal|cross_session|send_to_session|session_list|session_read|session_send_message|send_session_message)/i.test(
      toolName
    )
  ) {
    return "collab";
  }
  return null;
}

export interface BuiltinToolHints {
  replication?: boolean;
  text?: string;
  filePaths?: readonly string[];
  activeCanvasPath?: string | null;
  hasActiveBrowserTab?: boolean;
  persistedSuites?: Set<BuiltinToolSuiteId>;
}

const SUITE_CJK_AND_PHRASE_TRIGGERS: Record<BuiltinToolSuiteId, readonly string[]> = {
  pdf: [
    "acroform",
    "扫描件",
    "水印",
    "页眉",
    "页脚",
    "批注",
    "签章",
    "抽页",
    "合并页",
    "拆分页",
    "填表",
    "审阅合同",
    "合同审阅",
    "合同审查",
    "合同",
  ],
  office: [
    "表格",
    "电子表格",
    "工作表",
    "工作簿",
    "幻灯片",
    "演示文稿",
    "汇报",
    "文档",
    "脑图",
    "思维导图",
    "图表",
    "柱状图",
    "折线图",
    "饼图",
    "漏斗图",
    "瀑布图",
    "甘特图",
    "雷达图",
  ],
  browser: ["浏览器", "网页", "网站", "打开页面", "开网页", "查后台", "登录后台", "抓取网页", "右栏浏览器"],
  collab: ["子代理", "并行", "拆分任务", "持续目标", "长期目标", "跨会话", "多代理", "协同", "分工"],
};

function addSuitesForPath(rawPath: string, active: Set<BuiltinToolSuiteId>): void {
  const lower = rawPath.trim().toLowerCase();
  if (!lower) return;
  if (lower.endsWith(".pdf")) active.add("pdf");
  if (
    lower.endsWith(".xlsx") ||
    lower.endsWith(".xlsm") ||
    lower.endsWith(".xls") ||
    lower.endsWith(".docx") ||
    lower.endsWith(".doc") ||
    lower.endsWith(".pptx") ||
    lower.endsWith(".ppt") ||
    lower.endsWith(".vmap") ||
    lower.endsWith(".vchart") ||
    lower.endsWith(".csv")
  ) {
    active.add("office");
  }
}

export function detectAutoActivatedSuites(params: BuiltinToolHints): Set<BuiltinToolSuiteId> {
  const active = new Set<BuiltinToolSuiteId>(params.persistedSuites ?? []);
  if (params.replication) {
    active.add("collab");
    active.add("office");
  }
  for (const p of params.filePaths ?? []) {
    addSuitesForPath(p, active);
  }
  if (params.activeCanvasPath) {
    addSuitesForPath(params.activeCanvasPath, active);
  }
  if (params.hasActiveBrowserTab) active.add("browser");
  const hay = (params.text ?? "").toLowerCase();
  if (!hay) return active;

  if (/\bpdf\b|\.pdf\b/.test(hay)) active.add("pdf");
  if (
    /\b(?:xlsx|xlsm|xls|excel|docx|doc|word|pptx|ppt|powerpoint|slides?|deck|chart|vchart|spreadsheet|csv|mindmap|vmap)\b/.test(
      hay
    )
  ) {
    active.add("office");
  }
  if (/\b(?:browser|http:\/\/|https:\/\/|website|webpage|playwright)\b/.test(hay)) active.add("browser");
  if (/\b(?:subagent|goal|team|parallel|delegate|cross[-_ ]?session)\b/.test(hay)) active.add("collab");

  for (const suite of ["pdf", "office", "browser", "collab"] as const) {
    if (active.has(suite)) continue;
    if (SUITE_CJK_AND_PHRASE_TRIGGERS[suite].some((term) => hay.includes(term))) {
      active.add(suite);
    }
  }
  return active;
}

export class BuiltinToolCatalog {
  private readonly loadedSuites: Set<BuiltinToolSuiteId>;
  private readonly persistedSuites?: Set<BuiltinToolSuiteId>;
  private readonly suiteTools = new Map<BuiltinToolSuiteId, ApiToolDefinition[]>();
  private readonly toolToSuite = new Map<string, BuiltinToolSuiteId>();

  constructor(
    allTools: readonly ApiToolDefinition[],
    initialSuites?: Iterable<BuiltinToolSuiteId>,
    persistedSuites?: Set<BuiltinToolSuiteId>
  ) {
    this.persistedSuites = persistedSuites;
    this.loadedSuites = new Set(initialSuites ?? []);
    if (this.persistedSuites) {
      for (const s of this.persistedSuites) this.loadedSuites.add(s);
      for (const s of this.loadedSuites) this.persistedSuites.add(s);
    }
    for (const tool of allTools) {
      const suite = classifyBuiltinToolSuite(tool.name);
      if (!suite) continue;
      const list = this.suiteTools.get(suite) ?? [];
      list.push(tool);
      this.suiteTools.set(suite, list);
      this.toolToSuite.set(tool.name, suite);
    }
  }

  isDeferred(toolName: string): boolean {
    const suite = this.toolToSuite.get(toolName);
    if (!suite) return false;
    return !this.loadedSuites.has(suite);
  }

  activateSuite(suite: BuiltinToolSuiteId): string[] {
    if (!this.suiteTools.has(suite)) return [];
    this.loadedSuites.add(suite);
    this.persistedSuites?.add(suite);
    return (this.suiteTools.get(suite) ?? []).map((t) => t.name);
  }

  activateForTool(toolName: string): boolean {
    const suite = this.toolToSuite.get(toolName);
    if (!suite) return false;
    this.loadedSuites.add(suite);
    this.persistedSuites?.add(suite);
    return true;
  }

  getDeferredSuites(): SuiteDescriptor[] {
    return SUITE_DESCRIPTORS.filter(
      (desc) => (this.suiteTools.get(desc.id)?.length ?? 0) > 0 && !this.loadedSuites.has(desc.id)
    );
  }

  buildLoaderToolDefinition(): ApiToolDefinition | null {
    const deferred = this.getDeferredSuites();
    if (deferred.length === 0) return null;
    return {
      name: LOAD_BUILTIN_TOOLS_NAME,
      kind: "other",
      concurrencySafe: true,
      description:
        "Activate deferred built-in tool suites on demand for the current turn before calling them.",
      inputSchema: {
        type: "object",
        properties: {
          suites: {
            type: "array",
            items: {
              type: "string",
              enum: SUITE_DESCRIPTORS.map((d) => d.id),
            },
            description: "Tool suites to load (office, pdf, browser, collab)",
          },
        },
        required: ["suites"],
      },
    };
  }

  buildPromptHint(): string {
    const deferred = this.getDeferredSuites();
    if (deferred.length === 0) return "";
    const lines = deferred.map((d) => {
      const names = (this.suiteTools.get(d.id) ?? []).map((t) => t.name);
      return `- ${d.id} (${names.length} tools: ${names.join(", ")}): ${d.summary}`;
    });
    return `Additional built-in tool suites are available on demand — call \`${LOAD_BUILTIN_TOOLS_NAME}\` first when needed (do not fall back to manual scripting before loading):\n${lines.join("\n")}`;
  }
}

export function createBuiltinToolCatalog(
  allTools: readonly ApiToolDefinition[],
  hints?: BuiltinToolHints
): BuiltinToolCatalog {
  const safeHints = hints ?? {};
  return new BuiltinToolCatalog(allTools, detectAutoActivatedSuites(safeHints), safeHints.persistedSuites);
}
