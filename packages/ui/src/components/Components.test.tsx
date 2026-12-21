import { chatScope, references, removeReferences, stageReference } from "./surface/SurfaceReferences.js";
import { parseSurfaceSpec } from "@veloom/shared/surface/SurfaceProtocol.js";
import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Popover } from "../primitives/Popover.js";
import {
  createEmptyCoreState,
  installMockVeloomClient,
  VeloomClientProvider,
} from "../services/VeloomClient.js";
import { BudgetNotice } from "./BudgetNotice.js";
import { confirmAction, ConfirmDialogHost } from "./ConfirmDialog.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { OnboardingWizard } from "./OnboardingWizard.js";
import { PluginsHttpMcpAuthFields } from "./PluginsMcpAuthFields.js";
import { PluginAvatar } from "./PluginsSidebar.js";
import { RightContentCatalog } from "./RightContentCatalog.js";
import { useChatSessionMemory, useChatText } from "../app/UseChatSessionMemory.js";
import { SettingsCliAuthPanel } from "./SettingsCliAuthPanel.js";
import { useSpeechRecorder } from "./UseSpeechRecorder.js";
import { SPACE_FILE_CATEGORIES } from "./SpaceViewHelpers.js";

afterEach(() => {
  cleanup();
});

describe("Veloom production UI components (Wave 5)", () => {
  it("ConfirmDialogHost renders primitive capsule buttons and resolves accept/cancel promises", async () => {
    render(<ConfirmDialogHost />);

    const pending = confirmAction({
      title: "确认归档",
      description: "归档后可随时在侧栏恢复",
      confirmLabel: "归档",
      cancelLabel: "取消",
      tone: "danger",
    });

    const confirmBtn = await screen.findByRole("button", { name: "归档" });
    expect(confirmBtn.hasAttribute("data-vl-primitive")).toBe(true);
    fireEvent.click(confirmBtn);
    await expect(pending).resolves.toBe(true);
  });

  it("ErrorBoundary catches render errors and forwards telemetry to diagnostics.reportRendererError", async () => {
    const reportSpy = vi.fn(async () => ({ ok: true }));
    const { restore } = installMockVeloomClient({
      diagnostics: { reportRendererError: reportSpy },
    });
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    function Boom(): never {
      throw new Error("boom-test-error");
    }

    try {
      render(
        <ErrorBoundary variant="panel" title="测试面板">
          <Boom />
        </ErrorBoundary>
      );

      expect(screen.getByRole("alert")).toBeTruthy();
      expect(screen.getByText("测试面板")).toBeTruthy();
      expect(reportSpy).toHaveBeenCalledTimes(1);
      expect(reportSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          source: "error-boundary",
          message: expect.stringContaining("boom-test-error"),
        })
      );
    } finally {
      consoleSpy.mockRestore();
      restore();
    }
  });

  it("OnboardingWizard loads overview via VeloomClient and resets to step 1 on reopen", async () => {
    const baseState = createEmptyCoreState();
    const overviewSpy = vi.fn(async () => ({
      ...baseState,
      options: {
        ...baseState.options,
        enabled: true,
        revision: 2,
        selection: {
          ...baseState.options.selection,
          name: "Alex",
          role: "Lead",
        },
      },
    }));
    const { client, restore } = installMockVeloomClient({
      loom2: { core: { overview: overviewSpy } },
    });

    try {
      const baseProps = {
        providers: [],
        activeProject: null,
        onOpenSettingsProviders: vi.fn(),
        onPickProject: vi.fn(async () => {}),
        onComplete: vi.fn(async () => {}),
        onClose: vi.fn(),
      };
      const { rerender } = render(
        <VeloomClientProvider client={client}>
          <OnboardingWizard open={true} {...baseProps} />
        </VeloomClientProvider>
      );

      await waitFor(() => expect(overviewSpy).toHaveBeenCalledTimes(1));
      const step2Tab = screen.getByRole("tab", { name: "工作区与偏好" });
      fireEvent.click(step2Tab);
      expect(step2Tab.getAttribute("aria-selected")).toBe("true");

      // Close and reopen -> step must reset cleanly to step 1
      rerender(
        <VeloomClientProvider client={client}>
          <OnboardingWizard open={false} {...baseProps} />
        </VeloomClientProvider>
      );
      rerender(
        <VeloomClientProvider client={client}>
          <OnboardingWizard open={true} {...baseProps} />
        </VeloomClientProvider>
      );

      const step1Tab = await screen.findByRole("tab", { name: "连接引擎" });
      expect(step1Tab.getAttribute("aria-selected")).toBe("true");
    } finally {
      restore();
    }
  });

  it("OnboardingWizard preserves step 2 on folder pick, finishes cleanly when Loom stays off, and enables Loom explicitly on opt-in", async () => {
    const baseState = createEmptyCoreState();
    let loomEnabled = false;
    let revision = 1;
    const overviewSpy = vi.fn(async () => ({
      ...baseState,
      options: {
        ...baseState.options,
        enabled: loomEnabled,
        revision,
      },
    }));
    const setEnabledSpy = vi.fn(async (next: boolean) => {
      loomEnabled = next;
      revision += 1;
    });
    const configureSpy = vi.fn(async () => {});
    const onCompleteSpy = vi.fn(async () => {});
    const { client, restore } = installMockVeloomClient({
      loom2: {
        core: {
          overview: overviewSpy,
          setEnabled: setEnabledSpy,
          configure: configureSpy,
        },
      },
    });

    try {
      const baseProps = {
        providers: [],
        onOpenSettingsProviders: vi.fn(),
        onPickProject: vi.fn(async () => {}),
        onComplete: onCompleteSpy,
        onClose: vi.fn(),
      };
      const { rerender } = render(
        <VeloomClientProvider client={client}>
          <OnboardingWizard open={true} activeProject={null} {...baseProps} />
        </VeloomClientProvider>
      );
      await waitFor(() => expect(overviewSpy).toHaveBeenCalledTimes(1));

      // Move to step 2 and simulate picking a folder -> must stay on step 2 without resetting
      fireEvent.click(screen.getByRole("tab", { name: "工作区与偏好" }));
      const pickedProject = {
        id: "proj-1",
        name: "Demo",
        path: "/tmp/demo",
        createdAt: "2026-12-15T00:00:00Z",
        lastOpenedAt: "2026-12-15T00:00:00Z",
      };
      rerender(
        <VeloomClientProvider client={client}>
          <OnboardingWizard open={true} activeProject={pickedProject} {...baseProps} />
        </VeloomClientProvider>
      );
      expect(screen.getByRole("tab", { name: "工作区与偏好" }).getAttribute("aria-selected")).toBe("true");

      // Advance to step 3 without turning Loomi on -> finish succeeds without calling configure
      fireEvent.click(screen.getByRole("tab", { name: "Loomi 设置" }));
      fireEvent.click(screen.getByRole("button", { name: /完成并开始使用/ }));
      await waitFor(() => expect(onCompleteSpy).toHaveBeenCalledTimes(1));
      expect(setEnabledSpy).not.toHaveBeenCalled();
      expect(configureSpy).not.toHaveBeenCalled();

      // Reopen, explicitly enable Loomi on step 3, fill name, and finish -> calls setEnabled(true) + fresh revision configure
      rerender(
        <VeloomClientProvider client={client}>
          <OnboardingWizard open={false} activeProject={pickedProject} {...baseProps} />
        </VeloomClientProvider>
      );
      rerender(
        <VeloomClientProvider client={client}>
          <OnboardingWizard open={true} initialStep={3} activeProject={pickedProject} {...baseProps} />
        </VeloomClientProvider>
      );
      await waitFor(() => expect(overviewSpy).toHaveBeenCalledTimes(2));
      fireEvent.click(screen.getByRole("switch", { name: "启用 Loomi" }));
      const nameInput = screen.getByPlaceholderText("留空也可以，随时对话告诉它");
      fireEvent.change(nameInput, { target: { value: "陈澈" } });
      fireEvent.click(screen.getByRole("button", { name: /和 Loomi 打个招呼/ }));

      await waitFor(() => expect(configureSpy).toHaveBeenCalledTimes(1));
      expect(setEnabledSpy).toHaveBeenCalledWith(true);
      expect(configureSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "陈澈",
          captures: true,
          autoProjectChats: true,
          automation: expect.objectContaining({ digestTime: "09:00" }),
        }),
        2
      );
    } finally {
      restore();
    }
  });

  it("Popover portal mounts dialog into document.body outside overflow:hidden containers", () => {
    const { container } = render(
      <div style={{ overflow: "hidden" }} data-testid="clip-parent">
        <Popover
          open={true}
          portal={true}
          ariaLabel="Portal 浮层"
          trigger={({ toggle, open: _open, ...aria }) => (
            <button type="button" onClick={toggle} {...aria}>
              打开
            </button>
          )}
        >
          <span>浮层正文</span>
        </Popover>
      </div>
    );

    const dialog = screen.getByRole("dialog", { name: "Portal 浮层" });
    const clipParent = container.querySelector('[data-testid="clip-parent"]')!;
    expect(clipParent.contains(dialog)).toBe(false);
    expect(document.body.contains(dialog)).toBe(true);
  });

  it("BudgetNotice renders danger alert with primitive Icon when daily budget is exceeded", () => {
    render(
      <BudgetNotice
        status={{
          dailyLimitUsd: 5,
          monthlyLimitUsd: 50,
          todayUsd: 6.2,
          monthUsd: 12.4,
          todayUnverified: 0,
          monthUnverified: 0,
          dailyExceeded: true,
          monthlyExceeded: false,
          pauseBackgroundOnLimit: true,
        }}
      />
    );
    expect(screen.getByRole("alert").textContent).toContain("今日费用已达上限");
  });

  it("RightContentCatalog aligns all 6 file categories and classification rules with SpaceViewHelpers SSOT", async () => {
    const sampleFiles = [
      {
        name: "spec.markdown",
        path: "/demo/spec.markdown",
        relativePath: "spec.markdown",
        ext: ".markdown",
        size: 120,
        isDirectory: false,
        mtimeMs: 1,
      },
      {
        name: "plan.vmap",
        path: "/demo/plan.vmap",
        relativePath: "plan.vmap",
        ext: ".vmap",
        size: 120,
        isDirectory: false,
        mtimeMs: 1,
      },
      {
        name: "brief.docx",
        path: "/demo/brief.docx",
        relativePath: "brief.docx",
        ext: ".docx",
        size: 120,
        isDirectory: false,
        mtimeMs: 1,
      },
      {
        name: "metrics.tsv",
        path: "/demo/metrics.tsv",
        relativePath: "metrics.tsv",
        ext: ".tsv",
        size: 120,
        isDirectory: false,
        mtimeMs: 1,
      },
      {
        name: "cover.png",
        path: "/demo/cover.png",
        relativePath: "cover.png",
        ext: ".png",
        size: 120,
        isDirectory: false,
        mtimeMs: 1,
      },
      {
        name: "script.ts",
        path: "/demo/script.ts",
        relativePath: "script.ts",
        ext: ".ts",
        size: 120,
        isDirectory: false,
        mtimeMs: 1,
      },
    ];
    const { restore } = installMockVeloomClient({
      files: { listProjectFiles: vi.fn(async () => sampleFiles) },
    });
    try {
      const { container } = render(
        <RightContentCatalog projectRoot="/demo" projectName="测试" onOpenFile={vi.fn()} />
      );
      await waitFor(() => {
        const labels = Array.from(container.querySelectorAll(".rcat-cat-label")).map((el) =>
          el.textContent?.trim()
        );
        expect(labels).toEqual(SPACE_FILE_CATEGORIES.map((c) => c.label));
      });
    } finally {
      restore();
    }
  });

  it("PluginAvatar routes remote HTTPS icons through veloom-media local cache while preserving inline data URIs", () => {
    const { restore } = installMockVeloomClient();
    try {
      const { container } = render(
        <PluginAvatar
          name="Notion"
          logoUrl="https://cdn.example.com/notion.png"
          logoFallbacks={["https://www.google.com/s2/favicons?domain=notion.so&sz=128"]}
          size={36}
        />
      );
      const img = container.querySelector("img");
      expect(img).not.toBeNull();
      const src = img?.getAttribute("src") ?? "";
      expect(src.startsWith("veloom-media://plugin-icon/?")).toBe(true);
      const parsed = new URL(src);
      expect(parsed.searchParams.get("u")).toBe("https://cdn.example.com/notion.png");
      expect(parsed.searchParams.getAll("fb")).toEqual([
        "https://www.google.com/s2/favicons?domain=notion.so&sz=128",
      ]);

      const inlineData = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
      const { container: inlineContainer } = render(
        <PluginAvatar
          name="Inline"
          logoUrl={inlineData}
          logoFallbacks={["https://cdn.example.com/fallback.png"]}
          size={36}
        />
      );
      const inlineImg = inlineContainer.querySelector("img");
      expect(inlineImg?.getAttribute("src")).toBe(inlineData);

      // Once loaded, remounting the same cached proxy URL starts synchronously loaded (no tab-switch flash)
      if (img) fireEvent.load(img);
      const { container: remounted } = render(
        <PluginAvatar
          name="Notion"
          logoUrl="https://cdn.example.com/notion.png"
          logoFallbacks={["https://www.google.com/s2/favicons?domain=notion.so&sz=128"]}
          size={36}
        />
      );
      expect(remounted.querySelector("img")?.className).toContain("loaded");
    } finally {
      restore();
    }
  });

  it("PluginsHttpMcpAuthFields keeps advanced disclosure open while typing inside its fields", () => {
    function Harness() {
      const [headers, setHeaders] = useState("");
      return (
        <PluginsHttpMcpAuthFields
          server={{
            id: "slack",
            name: "Slack",
            transport: "http",
            url: "https://mcp.slack.com/mcp",
            enabled: true,
            source: "user",
          }}
          busy={false}
          importingGhCli={false}
          inlineMcpUrl="https://mcp.slack.com/mcp"
          onChangeUrl={() => {}}
          bearerTokenDraft=""
          onChangeBearerToken={() => {}}
          inlineOAuthClientId=""
          onChangeOAuthClientId={() => {}}
          inlineOAuthClientSecret=""
          onChangeOAuthClientSecret={() => {}}
          inlineOAuthScopes=""
          onChangeOAuthScopes={() => {}}
          inlineOAuthCallbackPort=""
          onChangeOAuthCallbackPort={() => {}}
          inlineMcpHeaders={headers}
          onChangeHeaders={setHeaders}
          onOpenExternalUrl={() => {}}
          onCopyCallbackUri={() => {}}
        />
      );
    }

    const { container } = render(<Harness />);
    const details = container.querySelector("details") as HTMLDetailsElement | null;
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);

    // User opens the disclosure, then types into custom headers textarea
    if (details) {
      details.open = true;
      fireEvent(details, new Event("toggle"));
    }
    const textarea = container.querySelector("textarea");
    expect(textarea).not.toBeNull();
    if (textarea) {
      fireEvent.change(textarea, { target: { value: "X-Workspace-Id: abc" } });
    }
    expect(details?.open).toBe(true);
  });

  it("SettingsCliAuthPanel adapts primary action for interactive PTY CLIs and displays authenticated status", () => {
    const { restore } = installMockVeloomClient();
    try {
      const { rerender } = render(
        <SettingsCliAuthPanel
          providerId="opencode"
          providerLabel="OpenCode"
          authStatus="needs_login"
          interactiveLogin={true}
        />
      );
      expect(screen.getByRole("button", { name: "在内置终端登录授权" })).toBeTruthy();

      rerender(
        <SettingsCliAuthPanel
          providerId="opencode"
          providerLabel="OpenCode"
          authStatus="authenticated"
          authDetail="已登录 OpenCode（OpenCode）"
          interactiveLogin={true}
        />
      );
      expect(screen.getByText("已登录 OpenCode（OpenCode）")).toBeTruthy();
      expect(screen.getByRole("button", { name: "在内置终端重新授权 / 切换账号" })).toBeTruthy();
    } finally {
      restore();
    }
  });

  it("useChatSessionMemory pauses queued follow-ups on cancelled/error turn_released and auto-dispatches on completed", async () => {
    let eventListener: ((ev: any) => void) | null = null;
    const sendSpy = vi.fn(async () => ({ ok: true }));
    let canShare = true;
    const { restore } = installMockVeloomClient({
      surface: { state: async () => ({ revision: 0, changes: {}, canShare }) },
      chat: {
        send: sendSpy,
        onEvent: (cb: (ev: any) => void) => {
          eventListener = cb;
          return () => {
            if (eventListener === cb) eventListener = null;
          };
        },
      },
    });

    function QueueHarness({ initialText }: { initialText: string }) {
      const [input, setInput] = useState(initialText);
      const [attachments, setAttachments] = useState<any[]>([]);
      const session = {
        id: "s-queue",
        projectId: "p-1",
        providerId: "api:demo",
        modelId: "gpt-5",
        thoughtLevel: null,
        acpSessionId: null,
        title: "队列测试",
        groupId: null,
        pinned: false,
        archived: false,
        sortOrder: 0,
        createdAt: "2026-12-15T00:00:00Z",
        updatedAt: "2026-12-15T00:00:00Z",
      };
      const mem = useChatSessionMemory({
        activeProjectId: "p-1",
        activeSessionId: "s-queue",
        activeSession: session,
        visibleModelId: "gpt-5",
        sessions: [session],
        access: { revision: 1, grants: new Map(), signals: new Map(), allows: () => true, instances: {} },
        input,
        attachments,
        setInput,
        setAttachments: setAttachments as any,
      });
      return (
        <div>
          <button type="button" onClick={mem.enqueueFollowUp}>
            入队
          </button>
          <button type="button" onClick={() => setInput("继续")}>
            追问
          </button>
          <button
            type="button"
            onClick={() =>
              mem.editQueuedFollowUp(mem.activeQueuedItems.find((item) => item.text === "继续")!)
            }
          >
            取回
          </button>
          <span data-testid="queue-state">
            {mem.activeQueuedItems.map((i) => `${i.text}:${i.review ?? "ready"}`).join("|")}
          </span>
        </div>
      );
    }

    try {
      render(<QueueHarness initialText="排队追问一" />);
      fireEvent.click(screen.getByRole("button", { name: "入队" }));
      expect(screen.getByTestId("queue-state").textContent).toBe("排队追问一:ready");

      // User stops current turn -> turn_released outcome="cancelled" must PAUSE queue instead of auto-sending!
      expect(eventListener).not.toBeNull();
      eventListener!({ type: "turn_released", sessionId: "s-queue", outcome: "cancelled" });
      await waitFor(() => {
        expect(screen.getByTestId("queue-state").textContent).toBe("排队追问一:draft");
      });
      expect(sendSpy).not.toHaveBeenCalled();
      const scope = chatScope("s-queue");
      const panel = parseSurfaceSpec(
        '{"root":"n","state":{"n":1},"elements":{"n":{"type":"Slider","props":{"label":"份数","bind":"/n","min":1,"max":10}}}}'
      );
      const adjust = (n: number) =>
        stageReference(
          scope,
          {
            owner: { kind: "chat", sessionId: "s-queue", messageId: "reply", blockId: "text" },
            slot: 0,
            digest: "a".repeat(64),
          },
          panel,
          { n }
        );
      adjust(4);
      fireEvent.click(screen.getByText("追问"));
      fireEvent.click(screen.getByText("入队"));
      expect(references(scope)).toHaveLength(0);
      adjust(8);
      eventListener!({ type: "turn_released", sessionId: "s-queue", outcome: "completed" });
      await waitFor(() =>
        expect(sendSpy).toHaveBeenCalledWith("s-queue", expect.stringContaining('"n":4'), [])
      );
      expect(references(scope)[0]?.summary).toContain("8");
      fireEvent.click(screen.getByText("追问"));
      fireEvent.click(screen.getByText("入队"));
      canShare = false;
      eventListener!({ type: "turn_released", sessionId: "s-queue", outcome: "completed" });
      await waitFor(() => expect(screen.getByTestId("queue-state").textContent).toContain("继续:draft"));
      expect(sendSpy).toHaveBeenCalledOnce();
      fireEvent.click(screen.getByText("取回"));
      expect(references(scope)[0]?.summary).toContain("8");
      removeReferences(scope, references(scope));
    } finally {
      restore();
    }
  });

  it("useSpeechRecorder locks owner session draft at start() so switching sessions mid-recording never leaks into new session", async () => {
    let speechEventCb: ((ev: any) => void) | null = null;
    const stopSpy = vi.fn(async () => ({ ok: true, text: "完整语音转写" }));
    const { restore } = installMockVeloomClient({
      speech: {
        getStatus: vi.fn(async () => ({
          state: "ready",
          installed: true,
          modelDir: "/tmp/sensevoice",
          preferences: {
            engine: "local_sensevoice",
            downloadSource: "auto",
            language: "auto",
            inputDeviceId: null,
            cloudProfileId: null,
            cloudModel: "",
            injectLoomGlossary: true,
          },
        })),
        checkMicPermission: vi.fn(async () => ({ granted: true, status: "granted" })),
        startSession: vi.fn(async () => ({ ok: true, sessionId: "sp-1", engine: "local_sensevoice" })),
        pushAudioChunk: vi.fn(async () => ({ ok: true })),
        stopSession: stopSpy,
        cancelSession: vi.fn(async () => ({ ok: true })),
        onSessionEvent: (cb: (ev: any) => void) => {
          speechEventCb = cb;
          return () => {
            if (speechEventCb === cb) speechEventCb = null;
          };
        },
        onInstallProgress: () => () => {},
      } as any,
    });

    const origMediaDevices = navigator.mediaDevices;
    const origAudioCtx = (window as any).AudioContext;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [{ stop: vi.fn() }],
        })),
      },
    });
    class FakeAudioContext {
      state = "running";
      sampleRate = 16000;
      destination = {};
      createMediaStreamSource() {
        return { connect: vi.fn() };
      }
      createAnalyser() {
        return {
          fftSize: 256,
          smoothingTimeConstant: 0.72,
          connect: vi.fn(),
          getByteTimeDomainData: (arr: Uint8Array) => arr.fill(128),
        };
      }
      createScriptProcessor() {
        return { connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null };
      }
      createGain() {
        return { gain: { value: 0 }, connect: vi.fn() };
      }
      async close() {}
    }
    (window as any).AudioContext = FakeAudioContext;

    function SpeechScopeHarness({ sessionId }: { sessionId: string }) {
      const chatText = useChatText("proj-1", sessionId, true);
      const speech = useSpeechRecorder({
        value: chatText.input,
        onChange: chatText.edit,
        scopeKey: chatText.scopeKey,
        readScopedValue: chatText.readByScope,
        onChangeScopedValue: chatText.writeByScope,
      });
      return (
        <div>
          <button type="button" onClick={() => void speech.start()}>
            开始录音
          </button>
          <span data-testid="active-draft">{chatText.input}</span>
          <span data-testid="sess-a-draft">{chatText.readByScope(JSON.stringify(["proj-1", "sess-A"]))}</span>
          <span data-testid="sess-b-draft">{chatText.readByScope(JSON.stringify(["proj-1", "sess-B"]))}</span>
        </div>
      );
    }

    try {
      const { rerender } = render(<SpeechScopeHarness sessionId="sess-A" />);
      fireEvent.click(screen.getByRole("button", { name: "开始录音" }));
      await waitFor(() => expect(speechEventCb).not.toBeNull());

      // Partial recognition arrives while in Session A
      speechEventCb!({ sessionId: "sp-1", type: "partial", text: "前半句" });
      await waitFor(() => expect(screen.getByTestId("sess-a-draft").textContent).toBe("前半句"));

      // User switches to Session B mid-recording -> auto-stops into Session A, leaving Session B untouched!
      rerender(<SpeechScopeHarness sessionId="sess-B" />);
      await waitFor(() => expect(stopSpy).toHaveBeenCalledWith("sp-1"));
      await waitFor(() => expect(screen.getByTestId("sess-a-draft").textContent).toBe("完整语音转写"));
      expect(screen.getByTestId("sess-b-draft").textContent).toBe("");
      expect(screen.getByTestId("active-draft").textContent).toBe("");
    } finally {
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: origMediaDevices });
      (window as any).AudioContext = origAudioCtx;
      restore();
    }
  });
});
