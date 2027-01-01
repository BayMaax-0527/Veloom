import type {
  AppPreferences,
  CanvasDraftRecord,
  ConversationOrganization,
  EnterKeyMode,
  MessageRecord,
  ProjectRecord,
  PromptAttachment,
  ProviderId,
  ProviderInfo,
  TimelineBlock,
  TurnStage,
} from "@veloom/shared";
import { DEFAULT_LOOMI_APPEARANCE } from "@veloom/shared";
import { t, type VeloomLocale } from "@veloom/shared/I18n.js";
import { libraryAttachment, matchesLibraryPin } from "@veloom/shared/LibraryAccess.js";
import type { LibraryDocument } from "@veloom/shared/LoomCoreTypes.js";
import { matterSelectionKey } from "@veloom/shared/MatterAttachment.js";
import { createContext, useContext } from "react";
import type { ChatTurnRailItem } from "../components/ChatTurnNavigator.js";
import type { PaletteAction } from "../components/CommandPalette.js";
import { isSensitiveMatter } from "../components/CoreOverview.js";
import type { DocumentAiStatus } from "../components/DocumentAiStatusCapsule.js";
import type { PluginsNavView } from "../components/PluginsSidebar.js";
import type { ScheduleSidebarView } from "../components/SchedulesView.js";
import {
  buildBoundedFileAttachmentId,
  docScopeKey,
  getAttachmentDocScope,
  type PromptAttachmentDocScope,
  type ScopedPromptAttachment,
} from "../components/ScopedPreviewSelection.js";
import type { SpaceCategory } from "../components/SpaceViewHelpers.js";
import { stripInternalProtocolTags } from "./InternalProtocolMessage.js";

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
  scheduleView: ScheduleSidebarView;
  taskId: string | null;
  pluginView: PluginsNavView;
  catalogQuery: string;
  agentSelection?: import("./UseProactiveAgent.js").AgentSelection;
  agentFilter?: import("./UseProactiveAgent.js").AgentFilter;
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

export interface WorkbenchComposerContextValue {
  enterKeyMode?: EnterKeyMode;
  getProviderLabel?: (providerId: ProviderId | null | undefined) => string;
}

export const WorkbenchComposerContext = createContext<WorkbenchComposerContextValue>({});

export function useWorkbenchComposerContext(): WorkbenchComposerContextValue {
  return useContext(WorkbenchComposerContext);
}

export function getNavLabel(tab: AppNavTab, locale?: VeloomLocale): string {
  const key =
    tab === "chat"
      ? "nav.chat"
      : tab === "todo"
        ? "nav.todo"
        : tab === "space"
          ? "nav.space"
          : tab === "loom"
            ? "nav.loom"
            : tab === "schedules"
              ? "nav.schedules"
              : "nav.plugins";
  return t(key, undefined, locale);
}

export const FALLBACK_PROVIDER_LABELS: Record<string, string> = {
  antigravity: "Antigravity",
  codex: "Codex",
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
  inbox: 0,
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
    conversationScope: "all",
    backupDir: null,
  },
  budget: {
    dailyLimitUsd: null,
    monthlyLimitUsd: null,
    pauseBackgroundOnLimit: false,
  },
  loomiAppearance: { ...DEFAULT_LOOMI_APPEARANCE },
  loomiImportExternalSelection: false,
  locale: "system",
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
    // i18n-allow-cjk: protocol-sentinel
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

function normalizedNodeIdsKey(nodeIds?: ReadonlyArray<string>): string {
  if (!nodeIds || nodeIds.length === 0) return "";
  return [...new Set(nodeIds)].sort().join(",");
}

