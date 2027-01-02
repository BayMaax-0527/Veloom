import type { VeloomApi } from "@veloom/shared";

/**
 * Minimal-privilege renderer bridge exposed exclusively to detached workbench windows
 * (`--veloom-workbench-window`). Keeps privileged main-only namespaces and host-picker
 * methods out of detached windows while allowing scoped workspace/file inspection.
 */
export function buildDetachedWorkbenchApi(api: VeloomApi) {
  const wb = api.workbench!;
  return {
    workbench: {
      getState: wb.getState,
      syncMainGroup: wb.syncMainGroup,
      detachTabs: wb.detachTabs,
      mergeTabs: wb.mergeTabs,
      dockWindow: wb.dockWindow,
      closeEmptyWindow: wb.closeEmptyWindow,
      openFileInDetachedWindow: wb.openFileInDetachedWindow,
      findDetachedFile: wb.findDetachedFile,
      consumeTransfer: wb.consumeTransfer,
      forwardToMainChat: wb.forwardToMainChat,
      reportDropZones: wb.reportDropZones,
      dragStart: wb.dragStart,
      dragMove: wb.dragMove,
      dragEnd: wb.dragEnd,
      moveWindow: wb.moveWindow,
      toggleMaximizeWindow: wb.toggleMaximizeWindow,
      requestCloseWindow: wb.requestCloseWindow,
      listWindows: wb.listWindows,
      onStateUpdated: wb.onStateUpdated,
      onDropTargetUpdated: wb.onDropTargetUpdated,
      onWindowCommand: wb.onWindowCommand,
    },
    files: {
      list: api.files.list,
      inspectProjectFile: api.files.inspectProjectFile,
      listProjectFiles: api.files.listProjectFiles,
      readText: api.files.readText,
      readImageDataUrl: api.files.readImageDataUrl,
      fetchRemoteImageDataUrl: api.files.fetchRemoteImageDataUrl,
      saveImageAsset: api.files.saveImageAsset,
      promoteToolScreenshotToProject: api.files.promoteToolScreenshotToProject,
      writeText: api.files.writeText,
      createText: api.files.createText,
      createDir: api.files.createDir,
      renameItem: api.files.renameItem,
      moveItems: api.files.moveItems,
      duplicateItem: api.files.duplicateItem,
      deleteItem: api.files.deleteItem,
      importFiles: api.files.importFiles,
      pickLocalAttachments: api.files.pickLocalAttachments,
      revealInFinder: api.files.revealInFinder,
      openExternalUrl: api.files.openExternalUrl,
      saveExportFile: api.files.saveExportFile,
      exportMarkdownTableXlsx: api.files.exportMarkdownTableXlsx,
      exportHtmlToPdf: api.files.exportHtmlToPdf,
      exportHtmlToPng: api.files.exportHtmlToPng,
      serveHtmlPreview: api.files.serveHtmlPreview,
      readSpreadsheet: api.files.readSpreadsheet,
      readOfficePreview: api.files.readOfficePreview,
      inspectZipEntries: api.files.inspectZipEntries,
      extractZipToSubfolder: api.files.extractZipToSubfolder,
      mergeFilesToPdf: api.files.mergeFilesToPdf,
      packCleanZip: api.files.packCleanZip,
      inspectPdf: api.files.inspectPdf,
      editPdf: api.files.editPdf,
      editOffice: api.files.editOffice,
      watchFile: api.files.watchFile,
      unwatchFile: api.files.unwatchFile,
      setActiveCanvas: api.files.setActiveCanvas,
      listDrafts: api.files.listDrafts,
      applyDraft: api.files.applyDraft,
      resolveDraft: api.files.resolveDraft,
      rejectDraft: api.files.rejectDraft,
      searchContent: api.files.searchContent,
    },
    git: api.git,
    terminal: api.terminal,
    surface: api.surface,
    speech: api.speech
      ? {
          getStatus: api.speech.getStatus,
          checkMicPermission: api.speech.checkMicPermission,
          startSession: api.speech.startSession,
          pushAudioChunk: api.speech.pushAudioChunk,
          stopSession: api.speech.stopSession,
          cancelSession: api.speech.cancelSession,
          openSettings: api.speech.openSettings,
          transcribeWorkspaceMedia: api.speech.transcribeWorkspaceMedia,
          cancelFileTranscribe: api.speech.cancelFileTranscribe,
          ingestDocToLoomi: api.speech.ingestDocToLoomi,
          onInstallProgress: api.speech.onInstallProgress,
          onSessionEvent: api.speech.onSessionEvent,
          onFileTranscribeProgress: api.speech.onFileTranscribeProgress,
        }
      : undefined,
    browserBridge: api.browserBridge,
    agent: {
      getWorkflowState: api.agent.getWorkflowState,
      resolvePlanReview: api.agent.resolvePlanReview,
      onWorkflowUpdated: api.agent.onWorkflowUpdated,
      createSidechat: api.agent.createSidechat,
      sendSidechatMessage: api.agent.sendSidechatMessage,
      stopSidechat: api.agent.stopSidechat,
      listSidechats: api.agent.listSidechats,
      closeSidechat: api.agent.closeSidechat,
      onSidechatEvent: api.agent.onSidechatEvent,
      listSubagents: api.agent.listSubagents,
      interruptSubagent: api.agent.interruptSubagent,
      sendSubagentMessage: api.agent.sendSubagentMessage,
      onSubagentsUpdated: api.agent.onSubagentsUpdated,
    },
    quickInbox: api.quickInbox
      ? {
          submit: api.quickInbox.submit,
        }
      : undefined,
    loom2: api.loom2
      ? {
          core: {
            overview: api.loom2.core?.overview,
          },
          createManualTodo: api.loom2.createManualTodo,
        }
      : undefined,
    chat: {
      onEvent: api.chat.onEvent,
    },
    settings: {
      getPreferences: api.settings.getPreferences,
      onLocaleChanged: api.settings.onLocaleChanged,
    },
    diagnostics: api.diagnostics,
  };
}
