import type React from "react";
import type {
  AppPreferences,
  CanvasDraftRecord,
  MessageRecord,
  PermissionRequestPayload,
  ProjectRecord,
  PromptAttachment,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  SearchLocation,
  SessionRecord,
} from "@veloom/shared";
import type { WorkbenchTabs } from "../components/RightWorkbenchPane.js";
import type { SpaceCategory } from "../components/SpaceView.js";
import type { TaskMenu } from "../components/TaskAccessMenu.js";
import type { AppNavTab, InlineAiTaskState, QuickSourceItem, SpaceLocation } from "./AppTypes.js";
import type { useChatSessionMemory, useChatText } from "./UseChatSessionMemory.js";
import type { MatterAccess, SetChatAttachments } from "./UseMatterDrafts.js";
import type { AgentSelection, AgentTurnTarget } from "./UseProactiveAgent.js";
import type { RightPaneScopeKey } from "./UseRightPaneState.js";

export interface UseChatActionsParams {
  activeSession: SessionRecord | null;
  taskMenu?: TaskMenu;
  visibleModelId: string | null;
  access: MatterAccess;
  refreshMatterAccess: () => Promise<void>;
  restoreText: ReturnType<typeof useChatText>["restore"];
  restoreQuickText: ReturnType<typeof useChatText>["restore"];
  retainUnsent: ReturnType<typeof useChatSessionMemory>["retainUnsent"];
  navTab: AppNavTab;
  preferences: AppPreferences;
  providers: ProviderInfo[];
  setProviders: React.Dispatch<React.SetStateAction<ProviderInfo[]>>;
  activeProject: ProjectRecord | null;
  activeProjectId: string | null;
  activeProjectPathRef: React.MutableRefObject<string | undefined>;
  displayedProjectId: React.MutableRefObject<string | null>;
  setProjects: React.Dispatch<React.SetStateAction<ProjectRecord[]>>;
  setActiveProjectId: React.Dispatch<React.SetStateAction<string | null>>;
  sessions: SessionRecord[];
  setSessions: React.Dispatch<React.SetStateAction<SessionRecord[]>>;
  activeSessionId: string | null;
  setActiveSessionId: React.Dispatch<React.SetStateAction<string | null>>;
  activeSessionRef: React.MutableRefObject<string | null>;
  searchQuery: string;
  setSearchQuery: React.Dispatch<React.SetStateAction<string>>;
  pendingJumpSessionIdRef: React.MutableRefObject<string | null>;
  messages?: MessageRecord[];
  setMessages: React.Dispatch<React.SetStateAction<MessageRecord[]>>;
  currentProviderId: ProviderId;
  currentModelId: string | null;
  currentThoughtLevel: string | null;
  currentModeId: string | null;
  draftProviderId: ProviderId;
  setDraftProviderId: React.Dispatch<React.SetStateAction<ProviderId>>;
  draftModelId: string | null;
  setDraftModelId: React.Dispatch<React.SetStateAction<string | null>>;
  draftThoughtLevel: string | null;
  setDraftThoughtLevel: React.Dispatch<React.SetStateAction<string | null>>;
  draftModeId: string | null;
  setDraftModeId: React.Dispatch<React.SetStateAction<string | null>>;
  draftLoomRef: boolean;
  setDraftLoomRef: React.Dispatch<React.SetStateAction<boolean>>;
  providerConfigs?: Partial<Record<ProviderId, ProviderConfigState>>;
  setProviderConfigs: React.Dispatch<React.SetStateAction<Partial<Record<ProviderId, ProviderConfigState>>>>;
  setLoadingConfig: React.Dispatch<React.SetStateAction<boolean>>;
  hasNativeCompactCommand: boolean;
  isStreaming: boolean;
  input: string;
  matterSuggestion?: string;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  attachments: PromptAttachment[];
  setAttachments: SetChatAttachments;
  quickInput: string;
  setQuickInput: React.Dispatch<React.SetStateAction<string>>;
  quickAttachments: PromptAttachment[];
  setQuickAttachments: React.Dispatch<React.SetStateAction<PromptAttachment[]>>;
  quickSources: QuickSourceItem[];
  setQuickSources: React.Dispatch<React.SetStateAction<QuickSourceItem[]>>;
  quickPrompt: () => string;
  setQuickOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setQuickShowTranscript: React.Dispatch<React.SetStateAction<boolean>>;
  setQuickPinned: React.Dispatch<React.SetStateAction<boolean>>;
  inlineAiTasksByFile: Record<string, InlineAiTaskState>;
  setInlineAiTasksByFile: React.Dispatch<React.SetStateAction<Record<string, InlineAiTaskState>>>;
  pendingPermission: PermissionRequestPayload | null;
  setPendingPermissionsBySession: React.Dispatch<
    React.SetStateAction<Record<string, PermissionRequestPayload[]>>
  >;
  setDrafts: React.Dispatch<React.SetStateAction<CanvasDraftRecord[]>>;
  setErrorText: React.Dispatch<React.SetStateAction<string | null>>;
  setSessionToast: React.Dispatch<React.SetStateAction<string | null>>;
  setMessageTarget: React.Dispatch<
    React.SetStateAction<{ sessionId: string; id: string; query: string } | null>
  >;
  setShowJumpBottom: React.Dispatch<React.SetStateAction<boolean>>;
  stickToBottomRef: React.MutableRefObject<boolean>;
  setShowRightPane: React.Dispatch<React.SetStateAction<boolean>>;
  setRightPaneOpenForScope?: (
    scopeKey: RightPaneScopeKey | null,
    next: React.SetStateAction<boolean>
  ) => void;
  setChatRightPaneOpen?: (next: React.SetStateAction<boolean>, sessionId?: string | null) => void;
  promoteDraftRightPane?: (projectId: string | null, sessionId: string) => void;
  clearDraftRightPane?: (projectId: string | null) => void;
  clearSessionRightPane?: (sessionId: string) => void;
  setRequestedFilePath: React.Dispatch<React.SetStateAction<string | null>>;
  setNavTab: (tab: AppNavTab, projectId?: string | null) => Promise<boolean>;
  saveBeforeProjectChange: (removingId?: string) => Promise<boolean>;
  recordVisit: () => void;
  openSpaceFile: (filePath: string, projectId?: string | null, location?: SearchLocation) => void;
  openInboxDate: (date: string) => void;
  focusTodoAction: (actionId: string) => void;
  focusLoomSelection?: (target?: AgentSelection) => void;
  focusLoomTurn?: (target: AgentTurnTarget) => Promise<{ found: boolean }>;
  refreshLoom?: () => void | Promise<void>;
  rightTabsByProject: React.MutableRefObject<Map<string, WorkbenchTabs>>;
  spacesByProject: React.MutableRefObject<Map<string, { space: SpaceLocation; category: SpaceCategory }>>;
  forgetProjectDrafts: (projectId: string) => void;
  onOpenSidechat?: (input?: {
    initialPrompt?: string;
    quoteText?: string;
    sourceMessageId?: string;
  }) => Promise<{ ok: boolean; error?: string } | void> | void;
  onControlSlashCommand?: (rawText: string) => Promise<boolean>;
}
