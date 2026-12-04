import React from "react";
import type {
  ConversationOrganization,
  ProjectRecord,
  SessionRecord,
} from "../../../shared/src/Types.js";
import { ConversationSidebar } from "../components/ConversationSidebar.js";

export interface AppChatSidebarProps {
  projects: ProjectRecord[];
  activeProject: ProjectRecord | null;
  activeProjectId: string | null;
  sessions: SessionRecord[];
  activeSessionId: string | null;
  streamingSessionId: string | null;
  organization: ConversationOrganization;
  searchQuery: string;
  onSearchQueryChange: (q: string) => void;
  onSelectProject: (id: string) => void;
  onPickProject: () => void;
  onRemoveProject: (id: string) => void;
  onNewSession: () => void;
  onSelectSession: (id: string) => void;
  setSessions: React.Dispatch<React.SetStateAction<SessionRecord[]>>;
  setActiveSessionId: React.Dispatch<React.SetStateAction<string | null>>;
  setOrganization: React.Dispatch<React.SetStateAction<ConversationOrganization>>;
  refreshSessions: () => Promise<void>;
}

export function AppChatSidebar(props: AppChatSidebarProps) {
  const {
    projects,
    activeProject,
    activeProjectId,
    sessions,
    activeSessionId,
    streamingSessionId,
    organization,
    searchQuery,
    onSearchQueryChange,
    onSelectProject,
    onPickProject,
    onRemoveProject,
    onNewSession,
    onSelectSession,
    setSessions,
    setActiveSessionId,
    setOrganization,
    refreshSessions,
  } = props;

  return (
    <ConversationSidebar
      projects={projects}
      activeProject={activeProject}
      sessions={sessions}
      activeSessionId={activeSessionId}
      streamingSessionId={streamingSessionId}
      organization={organization}
      searchQuery={searchQuery}
      onSearchQueryChange={onSearchQueryChange}
      onSelectProject={onSelectProject}
      onPickProject={onPickProject}
      onRemoveProject={onRemoveProject}
      onNewSession={onNewSession}
      onSelectSession={onSelectSession}
      onRenameSession={async (id, title) => {
        const updated = await window.veloom.sessions.rename(id, title);
        setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      }}
      onTogglePin={async (id, pinned) => {
        const updated = await window.veloom.sessions.setPinned(id, pinned);
        setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      }}
      onToggleArchive={async (id, archived) => {
        const updated = await window.veloom.sessions.setArchived(id, archived);
        setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      }}
      onMoveToGroup={async (id, groupId) => {
        const updated = await window.veloom.sessions.moveToGroup(id, groupId);
        setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      }}
      onDeleteSession={async (id) => {
        await window.veloom.sessions.delete(id);
        const next = sessions.filter((s) => s.id !== id);
        setSessions(next);
        if (activeSessionId === id) setActiveSessionId(next[0]?.id ?? null);
      }}
      onReorderSession={async (sourceId, targetId) => {
        if (!activeProjectId) return;
        const list = await window.veloom.sessions.reorder(activeProjectId, sourceId, targetId);
        setSessions(list);
      }}
      onUpdateOrganization={async (patch) => {
        if (!activeProjectId) return;
        const next = await window.veloom.sessions.updateOrganization(activeProjectId, patch);
        setOrganization(next);
      }}
      onCreateGroup={async (name) => {
        if (!activeProjectId) return;
        const next = await window.veloom.sessions.createGroup(activeProjectId, name);
        setOrganization(next);
      }}
      onRenameGroup={async (groupId, name) => {
        if (!activeProjectId) return;
        const next = await window.veloom.sessions.renameGroup(activeProjectId, groupId, name);
        setOrganization(next);
      }}
      onRemoveGroup={async (groupId) => {
        if (!activeProjectId) return;
        const next = await window.veloom.sessions.removeGroup(activeProjectId, groupId);
        setOrganization(next);
        await refreshSessions();
      }}
    />
  );
}
