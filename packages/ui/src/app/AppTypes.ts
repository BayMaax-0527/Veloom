import { matterSelectionKey } from "../../../shared/src/MatterAttachment.js";
import { isSensitiveMatter } from "../components/CoreOverview.js";
import { libraryAttachment, matchesLibraryPin } from "../../../shared/src/LibraryAccess.js";
import type { LibraryDocument } from "../../../shared/src/LoomCoreTypes.js";
import type {
  AppPreferences,
  ConversationOrganization,
  CanvasDraftRecord,
  MessageRecord,
  ProjectRecord,
  PromptAttachment,
  ProviderId,
  ProviderInfo,
  TimelineBlock,
  TurnStage,
  UsageInfo,
} from "../../../shared/src/Types.js";
import type { ChatTurnRailItem } from "../components/ChatTurnNavigator.js";
import type { PaletteAction } from "../components/CommandPalette.js";
import type { DocumentAiStatus } from "../components/DocumentAiStatusCapsule.js";
import type { LoomDocCategoryFilter } from "../components/LoomSidebarV2.js";
import type { LoomSubView } from "../components/LoomWorkbenchV2View.js";
import type { PluginsNavView } from "../components/PluginsSidebar.js";
import type { ScheduleSidebarView } from "../components/SchedulesSidebar.js";
import type { SpaceCategory } from "../components/SpaceView.js";
import type { TodoSidebarCategory } from "../components/TodoReviewHubView.js";

export const LOOM_OVERVIEW_PATH = "SUMMARY.md";

export type AppNavTab = "chat" | "todo" | "space" | "loom" | "schedules" | "plugins";

export interface SpaceLocation {
  path: string;
  directory: boolean;
}

export interface PageVisit {
  tab: AppNavTab;
  sessionId: string | null;
  space: SpaceLocation;
  category: SpaceCategory;
  loomId: string | null;
  loomFile: string;
  loomSubView: LoomSubView;
  loomSelectedDocId: string | null;
  loomHighlightedAnchorId?: string | null;
  loomFocusedCoreId?: string | null;
  loomDocReturnTarget?: "list" | "graph";
  loomDocRoleFilter: LoomDocCategoryFilter;
  todoCategory: TodoSidebarCategory;
  todoProposalId?: string | null;
  selectedTodoActionId: string | null;
  scheduleView: ScheduleSidebarView;
  taskId: string | null;
  pluginView: PluginsNavView;
  catalogQuery: string;
}

export interface LiveTurnState {
  providerId: ProviderId;
  startedAt: number;
  stage: TurnStage;
  stageLabel: string;
  blocks: TimelineBlock[];
}

export interface QuickSourceItem {
  label: string;
  text: string;
  reference?: PromptAttachment;
  kind?: "file" | "todo" | "loom";
  actionId?: string;
}

export interface InlineAiTaskState {
  requestId: string;
  filePath: string;
  sessionId: string;
  label: string;
  phase: "running" | "reply";
  dismissed?: boolean;
}

export interface ProjectComposerCache {
  attachments: PromptAttachment[];
  quickAttachments: PromptAttachment[];
  quickSources: QuickSourceItem[];
}

export const NAV_LABEL: Record<AppNavTab, string> = {
  chat: "对话",
  todo: "待办",
  space: "空间",
  loom: "脉络",
  schedules: "定时任务",
  plugins: "插件",
};

export const SPACE_LABEL: Record<SpaceCategory, string> = {
  all: "全部文件",
  markdown: "Markdown 文档",
  mindmap: "思维导图",
  office: "PDF / Word / PPT",
  spreadsheet: "表格与数据",
  media: "图片与视频",
  other: "其他文件",
};

export const FALLBACK_PROVIDER_LABELS: Record<string, string> = {
  antigravity: "Antigravity",
  codex: "Codex",
  claude: "Claude Code",
  qwen: "Qwen Code",
  kimi: "Kimi Code",
  copilot: "GitHub Copilot CLI",
  opencode: "OpenCode",
};

