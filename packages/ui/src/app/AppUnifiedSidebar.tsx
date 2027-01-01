import type {
  ConversationOrganization,
  LoomiAppearanceConfig,
  ProjectRecord,
  ProviderInfo,
  SessionRecord,
  SessionStatusInfo,
} from "@veloom/shared";
import { type I18nKey, t as translate } from "@veloom/shared/I18n.js";
import type React from "react";
import { useCallback, useRef } from "react";
import { pushFloatingToast } from "../components/FloatingToast.js";
import { type SidebarSessionStatus, UnifiedSidebar } from "../components/UnifiedSidebar.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import type { AppNavTab } from "./AppTypes.js";
import {
  removeSessionRecordCache,
  sessionsListSeqRef,
  upsertSessionRecordsCache,
} from "./ChatSharedState.js";
import { useAgentSessionStatuses } from "./UseAgentWorkflow.js";
import { useT } from "./UseLocale.js";

function reportSidebarError(action: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  pushFloatingToast(translate("ah.sidebar.actionFailed", { action, detail }), { tone: "error" });
}

export function mapSessionStatusToSidebarStatus(
  info: SessionStatusInfo | undefined,
  tr: (key: I18nKey) => string = translate,
  options?: { suppressUnreadDone?: boolean }
): SidebarSessionStatus | null {
  if (!info || info.kind === "idle" || info.tone === "idle") return null;
  if (info.kind === "unread_done" && options?.suppressUnreadDone) return null;

  switch (info.kind) {
    case "approval":
      return { tone: "warning", title: info.label || tr("aw.status.approval") };
    case "question":
      return { tone: "warning", title: info.label || tr("aw.status.question") };
    case "plan_review":
      return { tone: "warning", title: info.label || tr("aw.status.planReview") };
    case "running":
      return { tone: "ongoing", title: info.label || tr("aw.status.running") };
    case "error":
      return { tone: "error", title: info.label || tr("aw.status.error") };
    case "unread_done":
      return { tone: "done", title: info.label || tr("aw.status.unreadDone") };
    default:
      return null;
  }
}

export interface AppUnifiedSidebarProps {
  navTab: AppNavTab;
  pendingTodoCount: number;
  loomRunningCycle: boolean;
  loomiAppearance?: LoomiAppearanceConfig;
  theme: "light" | "dark";
  settingsOpen: boolean;
  projects: ProjectRecord[];
  activeProject: ProjectRecord | null;
  activeProjectId: string | null;
  sessions: SessionRecord[];
  activeSessionId: string | null;
  streamingSessionId: string | null;
  streamingSessionIds?: ReadonlySet<string>;
  sessionStatuses?: Record<string, SessionStatusInfo>;
  organization: ConversationOrganization;
  searchQuery: string;
  onSelectNavTab: (tab: AppNavTab) => void;
  onSearchQueryChange: (q: string) => void;
  onSelectProject: (id: string) => void;
  onPickProject: () => void;
  onCreateShowcase?: () => void;
  onRebindProject?: (projectId: string, options?: { migrateLegacyFiles?: boolean }) => void;
  onRemoveProject: (id: string) => void;
  onNewSession: () => void;
  unsentDraftTitle?: string | null;
  onSelectDraftSession?: () => void;
  onDiscardDraftSession?: () => void;
  onSelectSession: (id: string) => void;
  onToggleTheme: () => void;
  providers?: ProviderInfo[];
  onOpenUsage: () => void;
  onOpenSettings: () => void;
  setSessions: React.Dispatch<React.SetStateAction<SessionRecord[]>>;
  setActiveSessionId: React.Dispatch<React.SetStateAction<string | null>>;
  onClearSessionRightPane?: (sessionId: string) => void;
  setOrganization: React.Dispatch<React.SetStateAction<ConversationOrganization>>;
  refreshSessions: () => Promise<void>;
}

