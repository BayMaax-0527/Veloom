import { t } from "@veloom/shared/I18n.js";
import { SurfaceReferenceBar } from "../components/surface/SurfaceReferenceBar.js";
import { chatScope } from "../components/surface/SurfaceReferences.js";
import { isPluginCompatibleWithEngine } from "@veloom/shared/Types.js";
import type React from "react";
import { AuthAlertPill } from "../components/AuthAlertPill.js";
import { ChatWelcomeHero } from "../components/ChatWelcomeHero.js";
import { Composer } from "../components/Composer.js";
import { ComposerFollowUpQueue } from "../components/ComposerFollowUpQueue.js";
import { ErrorBoundary } from "../components/ErrorBoundary.js";
import { LibrarySuggestion } from "../components/LibrarySuggestion.js";
import { pushFloatingToast } from "../components/FloatingToast.js";
import { TaskMenuContext } from "../components/TaskAccessMenu.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { AppChatTimeline } from "./AppChatTimeline.js";
import type { AppState } from "./UseAppState.js";
import { useT } from "./UseLocale.js";

export interface QuickComposerSlots {
  sources?: React.ReactNode;
  options?: React.ReactNode;
  collapse?: React.ReactNode;
}

export function renderAppComposer(
  app: AppState,
  inline: boolean,
  hero = false,
  quickMode?: "bar" | "panel",
  quickSlots?: QuickComposerSlots
): React.ReactNode {
  const {
    prefs,
    ext,
    loom,
    stream,
    nav,
    actions,
    chatMemory,
    providers,
    activeProject,
    activeProjectId,
    sessions,
    activeSession,
    activeSessionId,
    currentProviderId,
    currentModelId,
    currentThoughtLevel,
    currentModeId,
    currentProviderConfig,
    draftLoomRef,
    loadingConfig,
    isStreaming,
    input,
    setInput,
    attachments,
    setAttachments,
    quickInput,
    setQuickInput,
    quickAttachments,
    setQuickAttachments,
    quickSources,
    settingsOpen,
    navTab,
  } = app;
  const canReference = activeSessionId
    ? activeSession?.id === activeSessionId &&
      activeSession.projectId === activeProjectId &&
      !!activeSession.loomReferenceEnabled
    : !activeSession && draftLoomRef;
  const state = loom.loom2Snapshot;
  const visibleModel = currentModelId ?? currentProviderConfig?.currentModelId ?? null;

  return (
    <ErrorBoundary variant="inline" resetKey={activeSessionId ?? "composer"} title={t("ah.err.composer")}>
      <TaskMenuContext.Provider value={app.taskMenu}>
        <Composer
          variant={hero ? "hero" : "docked"}
          quickMode={quickMode}
          quickSourcesSlot={
            <>
              {quickSlots?.sources}
              {activeSessionId && <SurfaceReferenceBar scope={chatScope(activeSessionId, inline)} />}
            </>
          }
          quickOptionsSlot={quickSlots?.options}
          quickCollapseSlot={quickSlots?.collapse}
          followUpQueueSlot={
            !inline ? (
              <ComposerFollowUpQueue
                items={chatMemory.activeQueuedItems}
                onEdit={chatMemory.editQueuedFollowUp}
                onRemove={chatMemory.removeQueuedFollowUp}
              />
            ) : undefined
          }
          autoFocus={quickMode === "bar"}
          placeholder={
            quickMode === "bar"
              ? quickSources.some((s) => s.reference?.promptIntent === "create")
                ? t("ah.composer.quickPlaceholderCreate")
                : quickSources.some((s) => s.kind === "todo")
                  ? t("ah.composer.quickPlaceholderTodo")
                  : t("ah.composer.quickPlaceholderDefault")
              : undefined
          }
          showContextBar={!inline && !activeProject}
          acceptDocumentDrop={inline ? nav.quickVisible && !settingsOpen : navTab === "chat" && !settingsOpen}
          value={inline ? quickInput : input}
          onChange={inline ? setQuickInput : setInput}
          draftScopeKey={inline ? app.quickDraftScopeKey : app.draftScopeKey}
          readScopedDraft={inline ? app.readQuickScopedDraft : app.readScopedDraft}
          onChangeScopedDraft={inline ? app.writeQuickScopedDraft : app.writeScopedDraft}
          attachments={inline ? quickAttachments : attachments}
          onChangeAttachments={inline ? setQuickAttachments : setAttachments}
          projectRoot={activeProject?.path ?? null}
          projectName={activeProject?.name ?? null}
          onPickProject={() => void actions.handlePickProject()}
          loomEnabled={loom.loomEnabled}
          loomOverview={loom.loomOverview}
          loomSpaceDir={loom.loom2Snapshot?.spaceDir ?? null}
          loomDocs={loom.loom2Snapshot?.docs ?? []}
          libraryState={state}
          librarySuggestion={
            !inline &&
            canReference &&
            activeProjectId &&
            activeProject?.id === activeProjectId &&
            state && (
              <LibrarySuggestion
                key={JSON.stringify([activeSessionId, activeProjectId, state.options.revision])}
                state={state}
                input={input}
                projectId={activeProjectId}
                providerId={currentProviderId}
                modelId={visibleModel}
                blocked={isStreaming || loadingConfig || !!attachments.length || !!actions.sendingKey}
                onPick={(item) => setAttachments((prev) => (prev.length ? prev : [item]))}
              />
            )
          }
          loomReferenceEnabled={canReference}
          onToggleLoomReference={() => void actions.handleToggleLoomReference()}
          availableCommands={
            activeSessionId && stream.commandsBySession[activeSessionId]?.providerId === currentProviderId
              ? stream.commandsBySession[activeSessionId]!.commands
              : (currentProviderConfig?.commands ?? [])
          }
          skills={ext.skills.filter((skill) =>
            isPluginCompatibleWithEngine(skill.engineScope, currentProviderId)
          )}
          promptTemplates={prefs.preferences.promptTemplates ?? []}
          sessions={sessions}
          activeSessionId={activeSessionId}
          providers={providers}
          providerId={currentProviderId}
          config={currentProviderConfig}
          selectedModelId={currentModelId}
          selectedThoughtLevel={currentThoughtLevel}
          selectedModeId={currentModeId}
          loadingConfig={loadingConfig}
          isStreaming={isStreaming}
          contextSources={inline ? quickSources : undefined}
          sending={actions.sendingKey === (activeSessionId ?? "new:" + (activeProjectId ?? "personal"))}
          enterKeyMode={prefs.preferences.enterKeyMode}
          onSelectProvider={(id) => void actions.handleSelectProvider(id)}
          onSelectModel={(modelId) => void actions.handleSelectModel(modelId)}
          onSelectThoughtLevel={(level) => void actions.handleSelectThoughtLevel(level)}
          onSelectMode={(modeId) => void actions.handleSelectMode(modeId)}
          onOpenEngineSettings={() => {
            app.openSettings("providers", { providersTab: "acp" });
          }}
          onOpenSpeechSettings={() => {
            app.openSettings("chat");
          }}
          onSend={() => void actions.handleSend(inline)}
          onQueueSend={!inline ? chatMemory.enqueueFollowUp : undefined}
          onCancel={() => activeSessionId && void window.veloom.chat.cancel(activeSessionId)}
        />
      </TaskMenuContext.Provider>
    </ErrorBoundary>
  );
}