export const DEFAULT_ORG: ConversationOrganization = {
  grouped: true,
  order: "updated",
  archive: "hide",
  groups: [],
};

export const DEFAULT_SPACE_CATEGORY_COUNTS: Record<SpaceCategory, number> = {
  all: 0,
  markdown: 0,
  mindmap: 0,
  office: 0,
  spreadsheet: 0,
  media: 0,
  other: 0,
};

export const DEFAULT_PREFERENCES: AppPreferences = {
  theme: "system",
  contentFontSize: 14,
  codeFontSize: 12,
  enterKeyMode: "enter",
  defaultProviderId: null,
  defaultModelId: null,
  defaultThoughtLevel: null,
  closeBehavior: "tray",
  openAtLogin: false,
  notifications: {
    chatCompletedInBackground: true,
    scheduleCompleted: true,
    permissionNeededInBackground: true,
    todoDueReminder: true,
    loomDecisionReady: true,
  },
  cliOverrides: {},
  hiddenCliProviders: [],
  cliInstallDir: null,
  agent: {
    customInstructions: "",
    autoCompactEnabled: true,
    autoCompactThresholdPercent: 80,
    autoCompactKeepRecentMessages: 6,
    maxToolRounds: 12,
    postChatAutoDistill: true,
    loomAutoCycleEnabled: true,
    defaultTodoDomain: "work",
  },
  runtimeEnv: {
    customVars: {},
    extraPathDirs: [],
  },
  autoBackup: {
    enabled: false,
    intervalDays: 7,
    maxCopies: 5,
    lastBackupAt: null,
  },
  budget: {
    dailyLimitUsd: null,
    monthlyLimitUsd: null,
    pauseBackgroundOnLimit: false,
  },
};

/** Drafts retain an ID only. Revoked titles and old raw references cannot survive an overview refresh. */
export function syncMatterReferences(
  list: PromptAttachment[],
  documents: readonly import("../../../shared/src/LoomCoreTypes.js").CoreDocument[]
) {
  if (!list.some((a) => a.kind === "loom_note")) return list;
  let changed = false;
  const next = list.flatMap((a) => {
    if (a.kind !== "loom_note") return [a];
    const doc = documents.find((d) => "loom2:" + d.id === a.id && d.status === "current");
    if (!doc || (a.brief && a.brief.revision !== doc.revision)) {
      changed = true;
      return [];
    }
    if (doc.id.startsWith("doc:") || a.library) {
      changed = true;
      if (!("paragraphs" in doc) || a.brief || !doc.id.startsWith("doc:")) return [];
      const saved = doc as LibraryDocument;
      if (!matchesLibraryPin(saved, a.library)) return [];
      return [
        libraryAttachment(
          saved,
          saved.paragraphs.find((p) => p.id === a.library?.anchor)
        ),
      ];
    }
    const sourceLabel = isSensitiveMatter(doc) ? "可能含敏感信息" : undefined;
    if (
      a.name === doc.title &&
      a.sourceLabel === sourceLabel &&
      !a.path &&
      !a.relativePath &&
      !a.previewText &&
      !a.resolvedReferenceText &&
      !a.dataBase64
    )
      return [a];
    changed = true;
    return [{ kind: a.kind, id: a.id, name: doc.title, sourceLabel, ...(a.brief && { brief: a.brief }) }];
  });
  return changed ? next : list;
}

export function addReference(list: PromptAttachment[], reference?: PromptAttachment): PromptAttachment[] {
  if (!reference) return list;
  const existingIdx = list.findIndex(
    (a) =>
      a.kind === reference.kind &&
      (reference.kind === "loom_note"
        ? a.id === reference.id &&
          (!a.brief || !reference.brief || matterSelectionKey(a) === matterSelectionKey(reference))
        : a.path === reference.path)
  );
  if (existingIdx === -1) return [...list, reference];
  const next = [...list];
  // A normal citation of the same matter cannot silently strip a staged brief's restrictions.
  if (next[existingIdx].brief && !reference.brief) return list;
  next[existingIdx] = reference;
  return next;
}