export function addReference(list: PromptAttachment[], reference?: PromptAttachment): PromptAttachment[] {
  if (!reference) return list;
  const refScope = docScopeKey(getAttachmentDocScope(reference));
  const refNodes = normalizedNodeIdsKey(reference.nodeIds);
  const existingIdx = list.findIndex(
    (a) =>
      a.kind === reference.kind &&
      (reference.kind === "loom_note"
        ? a.id === reference.id &&
          (!a.brief || !reference.brief || matterSelectionKey(a) === matterSelectionKey(reference))
        : reference.kind === "schedule_run"
          ? a.id === reference.id
          : a.path && reference.path
            ? a.path === reference.path &&
              docScopeKey(getAttachmentDocScope(a)) === refScope &&
              normalizedNodeIdsKey(a.nodeIds) === refNodes
            : a.id === reference.id)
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
  opts?: { nodeIds?: string[]; promptIntent?: "create" | "edit"; docScope?: PromptAttachmentDocScope }
): PromptAttachment | undefined {
  if (!activeProject || !filePath) return;
  const normalizeForPrefix = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const rootNorm = normalizeForPrefix(activeProject.path);
  const fileNorm = filePath.replace(/\\/g, "/");
  const isWindowsDrive = /^[a-zA-Z]:\//.test(rootNorm) || /^[a-zA-Z]:\//.test(fileNorm);
  const prefix = `${rootNorm}/`;
  const matched = isWindowsDrive
    ? fileNorm.toLowerCase().startsWith(prefix.toLowerCase())
    : fileNorm.startsWith(prefix);
  if (!matched) return;
  const relativePath = fileNorm.slice(prefix.length).replace(/^\/+/, "");
  if (!relativePath || relativePath.split("/").some((seg) => seg === "..")) return;
  const sortedNodeIds = opts?.nodeIds?.length ? [...new Set(opts.nodeIds)].sort() : undefined;
  const id = opts?.docScope
    ? buildBoundedFileAttachmentId(filePath, "scope", docScopeKey(opts.docScope))
    : sortedNodeIds?.length
      ? buildBoundedFileAttachmentId(filePath, "nodes", sortedNodeIds.join(","))
      : buildBoundedFileAttachmentId(filePath);
  const att: ScopedPromptAttachment = {
    id,
    kind: "file",
    name: relativePath.split("/").pop()!,
    path: filePath,
    relativePath,
    ...(sortedNodeIds?.length ? { nodeIds: sortedNodeIds } : {}),
    ...(opts?.promptIntent ? { promptIntent: opts.promptIntent } : {}),
    ...(opts?.docScope ? { docScope: opts.docScope } : {}),
  };
  return att;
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

export function buildChatTurnRailItems(
  messages: MessageRecord[],
  activeLiveTurn: LiveTurnState | null,
  locale?: VeloomLocale
): ChatTurnRailItem[] {
  const MAX_RAW_PREVIEW_CHARS = 600;
  const cleanPreview = (raw: string, maxLen: number): string =>
    stripInternalProtocolTags(raw.length > MAX_RAW_PREVIEW_CHARS ? raw.slice(0, MAX_RAW_PREVIEW_CHARS) : raw)
      .replace(/```[\s\S]*?```/g, ` ${t("ah.timeline.codePlaceholder", undefined, locale)} `)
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
        ? t(
            "ah.timeline.attachmentPreview",
            { names: m.attachments.map((a) => a.name).join(t("ah.listSeparator", undefined, locale)) },
            locale
          ).slice(0, 120)
        : "");
    const responseParts: string[] = [];
    let responseLen = 0;
    const pushResponsePart = (text: string) => {
      if (!text || responseLen >= MAX_RAW_PREVIEW_CHARS) return;
      const slice = text.slice(0, MAX_RAW_PREVIEW_CHARS - responseLen);
      responseParts.push(slice);
      responseLen += slice.length + 1;
    };
    let j = i + 1;
    while (j < messages.length && messages[j].role !== "user") {
      if (messages[j].role === "assistant" && messages[j].content) {
        pushResponsePart(messages[j].content);
      }
      j += 1;
    }
    const isTrailingTurn = j >= messages.length;
    if (isTrailingTurn && activeLiveTurn && responseLen < MAX_RAW_PREVIEW_CHARS) {
      for (const b of activeLiveTurn.blocks) {
        if (b.type === "text") {
          pushResponsePart(b.text);
          if (responseLen >= MAX_RAW_PREVIEW_CHARS) break;
        }
      }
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
  loomiName?: string;
  locale?: VeloomLocale;
  onNewSession: () => void;
  onSelectTab: (tab: AppNavTab) => void;
  onOpenPluginHome: () => void;
  onOpenUsage: () => void;
  onOpenSettings: () => void;
  onToggleTheme: () => void;
}): PaletteAction[] {
  const {
    theme,
    loomiName = "Loomi",
    locale,
    onNewSession,
    onSelectTab,
    onOpenPluginHome,
    onOpenUsage,
    onOpenSettings,
    onToggleTheme,
  } = params;

  return [
    {
      id: "new-chat",
      label: t("nav.newChat", undefined, locale),
      subtitle: t("palette.act.newChatSub", undefined, locale),
      keywords: t("ah.palette.kw.newChat", undefined, locale),
      icon: "new-chat",
      badge: "⌘N",
      onRun: onNewSession,
    },
    {
      id: "open-loom",
      label: t("palette.act.openLoom", { loomiName }, locale),
      subtitle: t("palette.act.openLoomSub", { loomiName }, locale),
      keywords: t("ah.palette.kw.openLoom", { loomiName }, locale),
      icon: "loom",
      badge: "⌘2",
      onRun: () => onSelectTab("loom"),
    },
    {
      id: "open-space",
      label: t("palette.act.openSpace", undefined, locale),
      subtitle: t("palette.act.openSpaceSub", undefined, locale),
      keywords: t("ah.palette.kw.openSpace", undefined, locale),
      icon: "space",
      onRun: () => onSelectTab("space"),
    },
    {
      id: "open-schedules",
      label: t("palette.act.openSchedules", undefined, locale),
      subtitle: t("palette.act.openSchedulesSub", undefined, locale),
      keywords: t("ah.palette.kw.openSchedules", undefined, locale),
      icon: "schedules",
      onRun: () => onSelectTab("schedules"),
    },
    {
      id: "open-plugins",
      label: t("palette.act.openPlugins", undefined, locale),
      subtitle: t("palette.act.openPluginsSub", undefined, locale),
      keywords: t("ah.palette.kw.openPlugins", undefined, locale),
      icon: "plugins",
      onRun: onOpenPluginHome,
    },
    {
      id: "open-usage",
      label: t("palette.act.openUsage", undefined, locale),
      subtitle: t("palette.act.openUsageSub", undefined, locale),
      keywords: t("ah.palette.kw.openUsage", undefined, locale),
      icon: "usage",
      onRun: onOpenUsage,
    },
    {
      id: "open-settings",
      label: t("palette.act.openSettings", undefined, locale),
      subtitle: t("palette.act.openSettingsSub", undefined, locale),
      keywords: t("ah.palette.kw.openSettings", undefined, locale),
      icon: "settings",
      badge: "⌘,",
      onRun: onOpenSettings,
    },
    {
      id: "toggle-theme",
      label: t(theme === "light" ? "palette.act.toggleDark" : "palette.act.toggleLight", undefined, locale),
      subtitle: t("palette.act.toggleThemeSub", undefined, locale),
      keywords: t("ah.palette.kw.toggleTheme", undefined, locale),
      icon: "theme",
      onRun: onToggleTheme,
    },
  ];
}
