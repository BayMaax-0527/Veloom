import { isPathWithinRoot, joinWorkspacePath, sameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import type {
  CanvasDraftRecord,
  EnterKeyMode,
  FileEntry,
  PromptAttachment,
  ProviderId,
  SearchLocation,
  SidechatThread,
} from "@veloom/shared";
import { useT } from "../app/UseLocale.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import type { DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import { DocumentPreviewTab } from "./DocumentPreviewTab.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { RightTerminalTab } from "./LazyDocumentEditors.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import { RightBrowserTab, sanitizeSafeHttpUrl } from "./RightBrowserTab.js";
import { RightChangesTab } from "./RightChangesTab.js";
import { ArtifactPreviewTab } from "./RightWorkbenchArtifacts.js";
import { RightWorkbenchGuide } from "./RightWorkbenchGuide.js";
import { PlanPreviewTab } from "./PlanPreviewTab.js";
import type { ActivePreviewSelectionScope } from "./ScopedPreviewSelection.js";
import { SidechatTab } from "./SidechatTab.js";
import { SubagentTab } from "./SubagentTab.js";
import {
  buildFileEntryFromPath,
  type RightTabItem,
  type RightWorkbenchSubagentCollabProps,
} from "./RightWorkbenchTypes.js";
import { LoomiMattersPanel } from "./LoomiMattersPanel.js";
import { WorkspaceFileTree } from "./WorkspaceFileTree.js";

interface RightWorkbenchTabBodyProps {
  loomiAgent?: { agent: AgentController; refreshSignal: number; loomiName?: string };
  hidden?: boolean;
  tabs: RightTabItem[];
  activeTabId: string;
  visible: boolean;
  projectId: string | null;
  projectRoot: string | null;
  projectName?: string | null;
  pendingDrafts: CanvasDraftRecord[];
  activePreviewPath: string | null;
  fileChangedSignal?: { filePath: string; seq: number } | null;
  inlineAiStatusByFile?: Record<string, DocumentAiStatus>;
  onRefreshDrafts: () => Promise<void>;
  onInlineAiRewrite?: (payload: {
    filePath: string;
    label: string;
    prompt: string;
  }) => Promise<{ requestId: string; sessionId: string } | null>;
  onOpenInlineAiReply?: (filePath: string) => void;
  onAskAiForSelection: (
    promptText: string,
    reference?: PromptAttachment
  ) => void | boolean | Promise<void | boolean>;
  allowChatTodo?: boolean;
  onAttachFileToChat?: (attachment: PromptAttachment) => void;
  onAttachImageToChat?: (attachment: PromptAttachment) => void | boolean | Promise<void | boolean>;
  onOpenInSpace?: (filePath: string) => void;
  onOpenFiles: (replaceGuideId?: string) => void;
  onOpenSidechat?: (replaceGuideId?: string) => void;
  onOpenBrowser: (url?: string, replaceGuideId?: string) => void;
  onOpenChanges: (subTab?: "git" | "drafts", replaceGuideId?: string) => void;
  onOpenTerminal: (replaceGuideId?: string) => void;
  onOpenGlobalSearch?: (query?: string) => void;
  onOpenFile: (
    entry: FileEntry,
    mode?: MarkdownEditorMode,
    replaceActiveGuide?: boolean,
    targetLine?: number,
    location?: SearchLocation
  ) => void;
  onFileRenamed: (oldPath: string, newPath: string, isDirectory: boolean) => void;
  onFileDeleted: (targetPath: string, isDirectory: boolean) => void;
  onSetTabDirty: (tabId: string, dirty: boolean) => void;
  onUpdateTabTitle: (tabId: string, nextTitle: string) => void;
  onUpdateBrowserUrl: (tabId: string, nextUrl: string) => void;
  onUpdateTerminalSessionId?: (tabId: string, ptySessionId: string) => void;
  onApplyDraft: (draft: CanvasDraftRecord) => Promise<void>;
  onRejectDraft: (draftId: string) => Promise<void>;
  onApprovePlanReview?: (sessionId: string, reviewId: string) => Promise<void> | void;
  sidechats?: SidechatThread[];
  onSendSidechatMessage?: (
    sidechatId: string,
    text: string
  ) => Promise<{ ok: boolean; error?: string } | void>;
  onStopSidechat?: (sidechatId: string) => Promise<{ ok: boolean; stopped: boolean } | void>;
  onInsertSidechatReply?: (text: string) => void;
  enterKeyMode?: EnterKeyMode;
  getProviderLabel?: (providerId: ProviderId | null | undefined) => string;
  subagentCollab?: RightWorkbenchSubagentCollabProps;
  onCloseTab?: (tabId: string) => void;
  onRegisterActiveTabSendAction: (fn: (() => Promise<boolean> | boolean) | null) => void;
  onRegisterActivePreviewSelection?: (selection: ActivePreviewSelectionScope | null) => void;
}

export function RightWorkbenchTabBody({
  loomiAgent,
  hidden,
  tabs,
  activeTabId,
  visible,
  projectId,
  projectRoot,
  projectName,
  pendingDrafts,
  activePreviewPath,
  fileChangedSignal,
  inlineAiStatusByFile,
  onRefreshDrafts,
  onInlineAiRewrite,
  onOpenInlineAiReply,
  onAskAiForSelection,
  allowChatTodo,
  onAttachFileToChat,
  onAttachImageToChat,
  onOpenInSpace,
  onOpenFiles,
  onOpenSidechat,
  onOpenBrowser,
  onOpenChanges,
  onOpenTerminal,
  onOpenGlobalSearch,
  onOpenFile,
  onFileRenamed,
  onFileDeleted,
  onSetTabDirty,
  onUpdateTabTitle,
  onUpdateBrowserUrl,
  onUpdateTerminalSessionId,
  onApplyDraft,
  onRejectDraft,
  onApprovePlanReview,
  sidechats,
  onSendSidechatMessage,
  onStopSidechat,
  onInsertSidechatReply,
  enterKeyMode,
  getProviderLabel,
  subagentCollab,
  onCloseTab,
  onRegisterActiveTabSendAction,
  onRegisterActivePreviewSelection,
}: RightWorkbenchTabBodyProps) {
  const { t } = useT();
  const openSafeWebUrl = (url: string) => {
    const safe = sanitizeSafeHttpUrl(url);
    if (safe) onOpenBrowser(safe);
  };
  return (
    <div className="rp-body" style={hidden ? { display: "none" } : undefined}>
      {tabs.map((tab) => {
        const isTabActive = visible && !hidden && activeTabId === tab.id;

        if (tab.kind === "guide") {
          if (loomiAgent) {
            return (
              <LoomiMattersPanel
                key={tab.id}
                agent={loomiAgent.agent}
                refreshSignal={loomiAgent.refreshSignal}
                loomiName={loomiAgent.loomiName}
                active={activeTabId === tab.id}
                pendingDraftsCount={pendingDrafts.length}
                onOpenFiles={() => onOpenFiles()}
                onOpenChanges={() => onOpenChanges(pendingDrafts.length > 0 ? "drafts" : "git")}
                onOpenTerminal={() => onOpenTerminal()}
                onOpenGlobalSearch={onOpenGlobalSearch ? () => onOpenGlobalSearch() : undefined}
                onOpenLocalFile={
                  projectRoot
                    ? (filePath, audioSeconds) => {
                        const normalized = filePath.replace(/^\.\//, "");
                        const resolved =
                          filePath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(filePath)
                            ? filePath
                            : joinWorkspacePath(projectRoot, normalized);
                        if (!isPathWithinRoot(resolved, projectRoot)) return;
                        const location: SearchLocation | undefined =
                          typeof audioSeconds === "number" &&
                          Number.isFinite(audioSeconds) &&
                          audioSeconds >= 0
                            ? { kind: "audio", seconds: audioSeconds }
                            : undefined;
                        onOpenFile(
                          buildFileEntryFromPath(resolved, projectRoot),
                          undefined,
                          true,
                          undefined,
                          location
                        );
                      }
                    : undefined
                }
              />
            );
          }
          const runningSidechatsCount = (sidechats ?? []).filter((s) => s.running).length;
          return (
            <RightWorkbenchGuide
              key={tab.id}
              tabId={tab.id}
              active={activeTabId === tab.id}
              projectRoot={projectRoot}
              pendingDraftsCount={pendingDrafts.length}
              runningSidechatsCount={runningSidechatsCount}
              onOpenFile={(entry) => onOpenFile(entry, undefined, true)}
              onOpenFiles={onOpenFiles}
              onOpenSidechat={onOpenSidechat}
              onOpenBrowser={onOpenBrowser}
              onOpenChanges={onOpenChanges}
              onOpenTerminal={onOpenTerminal}
              onOpenGlobalSearch={onOpenGlobalSearch}
            />
          );
        }

        if (tab.kind === "files") {
          return (
            <div
              key={tab.id}
              className="rp-pane-slot"
              style={{ display: activeTabId === tab.id ? "flex" : "none" }}
            >
              <WorkspaceFileTree
                projectId={projectId}
                projectRoot={projectRoot}
                projectName={projectName}
                activeFilePath={activePreviewPath}
                fileChangedSignal={fileChangedSignal}
                onOpenFile={onOpenFile}
                onOpenInSpace={onOpenInSpace}
                onAttachFileToChat={onAttachFileToChat}
                onFileRenamed={onFileRenamed}
                onFileDeleted={onFileDeleted}
              />
            </div>
          );
        }

        if (tab.kind === "browser") {
          return (
            <ErrorBoundary key={tab.id} variant="inline" resetKey={tab.id} title={t("dr.body.browserError")}>
              <RightBrowserTab
                tabId={tab.id}
                initialUrl={tab.initialUrl}
                active={isTabActive}
                onTitleChange={(nextTitle) => onUpdateTabTitle(tab.id, nextTitle.slice(0, 28))}
                onUrlChange={(nextUrl) => onUpdateBrowserUrl(tab.id, nextUrl)}
                onSendPageToChat={onAskAiForSelection}
                onAttachImageToChat={onAttachImageToChat}
                onRegisterSendAction={isTabActive ? onRegisterActiveTabSendAction : undefined}
              />
            </ErrorBoundary>
          );
        }

        if (tab.kind === "changes") {
          return (
            <RightChangesTab
              key={tab.id}
              projectRoot={projectRoot}
              active={isTabActive}
              initialSubTab={tab.initialSubTab}
              subTabSeq={tab.subTabSeq}
              fileChangedSignal={fileChangedSignal}
              drafts={pendingDrafts}
              onOpenFile={(filePath, line) => {
                if (projectRoot && isPathWithinRoot(filePath, projectRoot)) {
                  onOpenFile(buildFileEntryFromPath(filePath, projectRoot), "preview", false, line);
                }
              }}
              onApplyDraft={onApplyDraft}
              onRejectDraft={onRejectDraft}
              onRegisterSendAction={isTabActive ? onRegisterActiveTabSendAction : undefined}
              onSendDiffToChat={onAskAiForSelection}
            />
          );
        }

        if (tab.kind === "terminal") {
          return (
            <ErrorBoundary key={tab.id} variant="inline" resetKey={tab.id} title={t("dr.body.terminalError")}>
              <RightTerminalTab
                tabId={tab.id}
                ptySessionId={tab.ptySessionId}
                onPtySessionIdChange={
                  onUpdateTerminalSessionId ? (sid) => onUpdateTerminalSessionId(tab.id, sid) : undefined
                }
                projectRoot={projectRoot}
                projectName={projectName}
                active={isTabActive}
                onTitleChange={(nextTitle) => onUpdateTabTitle(tab.id, nextTitle)}
                onRegisterSendAction={isTabActive ? onRegisterActiveTabSendAction : undefined}
                onSendTerminalOutputToChat={onAskAiForSelection}
              />
            </ErrorBoundary>
          );
        }

        if (tab.kind === "artifact") {
          return (
            <ArtifactPreviewTab
              key={tab.id}
              tabId={tab.id}
              lang={tab.lang}
              location={tab.location}
              code={tab.code}
              title={tab.title}
              active={isTabActive}
              allowChatTodo={allowChatTodo}
              onRegisterSendAction={isTabActive ? onRegisterActiveTabSendAction : undefined}
              onSendToChat={onAskAiForSelection}
            />
          );
        }

        if (tab.kind === "plan_preview") {
          return (
            <PlanPreviewTab
              key={tab.id}
              reviewId={tab.reviewId}
              sessionId={tab.sessionId}
              title={tab.title}
              summary={tab.summary}
              planMarkdown={tab.planMarkdown}
              status={tab.status}
              active={isTabActive}
              projectRoot={projectRoot}
              onApprove={onApprovePlanReview}
              onClose={() => onCloseTab?.(tab.id)}
              onOpenLocalFile={(filePath, line, location) => {
                if (projectRoot && isPathWithinRoot(filePath, projectRoot)) {
                  onOpenFile(buildFileEntryFromPath(filePath, projectRoot), "preview", false, line, location);
                }
              }}
              onOpenWebUrl={openSafeWebUrl}
            />
          );
        }

        if (tab.kind === "sidechat") {
          const thread = sidechats?.find((s) => s.id === tab.sidechatId) ?? null;
          return (
            <SidechatTab
              key={tab.id}
              thread={thread}
              active={isTabActive}
              projectRoot={projectRoot}
              enterKeyMode={enterKeyMode}
              getProviderLabel={getProviderLabel}
              onSendMessage={onSendSidechatMessage ?? (async () => ({ ok: false }))}
              onStop={onStopSidechat ?? (async () => ({ ok: false, stopped: false }))}
              onInsertToComposer={onInsertSidechatReply ?? (() => {})}
              onOpenLocalFile={(filePath, line, location) => {
                if (projectRoot && isPathWithinRoot(filePath, projectRoot)) {
                  onOpenFile(buildFileEntryFromPath(filePath, projectRoot), "preview", false, line, location);
                }
              }}
              onOpenWebUrl={openSafeWebUrl}
            />
          );
        }

        if (tab.kind === "subagent") {
          const subagent = subagentCollab?.subagents?.find((item) => item.id === tab.subagentId) ?? null;
          return (
            <SubagentTab
              key={tab.id}
              subagent={subagent}
              parentSessionTitle={subagentCollab?.parentSessionTitle}
              active={isTabActive}
              projectRoot={projectRoot}
              enterKeyMode={enterKeyMode}
              onInterrupt={subagentCollab?.onInterruptSubagent ?? (async () => ({ ok: false }))}
              onSendMessage={subagentCollab?.onSendSubagentMessage ?? (async () => ({ ok: false }))}
              onOpenLocalFile={(filePath, line, location) => {
                if (projectRoot && isPathWithinRoot(filePath, projectRoot)) {
                  onOpenFile(buildFileEntryFromPath(filePath, projectRoot), "preview", false, line, location);
                }
              }}
              onOpenWebUrl={openSafeWebUrl}
            />
          );
        }

        if (tab.kind === "preview" && projectRoot) {
          const tabDrafts = pendingDrafts.filter((d) => sameWorkspacePath(d.filePath, tab.entry.path));
          return (
            <ErrorBoundary
              key={tab.id}
              variant="inline"
              resetKey={`${tab.id}:${tab.entry.path}`}
              title={t("dr.body.docError", { name: tab.entry.name })}
            >
              <DocumentPreviewTab
                projectId={projectId}
                projectRoot={projectRoot}
                entry={tab.entry}
                initialMode={tab.initialMode}
                initialLine={tab.targetLine}
                lineSeq={tab.lineSeq}
                location={tab.location}
                active={isTabActive}
                fileChangedSignal={fileChangedSignal}
                fileDrafts={tabDrafts}
                onRefreshDrafts={onRefreshDrafts}
                inlineAiStatus={inlineAiStatusByFile?.[tab.entry.path] ?? null}
                onInlineAiRewrite={onInlineAiRewrite}
                onOpenInlineAiReply={onOpenInlineAiReply}
                onDirtyChange={(dirty) => onSetTabDirty(tab.id, dirty)}
                onOpenLocalFile={(p, line, location) => {
                  if (isPathWithinRoot(p, projectRoot)) {
                    onOpenFile(buildFileEntryFromPath(p, projectRoot), "preview", false, line, location);
                  }
                }}
                onOpenWebUrl={openSafeWebUrl}
                onOpenFileTree={() => onOpenFiles()}
                onOpenInSpace={onOpenInSpace}
                onAskAiForSelection={onAskAiForSelection}
                onAttachFileToChat={onAttachFileToChat}
                onRegisterActivePreviewSelection={isTabActive ? onRegisterActivePreviewSelection : undefined}
              />
            </ErrorBoundary>
          );
        }

        return null;
      })}
    </div>
  );
}