export function buildProjectReference(
  activeProject: ProjectRecord | null,
  filePath?: string,
  opts?: { nodeIds?: string[]; promptIntent?: "create" | "edit" }
): PromptAttachment | undefined {
  if (!activeProject || !filePath) return;
  const prefix = activeProject.path.replace(/\/$/, "") + "/";
  if (!filePath.startsWith(prefix)) return;
  const relativePath = filePath.slice(prefix.length);
  if (!relativePath || relativePath.split("/").includes("..")) return;
  return {
    id: "file:" + filePath,
    kind: "file",
    name: relativePath.split("/").pop()!,
    path: filePath,
    relativePath,
    ...(opts?.nodeIds?.length ? { nodeIds: opts.nodeIds } : {}),
    ...(opts?.promptIntent ? { promptIntent: opts.promptIntent } : {}),
  };
}

export function resolveProviderDisplayLabel(
  providers: ProviderInfo[],
  providerId: ProviderId | null | undefined
): string {
  if (!providerId) return "Agent";
  const found = providers.find((p) => p.id === providerId);
  if (found) return found.label;
  return FALLBACK_PROVIDER_LABELS[providerId] ?? providerId.replace(/^api:/, "");
}

export function estimateConversationTokens(messages: MessageRecord[], activeUsage: UsageInfo | null): number {
  if (activeUsage && activeUsage.used > 0) return activeUsage.used;
  let total = 0;
  for (const m of messages) {
    const text = `${m.content || ""}${m.thought || ""}`;
    if (!text) continue;
    const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
    const other = text.length - cjk;
    total += Math.round(cjk * 1.45 + other / 3.8);
  }
  return total;
}