export function renderAppTimeline(app: AppState, inline = false): React.ReactNode {
  const {
    loom,
    nav,
    scroll,
    actions,
    activeProject,
    activeSession,
    messages,
    errorText,
    messageTarget,
    activeLiveTurn,
    isStreaming,
    pendingPermission,
    pendingElicitation,
    pendingElicitationCount,
    handleElicitationDecision,
    activeUsage,
    setPreviewMessageImage,
    handleOpenLocalFile,
    handleOpenWebUrl,
    handlePreviewArtifact,
    getProviderLabel,
  } = app;

  return (
    <ErrorBoundary
      variant="panel"
      resetKey={activeSession?.id ?? "chat-timeline"}
      title={t("ah.err.timeline")}
    >
      <AppChatTimeline
        inline={inline}
        messages={messages}
        activeLiveTurn={activeLiveTurn}
        activeUsage={activeUsage}
        activeProject={activeProject}
        activeSession={activeSession}
        pendingPermission={pendingPermission}
        pendingElicitation={pendingElicitation}
        pendingElicitationCount={pendingElicitationCount}
        cuaMonitor={app.cuaMonitor}
        isStreaming={isStreaming}
        loomEnabled={loom.loomEnabled}
        errorText={errorText}
        showJumpBottom={scroll.showJumpBottom}
        messageTargetId={messageTarget?.id ?? null}
        chatScrollRef={scroll.chatScrollRef}
        chatEndRef={scroll.chatEndRef}
        stickToBottomRef={scroll.stickToBottomRef}
        getProviderLabel={getProviderLabel}
        onScroll={scroll.handleChatScroll}
        onScrollToBottom={scroll.scrollToBottomNow}
        onPreviewMessageImage={setPreviewMessageImage}
        onOpenLocalFile={handleOpenLocalFile}
        onOpenWebUrl={handleOpenWebUrl}
        onOpenInSpace={nav.openSpaceFile}
        onPreviewArtifact={handlePreviewArtifact}
        surface={{
          quick: inline,
          draftKey: inline ? app.quickDraftScopeKey : app.draftScopeKey,
          prefill: (text) => {
            if (app.activeSessionRef.current !== activeSession?.id) return false;
            (inline ? app.setQuickInput : app.setInput)((prev) => (prev ? prev + "\n" + text : text));
            requestAnimationFrame(() =>
              document
                .querySelector<HTMLTextAreaElement>(
                  inline ? "#vl-quick-conversation .composer-textarea" : ".vl-main .composer-textarea"
                )
                ?.focus()
            );
          },
          allowChatTodo: loom.loomEnabled,
        }}
        onRegenerate={(id) => void actions.handleRegenerate(id)}
        onRetryWithModel={actions.handleRetryWithModel}
        onJumpToSessionMessage={actions.handleJumpToSessionMessage}
        sessionsCount={app.sessions.length}
        onEditResend={actions.handleEditResend}
        onForkFromMessage={(id) => void actions.handleForkFromMessage(id)}
        onExportMessageToSpace={(id) => void actions.handleExportConversation(id)}
        onDistillToLoom={loom.handleDistillContentToLoom}
        onOpenLoomDoc={(docId) => {
          loom.setLoomSubView("docs");
          loom.setLoomSelectedDocId(docId);
          void nav.setNavTab("loom").then((ok) => {
            if (!ok) return;
            if (docId.startsWith("card:")) {
              app.agent.focus({ cardId: docId.slice("card:".length) });
            } else if (docId && !docId.startsWith("fact:") && !docId.startsWith("turn:")) {
              app.agent.focusWork(docId);
            } else {
              app.agent.focus(undefined);
            }
            app.setShowRightPane(true);
          });
        }}
        onCreateTodoFromMessage={(content, title, domain) =>
          void loom.handleCreateTodoFromMessage(content, title, domain)
        }
        defaultQuoteDomain={app.prefs.preferences.agent?.defaultTodoDomain ?? "work"}
        onQuoteFollowUp={(quotes) => {
          const setter = inline ? app.setQuickAttachments : app.setAttachments;
          setter((prev) => {
            const existing = new Set(
              prev.flatMap((item) =>
                item.kind === "quote" && item.quote
                  ? [
                      `${item.quote.sourceKind}:${item.quote.sourceId}:${item.quote.startOffset}:${item.quote.endOffset}:${item.quote.versionDigest}`,
                    ]
                  : []
              )
            );
            const additions = quotes
              .filter(
                (q) =>
                  !existing.has(
                    `${q.sourceKind}:${q.sourceId}:${q.startOffset}:${q.endOffset}:${q.versionDigest}`
                  )
              )
              .map((q) => ({
                id: `quote-${crypto.randomUUID()}`,
                kind: "quote" as const,
                name: q.text.split("\n")[0]?.slice(0, 36) || q.sourceTitle || t("ah.quote.defaultName"),
                quote: q,
              }));
            return additions.length ? [...prev, ...additions] : prev;
          });
          requestAnimationFrame(() =>
            document.querySelector<HTMLTextAreaElement>(".vl-main .composer-textarea")?.focus()
          );
        }}
        onSaveQuote={async (quote, target, domain) => {
          const client = getVeloomClient();
          const res = await client.loom2.core.saveQuote({
            requestId: crypto.randomUUID(),
            target,
            domain,
            projectId: activeProject?.id,
            quote,
          });
          if (!res.ok) {
            pushFloatingToast(res.error || t("ah.quote.saveFailed"));
            return;
          }
          void loom.refreshLoom2State();
          void app.agent.refresh();
          pushFloatingToast(
            target === "todo"
              ? t(domain === "personal" ? "ah.quote.savedPersonalTodo" : "ah.quote.savedWorkTodo")
              : t(domain === "personal" ? "ah.quote.savedPersonalLoomi" : "ah.quote.savedWorkLoomi")
          );
        }}
        onPermissionDecision={(optionId) => void actions.handlePermissionDecision(optionId)}
        onElicitationDecision={handleElicitationDecision}
        onOpenExternalUrl={async (url) => {
          const res = await window.veloom.files.openExternalUrl(url);
          return Boolean(res?.ok);
        }}
      />
    </ErrorBoundary>
  );
}

export function AppChatMainStage({ app }: { app: AppState }) {
  useT();
  const { messages, isStreaming, loom, ext, nav } = app;
  const openAuthTarget = (target: { kind: "plugins"; pluginKey: string } | { kind: "loom_connectors" }) => {
    if (target.kind === "plugins") {
      nav.openPluginView({ kind: "detail", itemKey: target.pluginKey });
    } else {
      void nav.setNavTab("loom").then((ok) => {
        if (!ok) return;
        app.requestScope((v) => v + 1);
      });
    }
  };

  if (messages.length === 0 && !isStreaming) {
    return (
      <ChatWelcomeHero
        app={app}
        composerSlot={renderAppComposer(app, false, true)}
        onOpenAuthTarget={openAuthTarget}
      />
    );
  }

  return (
    <>
      {renderAppTimeline(app, false)}
      <AuthAlertPill
        refreshSignal={loom.loom2RefreshSignal}
        pluginAuthProbes={ext.pluginAuthProbes}
        onOpenTarget={openAuthTarget}
      />
      {renderAppComposer(app, false)}
    </>
  );
}
