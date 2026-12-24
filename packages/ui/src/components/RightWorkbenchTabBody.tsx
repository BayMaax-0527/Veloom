import type {
  CanvasDraftRecord,
  FileEntry,
  LoomActionItem,
  LoomDocSummaryCard,
  PromptAttachment,
  SearchLocation,
  SidechatThread,
} from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import type { DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import { DocumentPreviewTab } from "./DocumentPreviewTab.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { RightTerminalTab } from "./LazyDocumentEditors.js";
import type { LoomCatalog, OpenLoomItem } from "./LoomCatalog.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import { RightBrowserTab } from "./RightBrowserTab.js";
import { RightChangesTab } from "./RightChangesTab.js";
import { RightContentCatalog } from "./RightContentCatalog.js";
import { ArtifactPreviewTab, LoomNoteRightTab } from "./RightWorkbenchArtifacts.js";
import { RightWorkbenchGuide } from "./RightWorkbenchGuide.js";
import { PlanPreviewTab } from "./PlanPreviewTab.js";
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
  loom2Docs: LoomDocSummaryCard[];
  loomCatalog?: LoomCatalog | null;
  loom2Actions: LoomActionItem[];
  pendingDrafts: CanvasDraftRecord[];
  activePreviewPath: string | null;
  activeLoom2DocId: string | null;
  activeLoom2ActionId: string | null;
  fileChangedSignal?: { filePath: string; seq: number } | null;
  inlineAiStatusByFile?: Record<string, DocumentAiStatus>;
  onRefreshLoom2?: () => Promise<void> | void;
  onRefreshDrafts: () => Promise<void>;
  onOpenLoom2DocInMain?: OpenLoomItem;
  onOpenTodoActionInMain?: (actionId: string) => void;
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
  onAttachImageToChat?: (attachment: PromptAttachment) => void;
  onOpenInSpace?: (filePath: string) => void;
  onOpenFiles: (replaceGuideId?: string) => void;
  onOpenCatalog: (replaceGuideId?: string) => void;
  onOpenBrowser: (url?: string, replaceGuideId?: string) => void;
  onOpenChanges: (subTab?: "git" | "drafts", replaceGuideId?: string) => void;
  onOpenTerminal: (replaceGuideId?: string) => void;
  onOpenLoom2Doc: (docId: string, title: string, replaceGuideId?: string, anchor?: string) => void;
  onOpenLoom2Action: (actionId: string, title: string, replaceGuideId?: string) => void;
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
  onApplyDraft: (draft: CanvasDraftRecord) => Promise<void>;
  onRejectDraft: (draftId: string) => Promise<void>;
  onApprovePlanReview?: (sessionId: string, reviewId: string) => Promise<void> | void;
  sidechats?: SidechatThread[];
  onSendSidechatMessage?: (
    sidechatId: string,
    text: string
  ) => Promise<{ ok: boolean; error?: string } | void>;
  onStopSidechat?: (sidechatId: string) => Promise<{ ok: boolean; stopped: boolean } | void>;
  onCloseSidechat?: (sidechatId: string) => Promise<{ ok: boolean; closed: boolean } | void>;
  onInsertSidechatReply?: (text: string) => void;
  subagentCollab?: RightWorkbenchSubagentCollabProps;
  onCloseTab?: (tabId: string) => void;
  onRegisterActiveTabSendAction: (fn: (() => Promise<boolean> | boolean) | null) => void;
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
  loom2Docs,
  loomCatalog,
  loom2Actions,
  pendingDrafts,
  activePreviewPath,
  activeLoom2DocId,
  activeLoom2ActionId,
  fileChangedSignal,
  inlineAiStatusByFile,
  onRefreshLoom2,
  onRefreshDrafts,
  onOpenLoom2DocInMain,
  onOpenTodoActionInMain,
  onInlineAiRewrite,
  onOpenInlineAiReply,
  onAskAiForSelection,
  allowChatTodo,
  onAttachFileToChat,
  onAttachImageToChat,
  onOpenInSpace,
  onOpenFiles,
  onOpenCatalog,
  onOpenBrowser,
  onOpenChanges,
  onOpenTerminal,
  onOpenLoom2Doc,
  onOpenLoom2Action,
  onOpenGlobalSearch,
  onOpenFile,
  onFileRenamed,
  onFileDeleted,
  onSetTabDirty,
  onUpdateTabTitle,
  onUpdateBrowserUrl,
  onApplyDraft,
  onRejectDraft,
  onApprovePlanReview,
  sidechats,
  onSendSidechatMessage,
  onStopSidechat,
  onCloseSidechat,
  onInsertSidechatReply,
  subagentCollab,
  onCloseTab,
  onRegisterActiveTabSendAction,
}: RightWorkbenchTabBodyProps) {
  const { t } = useT();
  return (
    <div className="rp-body" style={hidden ? { display: "none" } : undefined}>
      {tabs.map((tab) => {
        const isTabActive = visible && activeTabId === tab.id;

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
              />
            );
          }
          return (
            <RightWorkbenchGuide
              key={tab.id}
              tabId={tab.id}
              active={activeTabId === tab.id}
              projectRoot={projectRoot}
              pendingDraftsCount={pendingDrafts.length}
              loom2Docs={loom2Docs}
              onOpenFile={(entry) => onOpenFile(entry, undefined, true)}
              onOpenFiles={onOpenFiles}
              onOpenBrowser={onOpenBrowser}
              onOpenChanges={onOpenChanges}
              onOpenTerminal={onOpenTerminal}
              onOpenLoom2Doc={onOpenLoom2Doc}
              onOpenGlobalSearch={onOpenGlobalSearch}
            />
          );
        }

        if (tab.kind === "catalog") {
          return (
            <div
              key={tab.id}
              className="rp-pane-slot"
              style={{ display: activeTabId === tab.id ? "flex" : "none" }}
            >
              <RightContentCatalog
                projectRoot={projectRoot}
                projectName={projectName}
                loom2Docs={loom2Docs}
                loomCatalog={loomCatalog}
                loom2Actions={loom2Actions}
                activeFilePath={activePreviewPath}
                activeLoom2DocId={activeLoom2DocId}
                activeLoom2ActionId={activeLoom2ActionId}
                fileChangedSignal={fileChangedSignal}
                onOpenFile={onOpenFile}
                onOpenLoom2Doc={(docId, title, anchor) => onOpenLoom2Doc(docId, title, undefined, anchor)}
                onOpenLoom2Action={(actionId, title) => onOpenLoom2Action(actionId, title)}
                onRefreshLoom={onRefreshLoom2}
                onAttachFileToChat={onAttachFileToChat}
                onOpenFileTree={() => onOpenFiles()}
              />
            </div>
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

        if (tab.kind === "loom_note") {
          return <LoomNoteRightTab key={tab.id} active={isTabActive} onOpenCatalog={() => onOpenCatalog()} />;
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
                if (projectRoot && filePath.startsWith(projectRoot.replace(/\/$/, "") + "/")) {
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

        if (tab.kind === "loom2_doc" || tab.kind === "loom2_action") return null;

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
              onOpenLocalFile={(filePath, line) => {
                if (projectRoot && filePath.startsWith(projectRoot.replace(/\/$/, "") + "/")) {
                  onOpenFile(buildFileEntryFromPath(filePath, projectRoot), "preview", false, line);
                }
              }}
              onOpenWebUrl={(url) => onOpenBrowser(url)}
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
              onSendMessage={onSendSidechatMessage ?? (async () => ({ ok: false }))}
              onStop={onStopSidechat ?? (async () => ({ ok: false, stopped: false }))}
              onCloseThread={onCloseSidechat}
              onInsertToComposer={onInsertSidechatReply ?? (() => {})}
              onCloseTab={() => onCloseTab?.(tab.id)}
              onOpenLocalFile={(filePath, line) => {
                if (projectRoot && filePath.startsWith(projectRoot.replace(/\/$/, "") + "/")) {
                  onOpenFile(buildFileEntryFromPath(filePath, projectRoot), "preview", false, line);
                }
              }}
              onOpenWebUrl={(url) => onOpenBrowser(url)}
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
              onInterrupt={subagentCollab?.onInterruptSubagent ?? (async () => ({ ok: false }))}
              onSendMessage={subagentCollab?.onSendSubagentMessage ?? (async () => ({ ok: false }))}
              onCloseTab={() => onCloseTab?.(tab.id)}
              onOpenLocalFile={(filePath, line) => {
                if (projectRoot && filePath.startsWith(projectRoot.replace(/\/$/, "") + "/")) {
                  onOpenFile(buildFileEntryFromPath(filePath, projectRoot), "preview", false, line);
                }
              }}
              onOpenWebUrl={(url) => onOpenBrowser(url)}
            />
          );
        }

        if (tab.kind === "preview" && projectRoot) {
          const tabDrafts = pendingDrafts.filter((d) => d.filePath === tab.entry.path);
          return (
            <ErrorBoundary
              key={tab.id}
              variant="inline"
              resetKey={`${tab.id}:${tab.entry.path}`}
              title={t("dr.body.docError", { name: tab.entry.name })}
            >
              <DocumentPreviewTab
                projectRoot={projectRoot}
                entry={tab.entry}
                initialMode={tab.initialMode}
                initialLine={tab.targetLine}
                lineSeq={tab.lineSeq}
                location={tab.location}
                active={visible && activeTabId === tab.id}
                fileChangedSignal={fileChangedSignal}
                fileDrafts={tabDrafts}
                onRefreshDrafts={onRefreshDrafts}
                inlineAiStatus={inlineAiStatusByFile?.[tab.entry.path] ?? null}
                onInlineAiRewrite={onInlineAiRewrite}
                onOpenInlineAiReply={onOpenInlineAiReply}
                onDirtyChange={(dirty) => onSetTabDirty(tab.id, dirty)}
                onOpenLocalFile={(p) => {
                  if (p.startsWith(projectRoot.replace(/\/$/, "") + "/")) {
                    onOpenFile(buildFileEntryFromPath(p, projectRoot));
                  }
                }}
                onOpenWebUrl={(url) => onOpenBrowser(url)}
                onOpenFileTree={() => onOpenFiles()}
                onOpenCatalog={() => onOpenCatalog()}
                onOpenInSpace={onOpenInSpace}
                onAskAiForSelection={onAskAiForSelection}
              />
            </ErrorBoundary>
          );
        }

        return null;
      })}
    </div>
  );
}