export function buildChatTurnRailItems(
  messages: MessageRecord[],
  activeLiveTurn: LiveTurnState | null
): ChatTurnRailItem[] {
  const cleanPreview = (raw: string, maxLen: number): string =>
    raw
      .replace(/```[\s\S]*?```/g, " [代码] ")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[`*_#>~|]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, maxLen);

  const turns: ChatTurnRailItem[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m.role !== "user") continue;
    const promptText =
      cleanPreview(m.content || "", 120) ||
      (m.attachments && m.attachments.length > 0
        ? `[附件] ${m.attachments.map((a) => a.name).join("、")}`.slice(0, 120)
        : "");
    const responseParts: string[] = [];
    let j = i + 1;
    while (j < messages.length && messages[j].role !== "user") {
      if (messages[j].role === "assistant" && messages[j].content) {
        responseParts.push(messages[j].content);
      }
      j += 1;
    }
    const isTrailingTurn = j >= messages.length;
    if (isTrailingTurn && activeLiveTurn) {
      const liveText = activeLiveTurn.blocks
        .filter((b): b is Extract<TimelineBlock, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join(" ");
      if (liveText) responseParts.push(liveText);
    }
    turns.push({
      turn: turns.length + 1,
      messageId: m.id,
      prompt: promptText,
      response: cleanPreview(responseParts.join(" "), 200),
      streaming: Boolean(isTrailingTurn && activeLiveTurn),
    });
  }
  return turns;
}

export function buildInlineAiStatusMap(
  thisProjectDrafts: CanvasDraftRecord[],
  inlineAiTasksByFile: Record<string, InlineAiTaskState>,
  liveTurns: Record<string, LiveTurnState>
): Record<string, DocumentAiStatus> {
  const out: Record<string, DocumentAiStatus> = {};
  const draftCounts = new Map<string, number>();
  for (const d of thisProjectDrafts) {
    if (!d.filePath) continue;
    draftCounts.set(d.filePath, (draftCounts.get(d.filePath) ?? 0) + 1);
  }
  const allPaths = new Set<string>([...draftCounts.keys(), ...Object.keys(inlineAiTasksByFile)]);
  for (const fp of allPaths) {
    const count = draftCounts.get(fp) ?? 0;
    const task = inlineAiTasksByFile[fp];
    if (count > 0) {
      out[fp] = {
        phase: "ready",
        count,
        sessionId: task?.sessionId,
        label: task?.label,
        requestId: task?.requestId,
      };
    } else if (task && !task.dismissed) {
      const running = task.phase === "running" || Boolean(liveTurns[task.sessionId]);
      out[fp] = {
        phase: running ? "running" : "reply",
        count: 0,
        sessionId: task.sessionId,
        label: task.label,
        requestId: task.requestId,
      };
    }
  }
  return out;
}

export function buildCommandPaletteActions(params: {
  theme: "light" | "dark";
  onNewSession: () => void;
  onSelectTab: (tab: AppNavTab) => void;
  onOpenPluginHome: () => void;
  onOpenUsage: () => void;
  onOpenSettings: () => void;
  onToggleTheme: () => void;
}): PaletteAction[] {
  const { theme, onNewSession, onSelectTab, onOpenPluginHome, onOpenUsage, onOpenSettings, onToggleTheme } =
    params;

  return [
    {
      id: "new-chat",
      label: "新建对话",
      subtitle: "在当前项目中发起新的 AI 会话",
      keywords: "new chat session 对话 新建",
      icon: "new-chat",
      badge: "⌘N",
      onRun: onNewSession,
    },
    {
      id: "open-todo",
      label: "打开待办",
      subtitle: "审阅当前空间的决策建议、预制草稿与人工待办",
      keywords: "todo action decision draft 待办 决策 草稿 审批",
      icon: "todo",
      badge: "⌘2",
      onRun: () => onSelectTab("todo"),
    },
    {
      id: "open-space",
      label: "打开空间",
      subtitle: "管理与全屏编辑 Markdown、思维导图、PDF/Word/PPT",
      keywords: "space files markdown mindmap 空间 文件",
      icon: "space",
      onRun: () => onSelectTab("space"),
    },
    {
      id: "open-loom",
      label: "打开脉络",
      subtitle: "浏览脉络星图、管理自我定位与亲定规则、修订脉络文档",
      keywords: "loom memory starmap rules 脉络 星图 规则 文档",
      icon: "loom",
      onRun: () => onSelectTab("loom"),
    },
    {
      id: "open-schedules",
      label: "打开定时任务",
      subtitle: "配置后台 Cron 自动执行任务与运行历史",
      keywords: "schedule cron task 定时 任务",
      icon: "schedules",
      onRun: () => onSelectTab("schedules"),
    },
    {
      id: "open-plugins",
      label: "打开插件市场",
      subtitle: "浏览 MCP 和官方引擎插件，管理本地插件与技能",
      keywords: "plugin marketplace mcp skill connector 插件 市场 技能",
      icon: "plugins",
      onRun: onOpenPluginHome,
    },
    {
      id: "open-usage",
      label: "查看用量与统计",
      subtitle: "查看所选范围的本地用量账本、模型明细和 CLI 状态",
      keywords: "usage stats tokens cli cost 用量 统计 账本",
      icon: "usage",
      onRun: onOpenUsage,
    },
    {
      id: "open-settings",
      label: "打开设置",
      subtitle: "管理外观、模型引擎、后台权限与用量统计 (⌘,)",
      keywords: "settings config theme 设置 权限 模型",
      icon: "settings",
      onRun: onOpenSettings,
    },
    {
      id: "toggle-theme",
      label: theme === "light" ? "切换到深色炭黑主题" : "切换到浅色极简白主题",
      subtitle: "即时切换工作台配色模式",
      keywords: "theme dark light 主题 深色 浅色",
      icon: "theme",
      onRun: onToggleTheme,
    },
  ];
}
