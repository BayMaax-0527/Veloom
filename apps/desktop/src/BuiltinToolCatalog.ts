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
    /^veloom_(?:subagent|spawn_subagent|list_agents|send_agent_message|wait_agent|interrupt_agent|team_|goal_|get_goal|create_goal|update_goal|cross_session|send_to_session|list_sessions|session_search|session_trace|session_send_message)/i.test(
      toolName
    )
  ) {
    return "collab";
  }
  return null;
}

export function detectAutoActivatedSuites(params: {
  text?: string;
  filePaths?: readonly string[];
  hasActiveBrowserTab?: boolean;
}): Set<BuiltinToolSuiteId> {
  const active = new Set<BuiltinToolSuiteId>();
  const allPaths = params.filePaths ?? [];
  for (const p of allPaths) {
    const lower = p.toLowerCase();
    if (lower.endsWith(".pdf")) active.add("pdf");
    if (
      lower.endsWith(".xlsx") ||
      lower.endsWith(".xlsm") ||
      lower.endsWith(".docx") ||
      lower.endsWith(".pptx") ||
      lower.endsWith(".vmap") ||
      lower.endsWith(".csv")
    ) {
      active.add("office");
    }
  }
  if (params.hasActiveBrowserTab) active.add("browser");
  const hay = (params.text ?? "").toLowerCase();
  if (/\bpdf\b|\.pdf\b/.test(hay)) active.add("pdf");
  if (/\b(?:xlsx|excel|docx|word|pptx|powerpoint|chart|spreadsheet|mindmap|vmap)\b/.test(hay))
    active.add("office");
  if (/\b(?:browser|http:\/\/|https:\/\/|website|webpage)\b/.test(hay)) active.add("browser");
  if (/\b(?:subagent|goal|team|parallel|delegate)\b/.test(hay)) active.add("collab");
  return active;
}

export class BuiltinToolCatalog {
  private readonly loadedSuites: Set<BuiltinToolSuiteId>;
  private readonly suiteTools = new Map<BuiltinToolSuiteId, ApiToolDefinition[]>();
  private readonly toolToSuite = new Map<string, BuiltinToolSuiteId>();

  constructor(allTools: readonly ApiToolDefinition[], initialSuites?: Iterable<BuiltinToolSuiteId>) {
    this.loadedSuites = new Set(initialSuites ?? []);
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
    return (this.suiteTools.get(suite) ?? []).map((t) => t.name);
  }

  activateForTool(toolName: string): boolean {
    const suite = this.toolToSuite.get(toolName);
    if (!suite) return false;
    this.loadedSuites.add(suite);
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
    const lines = deferred.map(
      (d) => `- ${d.id} (${this.suiteTools.get(d.id)?.length ?? 0} tools): ${d.summary}`
    );
    return `Additional built-in tool suites are available on demand via \`${LOAD_BUILTIN_TOOLS_NAME}\`:\n${lines.join("\n")}`;
  }
}
