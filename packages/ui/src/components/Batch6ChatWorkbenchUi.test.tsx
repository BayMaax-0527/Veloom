import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { DEFAULT_NEW_SESSION_TITLE } from "@veloom/shared/CoreTypes.js";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import type * as T from "@veloom/shared/Types.js";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppChatTimeline, type AppChatTimelineProps } from "../app/AppChatTimeline.js";
import { renderAppTimeline } from "../app/AppComposerAndChat.js";
import * as AppTypesModule from "../app/AppTypes.js";
import { type AppNavTab, DEFAULT_PREFERENCES } from "../app/AppTypes.js";
import { registerEmptySessionRightPaneCleaner, useEmptySessionGuard } from "../app/UseAppRestoreSync.js";
import type { AppState } from "../app/UseAppState.js";
import { type UseChatActionsParams, useChatActions } from "../app/UseChatActions.js";
import { createChatSecondaryActions } from "../app/UseChatSecondaryActions.js";
import { type UseChatStreamEventsParams, useChatStreamEvents } from "../app/UseChatStreamEvents.js";
import * as SessionStore from "../app/WorkspaceSessionStorage.js";
import { createMockVeloomClient, installMockVeloomClient } from "../services/VeloomClient.js";
import { ActionCardTail } from "./ActionCardTail.js";
import { ComputerUseAuthCard } from "./ComputerUseAuthCard.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import * as RightWorkbenchGuideModule from "./RightWorkbenchGuide.js";
import { SpaceOrganizerPanel } from "./SpaceOrganizerPanel.js";

