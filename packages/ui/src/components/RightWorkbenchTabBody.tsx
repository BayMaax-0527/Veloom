import React from "react";
import type {
  CanvasDraftRecord,
  FileEntry,
  LoomActionItem,
  LoomDocSummaryCard,
  LoomOverview,
  PromptAttachment,
  SearchLocation,
} from "../../../shared/src/Types.js";
import type { DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import { DocumentPreviewTab } from "./DocumentPreviewTab.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { RightTerminalTab } from "./LazyDocumentEditors.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import { RightBrowserTab } from "./RightBrowserTab.js";
import { RightChangesTab } from "./RightChangesTab.js";
import { RightContentCatalog } from "./RightContentCatalog.js";
import { RightLoomV2ActionTab, RightLoomV2DocTab } from "./RightLoomV2Tab.js";
import { RightSearchTab } from "./RightSearchTab.js";
import { ArtifactPreviewTab, LoomNoteRightTab } from "./RightWorkbenchArtifacts.js";
import { RightWorkbenchGuide } from "./RightWorkbenchGuide.js";
import { buildFileEntryFromPath, type RightTabItem } from "./RightWorkbenchTypes.js";
import { WorkspaceFileTree } from "./WorkspaceFileTree.js";

interface RightWorkbenchTabBodyProps {
  tabs: RightTabItem[];
  activeTabId: string;
  visible: boolean;
  projectId: string | null;
  projectRoot: string | null;
  projectName?: string | null;
  loomEnabled: boolean;
  loomProfileId: string | null;
  loomOverview: LoomOverview | null;
  loom2Docs: LoomDocSummaryCard[];
  loom2Actions: LoomActionItem[];
  pendingDrafts: CanvasDraftRecord[];
  activePreviewPath: string | null;
  activeLoomRelPath: string | null;
  activeLoom2DocId: string | null;
  activeLoom2ActionId: string | null;
  fileChangedSignal?: { filePath: string; seq: number } | null;
  inlineAiStatusByFile?: Record<string, DocumentAiStatus>;
  onRefreshLoom?: () => Promise<void> | void;
  onRefreshLoom2?: () => Promise<void> | void;
  onRefreshDrafts: () => Promise<void>;
  onOpenLoomView?: (relativePath?: string, loomId?: string) => void;
  onOpenLoom2DocInMain?: (docId: string) => void;
  onOpenTodoActionInMain?: (actionId: string) => void;
  onInlineAiRewrite?: (payload: {
    filePath: string;
    label: string;
    prompt: string;
  }) => Promise<{ requestId: string; sessionId: string } | null>;
  onOpenInlineAiReply?: (filePath: string) => void;
  onAskAiForSelection: (promptText: string, reference?: PromptAttachment) => void;
  onAttachFileToChat?: (attachment: PromptAttachment) => void;
  onAttachImageToChat?: (attachment: PromptAttachment) => void;
  onOpenInSpace?: (filePath: string) => void;
  onOpenFiles: (replaceGuideId?: string) => void;
  onOpenCatalog: (replaceGuideId?: string) => void;
  onOpenBrowser: (url?: string, replaceGuideId?: string) => void;
  onOpenSearch: (replaceGuideId?: string) => void;
  onOpenChanges: (subTab?: "git" | "drafts", replaceGuideId?: string) => void;
  onOpenTerminal: (replaceGuideId?: string) => void;
  onOpenLoom2Doc: (docId: string, title: string, replaceGuideId?: string) => void;
  onOpenLoom2Action: (actionId: string, title: string, replaceGuideId?: string) => void;
  onOpenLoomFile: (relativePath: string, title?: string, replaceGuideId?: string) => void;
  onOpenFile: (entry: FileEntry, mode?: MarkdownEditorMode, replaceActiveGuide?: boolean, targetLine?: number, location?: SearchLocation) => void;
  onFileRenamed: (oldPath: string, newPath: string, isDirectory: boolean) => void;
  onFileDeleted: (targetPath: string, isDirectory: boolean) => void;
  onSetTabDirty: (tabId: string, dirty: boolean) => void;
  onUpdateTabTitle: (tabId: string, nextTitle: string) => void;
  onUpdateBrowserUrl: (tabId: string, nextUrl: string) => void;
  onApplyDraft: (draft: CanvasDraftRecord) => Promise<void>;
  onRejectDraft: (draftId: string) => Promise<void>;
  onRegisterActiveTabSendAction: (fn: (() => Promise<boolean> | boolean) | null) => void;
}

export function RightWorkbenchTabBody({
  tabs,
  activeTabId,
  visible,
  projectId,
  projectRoot,
  projectName,
  loomEnabled,
  loomProfileId,
  loomOverview,
  loom2Docs,
  loom2Actions,
  pendingDrafts,
  activePreviewPath,
  activeLoomRelPath,
  activeLoom2DocId,
  activeLoom2ActionId,
  fileChangedSignal,
  inlineAiStatusByFile,
  onRefreshLoom,
  onRefreshLoom2,
  onRefreshDrafts,
  onOpenLoomView,
  onOpenLoom2DocInMain,
  onOpenTodoActionInMain,
  onInlineAiRewrite,
  onOpenInlineAiReply,
  onAskAiForSelection,
  onAttachFileToChat,
  onAttachImageToChat,
  onOpenInSpace,
  onOpenFiles,
  onOpenCatalog,
  onOpenBrowser,
  onOpenSearch,
  onOpenChanges,
  onOpenTerminal,
  onOpenLoom2Doc,
  onOpenLoom2Action,
  onOpenLoomFile,
  onOpenFile,
  onFileRenamed,
  onFileDeleted,
  onSetTabDirty,
  onUpdateTabTitle,
  onUpdateBrowserUrl,
  onApplyDraft,
  onRejectDraft,
  onRegisterActiveTabSendAction,
}: RightWorkbenchTabBodyProps) {
  return (
    <div className="rp-body">
      {tabs.map((tab) => {
        const isTabActive = visible && activeTabId === tab.id;

        if (tab.kind === "guide") {
          return (
            <RightWorkbenchGuide
              key={tab.id}
              tabId={tab.id}
              active={activeTabId === tab.id}
              pendingDraftsCount={pendingDrafts.length}
              loom2Docs={loom2Docs}
              loomEnabled={loomEnabled}
              loomOverview={loomOverview}
              onOpenFiles={onOpenFiles}
              onOpenCatalog={onOpenCatalog}
              onOpenBrowser={onOpenBrowser}
              onOpenSearch={onOpenSearch}
              onOpenChanges={onOpenChanges}
              onOpenTerminal={onOpenTerminal}
              onOpenLoom2Doc={onOpenLoom2Doc}
              onOpenLoomFile={onOpenLoomFile}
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
                loomEnabled={loomEnabled}
                loomOverview={loomOverview}
                loom2Docs={loom2Docs}
                loom2Actions={loom2Actions}
                activeFilePath={activePreviewPath}
                activeLoomRelPath={activeLoomRelPath}
                activeLoom2DocId={activeLoom2DocId}
                activeLoom2ActionId={activeLoom2ActionId}
                fileChangedSignal={fileChangedSignal}
                onOpenFile={onOpenFile}
                onOpenLoomFile={(relPath, title) => onOpenLoomFile(relPath, title)}
                onOpenLoom2Doc={(docId, title) => onOpenLoom2Doc(docId, title)}
                onOpenLoom2Action={(actionId, title) => onOpenLoom2Action(actionId, title)}
                onRefreshLoom={async () => {
                  await Promise.all([onRefreshLoom?.(), onRefreshLoom2?.()]);
                }}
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
            <ErrorBoundary key={tab.id} variant="inline" resetKey={tab.id} title="内嵌浏览器标签异常">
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
          return (
            <LoomNoteRightTab
              key={tab.id}
              relativePath={tab.relativePath}
              title={tab.title}
              loomProfileId={tab.loomId}
              active={isTabActive}
              onDirtyChange={(dirty) => onSetTabDirty(tab.id, dirty)}
              onSaved={tab.loomId === loomProfileId ? onRefreshLoom : undefined}
              onOpenLoomView={onOpenLoomView ? (relPath) => onOpenLoomView(relPath, tab.loomId) : undefined}
              onOpenCatalog={() => onOpenCatalog()}
              onAskAiForSelection={onAskAiForSelection}
              onAttachFileToChat={onAttachFileToChat}
              onRegisterSendAction={isTabActive ? onRegisterActiveTabSendAction : undefined}
            />
          );
        }

        if (tab.kind === "search") {
          return (
            <RightSearchTab
              key={tab.id}
              projectRoot={projectRoot}
              active={isTabActive}
              onOpenFileAtLine={(filePath, line, location) => {
                if (projectRoot && filePath.startsWith(projectRoot.replace(/\/$/, "") + "/")) {
                  onOpenFile(buildFileEntryFromPath(filePath, projectRoot), "preview", false, line, location);
                }
              }}
              onRegisterSendAction={isTabActive ? onRegisterActiveTabSendAction : undefined}
              onSendSearchToChat={onAskAiForSelection}
            />
          );
        }

        if (tab.kind === "changes") {
          return (
            <RightChangesTab
              key={tab.id}
              projectRoot={projectRoot}
              active={isTabActive}
              initialSubTab={tab.initialSubTab}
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
            <ErrorBoundary key={tab.id} variant="inline" resetKey={tab.id} title="内置终端面板异常">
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

        if (tab.kind === "loom2_doc" && projectId) {
          return (
            <RightLoomV2DocTab
              key={tab.id}
              projectId={projectId}
              projectRoot={projectRoot}
              docId={tab.docId}
              fallbackTitle={tab.title}
              active={isTabActive}
              onDirtyChange={(dirty) => onSetTabDirty(tab.id, dirty)}
              onSaved={onRefreshLoom2}
              onOpenInLoomMain={onOpenLoom2DocInMain}
              onOpenCatalog={() => onOpenCatalog()}
              onRegisterSendAction={isTabActive ? onRegisterActiveTabSendAction : undefined}
              onSendDocPromptToChat={onAskAiForSelection}
            />
          );
        }

        if (tab.kind === "loom2_action") {
          const matchedAction = loom2Actions.find((a) => a.actionId === tab.actionId) ?? null;
          return (
            <RightLoomV2ActionTab
              key={tab.id}
              action={matchedAction}
              fallbackTitle={tab.title}
              active={isTabActive}
              onOpenInTodoMain={onOpenTodoActionInMain}
              onOpenLoomDoc={(docId, title) => {
                const found = loom2Docs.find((d) => d.docId === docId);
                onOpenLoom2Doc(docId, found?.title || title);
              }}
              onRegisterSendAction={isTabActive ? onRegisterActiveTabSendAction : undefined}
              onSendActionPromptToChat={onAskAiForSelection}
            />
          );
        }

        if (tab.kind === "artifact") {
          return (
            <ArtifactPreviewTab
              key={tab.id}
              lang={tab.lang}
              code={tab.code}
              title={tab.title}
              active={isTabActive}
              onRegisterSendAction={isTabActive ? onRegisterActiveTabSendAction : undefined}
              onSendToChat={onAskAiForSelection}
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
              title={`文档视图「${tab.entry.name}」渲染异常`}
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