export function AppUnifiedSidebar(props: AppUnifiedSidebarProps) {
  const { t } = useT();
  const {
    navTab,
    pendingTodoCount,
    loomRunningCycle,
    loomiAppearance,
    theme,
    settingsOpen,
    projects,
    activeProject,
    activeProjectId,
    sessions,
    activeSessionId,
    streamingSessionId,
    streamingSessionIds,
    sessionStatuses: sessionStatusesOverride,
    organization,
    searchQuery,
    onSelectNavTab,
    onSearchQueryChange,
    onSelectProject,
    onPickProject,
    onCreateShowcase,
    onRebindProject,
    onRemoveProject,
    onNewSession,
    unsentDraftTitle,
    onSelectDraftSession,
    onDiscardDraftSession,
    onSelectSession,
    onToggleTheme,
    providers,
    onOpenUsage,
    onOpenSettings,
    setSessions,
    setActiveSessionId,
    onClearSessionRightPane,
    setOrganization,
    refreshSessions,
  } = props;

  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const activeProjectIdRef = useRef(activeProjectId);
  activeProjectIdRef.current = activeProjectId;

  const sessionStatuses = useAgentSessionStatuses(sessionStatusesOverride);
  const getSessionStatus = useCallback(
    (sessionId: string): SidebarSessionStatus | null =>
      mapSessionStatusToSidebarStatus(sessionStatuses[sessionId], t, {
        suppressUnreadDone: navTab === "chat" && sessionId === activeSessionId,
      }),
    [sessionStatuses, t, navTab, activeSessionId]
  );

  return (
    <UnifiedSidebar
      navTab={navTab}
      pendingTodoCount={pendingTodoCount}
      loomRunningCycle={loomRunningCycle}
      loomiAppearance={loomiAppearance}
      theme={theme}
      settingsOpen={settingsOpen}
      projects={projects}
      activeProject={activeProject}
      sessions={sessions}
      activeSessionId={activeSessionId}
      streamingSessionId={streamingSessionId}
      streamingSessionIds={streamingSessionIds}
      getSessionStatus={getSessionStatus}
      organization={organization}
      searchQuery={searchQuery}
      onSelectNavTab={onSelectNavTab}
      onSearchQueryChange={onSearchQueryChange}
      onSelectProject={onSelectProject}
      onPickProject={onPickProject}
      onCreateShowcase={onCreateShowcase}
      onRebindProject={onRebindProject}
      onRemoveProject={onRemoveProject}
      onNewSession={onNewSession}
      unsentDraftTitle={unsentDraftTitle}
      onSelectDraftSession={onSelectDraftSession}
      onDiscardDraftSession={onDiscardDraftSession}
      onSelectSession={onSelectSession}
      onToggleTheme={onToggleTheme}
      providers={providers}
      onOpenUsage={onOpenUsage}
      onOpenSettings={onOpenSettings}
      onRenameSession={async (id, title) => {
        try {
          const updated = await getVeloomClient().sessions.rename(id, title);
          setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        } catch (error) {
          reportSidebarError(t("ah.sidebar.actRenameChat"), error);
        }
      }}
      onTogglePin={async (id, pinned) => {
        try {
          const updated = await getVeloomClient().sessions.setPinned(id, pinned);
          setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        } catch (error) {
          reportSidebarError(t(pinned ? "ah.sidebar.actPinChat" : "ah.sidebar.actUnpinChat"), error);
        }
      }}
      onToggleArchive={async (id, archived) => {
        try {
          const updated = await getVeloomClient().sessions.setArchived(id, archived);
          setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        } catch (error) {
          reportSidebarError(
            t(archived ? "ah.sidebar.actArchiveChat" : "ah.sidebar.actUnarchiveChat"),
            error
          );
        }
      }}
      onMoveToGroup={async (id, groupId) => {
        try {
          const updated = await getVeloomClient().sessions.moveToGroup(id, groupId);
          setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        } catch (error) {
          reportSidebarError(t("ah.sidebar.actMoveGroup"), error);
        }
      }}
      onDeleteSession={async (id) => {
        try {
          await getVeloomClient().sessions.delete(id);
          removeSessionRecordCache(id);
          onClearSessionRightPane?.(id);
          const remaining = sessionsRef.current.filter((s) => s.id !== id);
          sessionsRef.current = remaining;
          const currentProjectId = activeProjectIdRef.current;
          const fallbackId =
            remaining.find((s) => !currentProjectId || s.projectId === currentProjectId)?.id ??
            remaining[0]?.id ??
            null;
          setSessions((prev) => prev.filter((s) => s.id !== id));
          setActiveSessionId((prevActive) => (prevActive === id ? fallbackId : prevActive));
        } catch (error) {
          reportSidebarError(t("ah.sidebar.actDeleteChat"), error);
        }
      }}
      onReorderSession={async (sourceId, targetId) => {
        if (!activeProjectId) return;
        const reqProjectId = activeProjectId;
        if (searchQueryRef.current.trim()) return;
        const seq = ++sessionsListSeqRef.current;
        try {
          const list = await getVeloomClient().sessions.reorder(reqProjectId, sourceId, targetId);
          if (
            activeProjectIdRef.current === reqProjectId &&
            seq === sessionsListSeqRef.current &&
            !searchQueryRef.current.trim()
          ) {
            upsertSessionRecordsCache(list);
            setSessions(list);
          }
        } catch (error) {
          reportSidebarError(t("ah.sidebar.actReorderChat"), error);
        }
      }}
      onUpdateOrganization={async (patch) => {
        if (!activeProjectId) return;
        try {
          const next = await getVeloomClient().sessions.updateOrganization(activeProjectId, patch);
          setOrganization(next);
        } catch (error) {
          reportSidebarError(t("ah.sidebar.actUpdateOrg"), error);
        }
      }}
      onCreateGroup={async (name) => {
        if (!activeProjectId) return;
        try {
          const next = await getVeloomClient().sessions.createGroup(activeProjectId, name);
          setOrganization(next);
        } catch (error) {
          reportSidebarError(t("ah.sidebar.actCreateGroup"), error);
        }
      }}
      onRenameGroup={async (groupId, name) => {
        if (!activeProjectId) return;
        try {
          const next = await getVeloomClient().sessions.renameGroup(activeProjectId, groupId, name);
          setOrganization(next);
        } catch (error) {
          reportSidebarError(t("ah.sidebar.actRenameGroup"), error);
        }
      }}
      onRemoveGroup={async (groupId) => {
        if (!activeProjectId) return;
        try {
          const next = await getVeloomClient().sessions.removeGroup(activeProjectId, groupId);
          setOrganization(next);
          await refreshSessions();
        } catch (error) {
          reportSidebarError(t("ah.sidebar.actDeleteGroup"), error);
        }
      }}
    />
  );
}