function createDeferred<V>() {
  let resolve!: (v: V) => void;
  let reject!: (r?: unknown) => void;
  const promise = new Promise<V>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const noop = () => {};
const noopAsync = async () => {};
const noopTrue = async () => true;
const fill = (keys: string, val: unknown = noop) => Object.fromEntries(keys.split(" ").map((k) => [k, val]));
const ISO = "2026-12-25T00:00:00.000Z";
const makeProj = (id = "proj-1", path = "/workspace/p1"): T.ProjectRecord => ({
  id,
  name: "Project 1",
  path,
  createdAt: ISO,
  lastOpenedAt: ISO,
});
const makeSess = (o: Partial<T.SessionRecord> & { id: string; projectId: string }): T.SessionRecord =>
  ({
    ...fill("thoughtLevel modeId", null),
    title: DEFAULT_NEW_SESSION_TITLE,
    providerId: "api:openai-1",
    modelId: "gpt-5",
    messageCount: 0,
    createdAt: ISO,
    updatedAt: ISO,
    ...o,
  }) as T.SessionRecord;
const makeMsg = (o: Partial<T.MessageRecord> & { id: string; sessionId: string }): T.MessageRecord => ({
  role: "user",
  content: "hello",
  thought: "",
  toolCalls: [],
  providerId: "api:openai-1",
  createdAt: ISO,
  ...o,
});
const putMdDraft = (p: string, content: string, savedAt = Date.now()) =>
  window.localStorage.setItem(`veloom:md-draft:${p}`, JSON.stringify({ content, savedAt }));
const getMdDraft = (p: string) => window.localStorage.getItem(`veloom:md-draft:${p}`);

const TIMELINE_NOOPS =
  "onScroll onScrollToBottom onPreviewMessageImage onOpenLocalFile onOpenWebUrl onOpenInSpace onPreviewArtifact onRegenerate onExportMessageToSpace onDistillToLoom onPermissionDecision onElicitationDecision onOpenExternalUrl";
const ACTIONS_NOOPS =
  "retainUnsent setProviders setProjects setActiveProjectId setSessions setActiveSessionId setSearchQuery setMessages setDraftProviderId setDraftModelId setDraftThoughtLevel setDraftModeId setDraftLoomRef setProviderConfigs setLoadingConfig setInput setAttachments setQuickInput setQuickAttachments setQuickSources setQuickOpen setQuickShowTranscript setQuickPinned setInlineAiTasksByFile setPendingPermissionsBySession setDrafts setErrorText setSessionToast setMessageTarget setShowJumpBottom setShowRightPane setRequestedFilePath recordVisit openSpaceFile openInboxDate focusTodoAction forgetProjectDrafts";

const baseTimeline = (
  sessionId: string,
  onEditResend: (id: string, text: string) => Promise<boolean>
): AppChatTimelineProps =>
  ({
    ...fill(TIMELINE_NOOPS),
    ...fill(
      "activeLiveTurn activeUsage pendingPermission pendingElicitation errorText messageTargetId",
      null
    ),
    ...fill("isStreaming loomEnabled showJumpBottom", false),
    messages: [makeMsg({ id: "m1", sessionId, content: "editable prompt" })],
    activeProject: makeProj(),
    activeSession: makeSess({ id: sessionId, projectId: "proj-1" }),
    chatScrollRef: { current: null },
    chatEndRef: { current: null },
    stickToBottomRef: { current: true },
    getProviderLabel: () => "OpenAI",
    onEditResend,
  }) as unknown as AppChatTimelineProps;

const baseActions = (over: Partial<UseChatActionsParams> = {}): UseChatActionsParams =>
  ({
    ...fill(ACTIONS_NOOPS),
    ...fill(
      "currentThoughtLevel currentModeId draftModelId draftThoughtLevel draftModeId pendingPermission",
      null
    ),
    ...fill("draftLoomRef hasNativeCompactCommand isStreaming", false),
    ...fill("searchQuery input quickInput", ""),
    ...fill("attachments quickAttachments quickSources", []),
    ...fill("visibleModelId currentModelId", "gpt-5"),
    ...fill("currentProviderId draftProviderId", "api:openai-1"),
    ...fill("setNavTab saveBeforeProjectChange", noopTrue),
    ...fill("restoreText restoreQuickText", () => false),
    ...fill("rightTabsByProject spacesByProject", { current: new Map() }),
    activeSession: makeSess({ id: "sess-1", projectId: "proj-1" }),
    access: { grants: new Map(), signals: new Map(), allows: () => true },
    refreshMatterAccess: noopAsync,
    navTab: "chat",
    preferences: {
      ...DEFAULT_PREFERENCES,
      defaultProviderId: "api:openai-1",
      defaultModelId: "gpt-5-mini",
      defaultThoughtLevel: "medium",
      defaultModesByProvider: { "api:openai-1": "plan" },
      defaultLoomReferenceEnabled: true,
    },
    providers: [{ id: "api:openai-1", label: "OpenAI", kind: "api", ready: true, available: true }],
    activeProject: makeProj(),
    activeProjectId: "proj-1",
    activeProjectPathRef: { current: "/workspace/p1" },
    displayedProjectId: { current: "proj-1" },
    sessions: [makeSess({ id: "sess-1", projectId: "proj-1" })],
    activeSessionId: "sess-1",
    activeSessionRef: { current: "sess-1" },
    pendingJumpSessionIdRef: { current: null },
    quickPrompt: () => "",
    inlineAiTasksByFile: {},
    stickToBottomRef: { current: true },
    ...over,
  }) as unknown as UseChatActionsParams;

describe("Batch 6: Chat Actions, Stream Events, Approvals & Client P2/P3", () => {
  let restoreClient: (() => void) | null = null;

  beforeEach(() => {
    setActiveLocale("zh-CN");
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    restoreClient?.();
    restoreClient = null;
    vi.restoreAllMocks();
  });

  it("R1-P2-18: secondary actions recheck isStreamingRef after confirm and timeline resets edit state across sessions", async () => {
    const retrySpy = vi.fn(async () => ({ ok: true }));
    ({ restore: restoreClient } = installMockVeloomClient({ chat: { retryFromMessage: retrySpy } }));
    const isStreamingRef = { current: false };
    const secondary = createChatSecondaryActions({
      ...baseActions(),
      messages: [
        makeMsg({ id: "m1", sessionId: "sess-1", content: "first" }),
        makeMsg({ id: "m2", sessionId: "sess-1", role: "assistant", content: "reply" }),
        makeMsg({ id: "m3", sessionId: "sess-1", content: "second" }),
      ],
      isStreamingRef,
      sendingRef: { current: new Set() },
      compactingSession: false,
      setCompactingSession: noop,
      flashSessionToast: noop,
    });

    render(<ConfirmDialogHost />);
    const pendingRegen = secondary.handleRegenerate("m1");
    await screen.findByRole("dialog");
    isStreamingRef.current = true;
    fireEvent.click(screen.getByRole("button", { name: "备份原对话并继续" }));
    await pendingRegen;
    expect(retrySpy).not.toHaveBeenCalled();

    const deferredEdit = createDeferred<boolean>();
    const onEditResend = vi.fn(() => deferredEdit.promise);
    const { rerender } = render(<AppChatTimeline {...baseTimeline("sess-1", onEditResend)} />);
    fireEvent.click(screen.getByRole("button", { name: "编辑重发" }));
    expect(screen.getByDisplayValue("editable prompt")).toBeTruthy();

    rerender(<AppChatTimeline {...baseTimeline("sess-2", onEditResend)} />);
    expect(screen.queryByDisplayValue("editable prompt")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "编辑重发" }));
    fireEvent.click(screen.getByRole("button", { name: "保存并重发" }));
    rerender(<AppChatTimeline {...baseTimeline("sess-3", onEditResend)} />);
    await act(async () => {
      deferredEdit.resolve(false);
      await deferredEdit.promise;
    });
    expect(screen.queryByDisplayValue("editable prompt")).toBeNull();
  });

  it("R1-P2-19: UseChatStreamEvents awaits navigateRef on browser_open_url and aborts when cancelled", async () => {
    const listeners = new Set<(ev: T.StreamEvent) => void>();
    ({ restore: restoreClient } = installMockVeloomClient({
      chat: {
        onEvent: (cb) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
      },
    }));
    const navDeferred = createDeferred<boolean>();
    const navigateSpy = vi.fn(() => navDeferred.promise);
    const setRightPane = vi.fn();
    const enqueueWebUrl = vi.fn();

    const streamParams = {
      ...fill(
        "setDrafts setSystemTheme setProviderConfigs setSessions setMessages setPluginAuthProbes setInlineAiTasksByFile setErrorText"
      ),
      ...fill("refreshDrafts refreshLoomOverview reloadExtensions", noopAsync),
      activeProjectId: "proj-1",
      activeSessionId: "sess-1",
      currentProviderId: "api:openai-1",
      currentProviderConfig: null,
      activeProjectPathRef: { current: "/workspace/p1" },
      activeSessionRef: { current: "sess-1" },
      searchQueryRef: { current: "" },
      navigateRef: { current: navigateSpy },
      navTabRef: { current: "loom" as AppNavTab },
      setShowRightPane: setRightPane,
      setChatRightPaneOpen: setRightPane,
      enqueueWebUrl,
    } as unknown as UseChatStreamEventsParams;

    renderHook(() => useChatStreamEvents(streamParams));

    act(() => {
      for (const cb of listeners) {
        cb({ type: "turn_started", sessionId: "sess-1", providerId: "api:openai-1", startedAt: Date.now() });
        cb({ type: "browser_open_url", url: "https://example.com/docs" });
      }
    });
    expect(navigateSpy).toHaveBeenCalledWith("chat");
    expect(setRightPane).not.toHaveBeenCalled();

    await act(async () => {
      navDeferred.resolve(false);
      await navDeferred.promise;
    });
    expect(setRightPane).not.toHaveBeenCalled();
    expect(enqueueWebUrl).not.toHaveBeenCalled();
  });

  it("R1-P2-29: ComputerUseAuthCard preserves reject_once and reject_always optionIds", () => {
    const onDecision = vi.fn();
    const req: T.PermissionRequestPayload = {
      sessionId: "s1",
      requestId: "req-cua-1",
      kind: "execute",
      title: "Allow desktop control",
      summary: "Control Calendar",
      cua: { targetApp: "Calendar", highRisk: false },
      options: [
        { optionId: "opt_allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "opt_reject_once", name: "Reject once", kind: "reject_once" },
        { optionId: "opt_reject_always", name: "Reject always", kind: "reject_always" },
      ],
    };

    const pick = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    const u1 = render(<ComputerUseAuthCard request={req} onDecision={onDecision} />);
    pick("拒绝");
    expect(onDecision).toHaveBeenCalledWith("opt_reject_once");
    u1.unmount();

    const u2 = render(
      <ComputerUseAuthCard request={{ ...req, requestId: "req-2" }} onDecision={onDecision} />
    );
    pick("始终拒绝");
    expect(onDecision).toHaveBeenCalledWith("opt_reject_always");
    u2.unmount();

    render(
      <ComputerUseAuthCard
        request={{ ...req, requestId: "req-3", options: [req.options[0]!] }}
        onDecision={onDecision}
      />
    );
    pick("拒绝");
    expect(onDecision).toHaveBeenCalledWith(null);
  });

  it("R1-P2-33: VeloomClient mock deep-merges nested prefs, applies webSearch patches, and returns typed results", async () => {
    const client = createMockVeloomClient();
    await client.settings.setPreferences({
      agent: { customInstructions: "Keep brief", maxToolRounds: 8 },
      budget: { dailyLimitUsd: 5, monthlyLimitUsd: 50 },
      cliOverrides: { codex: { cliPath: "/usr/local/bin/codex" } },
    });
    const merged = await client.settings.setPreferences({
      agent: { autoCompactEnabled: false },
      budget: { pauseBackgroundOnLimit: true },
      cliOverrides: { qwen: { cliPath: "/usr/local/bin/qwen" } },
    });
    expect([
      merged.agent?.customInstructions,
      merged.agent?.autoCompactEnabled,
      merged.budget?.dailyLimitUsd,
      merged.cliOverrides.codex?.cliPath,
      merged.cliOverrides.qwen?.cliPath,
    ]).toEqual(["Keep brief", false, 5, "/usr/local/bin/codex", "/usr/local/bin/qwen"]);

    const ws = await client.webSearch.setConfig({
      preferredChannel: "host",
      providers: { tavily: { enabled: true, apiKey: "tvly-secret-123" } },
    });
    expect([ws.preferredChannel, ws.providers.tavily.enabled, ws.providers.tavily.hasApiKey]).toEqual([
      "host",
      true,
      true,
    ]);

    const profiles = await client.providers.upsertApiProfile({
      id: "openai-work",
      name: "OpenAI Work",
      protocol: "openai-compatible",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      defaultModel: "gpt-5",
      models: ["gpt-5"],
      enabled: true,
    });
    expect(profiles).toHaveLength(1);
    expect((await client.providers.toggleApiProfile("openai-work", false))[0]?.enabled).toBe(false);
    const addedSrc = await client.extensions.addMarketplaceSource({
      name: "Custom",
      url: "https://ex.test/m.json",
    });
    expect(
      (await client.extensions.toggleMarketplaceSource(addedSrc.sources?.[0]?.id ?? "", false))[0]?.enabled
    ).toBe(false);
    expect(await client.settings.cleanupStorage()).toEqual({ ok: true, freedBytes: 0, prunedRuns: 0 });
  });

  it("R2-P2-19, R2-P3-04 & R1-P3-06: UseChatActions guards config updates, cleans project state, resets draft session, and Quick Chat quote focuses quick textarea", async () => {
    const updateDeferred = createDeferred<{
      session: T.SessionRecord;
      config: T.ProviderConfigState | null;
    }>();
    const removeProjectSpy = vi.fn(async () => ({ ok: true }));
    ({ restore: restoreClient } = installMockVeloomClient({
      projects: { list: async () => [makeProj()], remove: removeProjectSpy },
      sessions: {
        list: async () => [makeSess({ id: "sess-1", projectId: "proj-1" })],
        updateConfig: () => updateDeferred.promise,
      },
    }));

    const activeSessionRef = { current: "sess-1" as string | null };
    const spies = Object.fromEntries(
      "setProviderConfigs setErrorText setRightPaneOpenForScope setDraftProviderId setDraftModelId setDraftThoughtLevel setDraftModeId setDraftLoomRef setMessageTarget setActiveSessionId"
        .split(" ")
        .map((k) => [k, vi.fn()])
    );
    SessionStore.saveSessionDraft("proj-1", null, "draft text");
    SessionStore.saveSessionDraft("proj-1", "sess-1", "session text");
    putMdDraft("/workspace/p1/note.md", "note");

    const { result } = renderHook(() => useChatActions(baseActions({ activeSessionRef, ...spies })));

    const modelPromise = result.current.handleSelectModel("gpt-5-pro");
    activeSessionRef.current = "sess-2";
    updateDeferred.resolve({
      session: makeSess({ id: "sess-1", projectId: "proj-1", modelId: "gpt-5-pro" }),
      config: {
        ...fill("modelConfigId thoughtConfigId currentThoughtLevel", null),
        ...fill("models thoughtLevels", []),
        providerId: "api:openai-1",
        currentModelId: "gpt-5-pro",
      } as T.ProviderConfigState,
    });
    await modelPromise;
    expect(spies.setProviderConfigs).not.toHaveBeenCalled();

    act(() => result.current.resetDraftSession());
    const resetCalls: Record<string, unknown> = {
      setDraftProviderId: "api:openai-1",
      setDraftModelId: "gpt-5-mini",
      setDraftThoughtLevel: "medium",
      setDraftModeId: "plan",
      setDraftLoomRef: true,
      setErrorText: null,
      setMessageTarget: null,
      setActiveSessionId: null,
    };
    for (const [k, v] of Object.entries(resetCalls)) expect(spies[k]).toHaveBeenCalledWith(v);

    await act(async () => result.current.handleRemoveProject("proj-1"));
    expect(removeProjectSpy).toHaveBeenCalledWith("proj-1");
    expect(spies.setRightPaneOpenForScope).toHaveBeenCalledWith("chat:draft:proj-1", false);
    expect(spies.setRightPaneOpenForScope).toHaveBeenCalledWith("chat:session:sess-1", false);
    expect(SessionStore.loadSessionDraft("proj-1", null)).toBe("");
    expect(SessionStore.loadSessionDraft("proj-1", "sess-1")).toBe("");
    expect(getMdDraft("/workspace/p1/note.md")).toBeNull();

    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    const setQuickAttachments = vi.fn();
    const fakeApp = {
      ...fill(
        "handleElicitationDecision setPreviewMessageImage handleOpenLocalFile handleOpenWebUrl handlePreviewArtifact setAttachments setQuickInput setInput"
      ),
      ...fill(
        "errorText messageTarget activeLiveTurn pendingPermission pendingElicitation activeUsage",
        null
      ),
      loom: {
        ...fill("handleDistillContentToLoom handleCreateTodoFromMessage"),
        loomEnabled: false,
        refreshLoom2State: noopAsync,
      },
      nav: { openSpaceFile: noop, setNavTab: noopTrue },
      scroll: {
        ...fill("handleChatScroll scrollToBottomNow"),
        ...fill("chatScrollRef chatEndRef", { current: null }),
        showJumpBottom: false,
        stickToBottomRef: { current: true },
      },
      actions: {
        ...fill(
          "handleRegenerate handleJumpToSessionMessage handleForkFromMessage handleExportConversation handlePermissionDecision"
        ),
        ...fill("handleRetryWithModel handleEditResend", noopTrue),
      },
      ...fill("sessions messages", []),
      activeProject: makeProj(),
      activeSession: makeSess({ id: "sess-1", projectId: "proj-1" }),
      activeSessionRef: { current: "sess-1" },
      isStreaming: false,
      pendingElicitationCount: 0,
      getProviderLabel: () => "OpenAI",
      stream: { pendingPermissionsBySession: {} },
      prefs: { preferences: DEFAULT_PREFERENCES },
      agent: { focus: noop, focusWork: noop, refresh: noopAsync },
      agentWorkflow: { workflow: { actionCards: [] }, resolveActionCard: noopAsync },
      setQuickAttachments,
      quickDraftScopeKey: "q",
      draftScopeKey: "d",
    } as unknown as AppState;

    const { container } = render(
      <>
        <div className="vl-main">
          <textarea className="composer-textarea" />
        </div>
        <div id="vl-quick-conversation">
          <textarea className="composer-textarea" />
        </div>
        {renderAppTimeline(fakeApp, true)}
      </>
    );
    const el = renderAppTimeline(fakeApp, true) as {
      props: { children: { props: { onQuoteFollowUp: (q: unknown[]) => void } } };
    };
    const quote = {
      sourceKind: "chat_message",
      sourceId: "m1",
      startOffset: 0,
      endOffset: 5,
      versionDigest: "v1",
      text: "quote",
    };
    el.props.children.props.onQuoteFollowUp([quote]);
    expect(setQuickAttachments).toHaveBeenCalled();
    expect(document.activeElement).toBe(container.querySelector("#vl-quick-conversation .composer-textarea"));
  });

  it("R1-P3-07, R2-P3-04, R2-P3-07 & R4-P3-05: empty session prune, SpaceOrganizerPanel timer cleanup, ActionCardTail × guard, and dead export cleanup", async () => {
    const deleteSpy = vi.fn(async () => ({ ok: true }));
    ({ restore: restoreClient } = installMockVeloomClient({ sessions: { delete: deleteSpy } }));

    const registeredCleaner = vi.fn();
    const unreg = registerEmptySessionRightPaneCleaner(registeredCleaner);
    const emptySess = makeSess({ id: "empty-sess", projectId: "proj-1", messageCount: 0 });
    const { rerender } = renderHook(
      ({ activeSessionId }: { activeSessionId: string | null }) => {
        const [sessions, setSessions] = useState([emptySess]);
        return useEmptySessionGuard({
          ...fill("writeScopedDraft clearDraftAttachments"),
          activeProjectId: "proj-1",
          activeSessionId,
          navTab: "chat",
          sessions,
          setSessions,
          input: "",
          attachments: [],
          readScopedDraft: () => "",
          hasDraftAttachments: () => false,
          streamingSessionIds: new Set(),
        } as unknown as Parameters<typeof useEmptySessionGuard>[0]);
      },
      { initialProps: { activeSessionId: "empty-sess" as string | null } }
    );
    rerender({ activeSessionId: "other-sess" });
    expect(registeredCleaner).toHaveBeenCalledWith("empty-sess");
    expect(deleteSpy).toHaveBeenCalledWith("empty-sess");
    unreg();

    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");
    const orgProps = {
      ...fill("onFolderCreated onEndDrag onClose"),
      project: makeProj(),
      showHidden: false,
      refreshVersion: 0,
      selectedCount: 0,
      draggingPaths: [],
      onMovePaths: noopTrue,
    } as unknown as Parameters<typeof SpaceOrganizerPanel>[0];
    const { unmount } = render(<SpaceOrganizerPanel {...orgProps} />);
    fireEvent.click(screen.getByRole("button", { name: "新建文件夹" }));
    unmount();
    expect(clearTimeoutSpy).toHaveBeenCalled();

    const resolveDeferred = createDeferred<{ ok: boolean; error?: string }>();
    const onResolveCard = vi.fn(() => resolveDeferred.promise);
    const card: T.ActionCardItem = {
      id: "card-1",
      sessionId: "sess-1",
      kind: "open_settings",
      title: "Configure engine",
      status: "pending",
      createdAt: Date.now(),
      actions: [{ id: "act-1", kind: "open_settings", label: "Open" }],
    };
    render(<ActionCardTail cards={[card]} onResolveCard={onResolveCard} />);
    const dismissBtn = screen.getByRole("button", { name: "关闭此操作卡片" });
    fireEvent.click(dismissBtn);
    fireEvent.click(dismissBtn);
    expect(onResolveCard).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveDeferred.reject(new Error("Network error"));
      try {
        await resolveDeferred.promise;
      } catch {}
    });
    expect(await screen.findByRole("alert")).toBeTruthy();

    for (const k of ["NAV_LABEL", "SPACE_LABEL", "estimateConversationTokens"]) {
      expect(k in AppTypesModule).toBe(false);
    }
    expect("GuideCompassGlyph" in RightWorkbenchGuideModule).toBe(false);
  });
});
