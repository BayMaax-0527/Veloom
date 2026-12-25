import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import type {
  ExternalSelectionEvent,
  ExternalSelectionSnapshot,
  PermissionRequestPayload,
  VeloomApi,
} from "@veloom/shared/Types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PREFERENCES } from "../app/AppTypes.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { BudgetNotice } from "./BudgetNotice.js";
import { ExternalSelectionCard } from "./ExternalSelectionCard.js";
import { LoomiDialog } from "./LoomiDialog.js";
import { LoomiExportDialog } from "./LoomiExportDialog.js";
import { LoomiPermissionCard } from "./LoomiPermissionCard.js";
import { OnboardingWizard } from "./OnboardingWizard.js";
import { SettingsLoomiSection } from "./SettingsLoomiSection.js";
import { SettingsModal } from "./SettingsModal.js";

let restoreClient: (() => void) | null = null;

afterEach(() => {
  cleanup();
  restoreClient?.();
  restoreClient = null;
  setActiveLocale("zh-CN");
  document.documentElement.lang = "zh-CN";
  localStorage.clear();
});

const SAMPLE_SNAPSHOT: ExternalSelectionSnapshot = {
  appName: "Safari",
  bundleId: "com.apple.Safari",
  text: "第一行：供应商报价单\n第二行：总价 12,800 元，请周五前确认交付排期。",
  charCount: 34,
  truncated: false,
  epoch: 5,
};

describe("Standalone UI (B3-01 External Selection & B4-03 Bilingual Task Path)", () => {
  it("ExternalSelectionCard shows source app, count, truncation badge, preview toggle, remove, and English localization", () => {
    const onRemove = vi.fn();
    const longSnapshot: ExternalSelectionSnapshot = {
      appName: "Safari",
      text: "Line 1: quote details\n".repeat(12),
      charCount: 8000,
      originalCharCount: 9500,
      truncated: true,
      epoch: 1,
    };

    const { rerender } = render(<ExternalSelectionCard snapshot={longSnapshot} onRemove={onRemove} />);
    expect(screen.getByText(/来自 Safari/)).toBeTruthy();
    expect(screen.getByText("8,000 字")).toBeTruthy();
    expect(screen.getByText("已截断至 8,000 字")).toBeTruthy();

    const previewBtn = screen.getByRole("button", { name: /预览/ });
    expect(previewBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(previewBtn);
    expect(screen.getByRole("button", { name: /收起/ }).getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "移除带入选区" }));
    expect(onRemove).toHaveBeenCalledTimes(1);

    act(() => {
      setActiveLocale("en-US");
    });
    rerender(<ExternalSelectionCard snapshot={longSnapshot} onRemove={onRemove} />);
    expect(screen.getByText(/From Safari/)).toBeTruthy();
    expect(screen.getByText("8,000 chars")).toBeTruthy();
    expect(screen.getByText("Truncated to 8,000 chars")).toBeTruthy();
  });

  it.each(["context", "push"])(
    "Loomi keeps the first %s selection only in its authorized project",
    async (delivery) => {
      type Context = Awaited<ReturnType<VeloomApi["loomiPopup"]["context"]>>;
      const selection = { epoch: 5, snapshot: SAMPLE_SNAPSHOT };
      let push!: (ev: ExternalSelectionEvent) => void;
      let release!: (ctx: Context) => void;
      const initial = new Promise<Context>((resolve) => {
        release = resolve;
      });
      const ctx: Context = {
        theme: "light",
        enabled: true,
        appearance: DEFAULT_PREFERENCES.loomiAppearance,
        enterKeyMode: "enter",
        domain: "work",
        project: { id: "p1", name: "采购", path: "/tmp/p1" },
        importExternalSelection: true,
        externalSelection: delivery === "context" ? selection : null,
      };
      const context = vi.fn(async () => ctx).mockReturnValueOnce(initial);
      restoreClient = installMockVeloomClient({
        loomiPopup: {
          context,
          onExternalSelection: (listener) => {
            push = listener;
            return () => {};
          },
        },
      }).restore;

      render(<LoomiDialog />);
      if (delivery === "push") act(() => push(selection));
      expect(screen.queryByText(/来自 Safari/)).toBeNull();
      await act(async () => release(ctx));
      expect(screen.getByText(/来自 Safari/)).toBeTruthy();

      const reload = async (patch: Partial<Context>) => {
        context.mockResolvedValue({ ...ctx, ...patch });
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
        });
      };
      const project = { id: "p2", name: "付款", path: "/tmp/p2" };
      await reload({ project });
      expect(screen.queryByText(/来自 Safari/)).toBeNull();
      act(() => push(selection));
      expect(screen.queryByText(/来自 Safari/)).toBeNull();

      act(() => push({ epoch: 6, snapshot: { ...SAMPLE_SNAPSHOT, epoch: 6 } }));
      expect(screen.getByText(/来自 Safari/)).toBeTruthy();
      await reload({ project, importExternalSelection: false, externalSelection: null });
      expect(screen.queryByText(/来自 Safari/)).toBeNull();
      act(() => push({ epoch: 7, snapshot: { ...SAMPLE_SNAPSHOT, epoch: 7 } }));
      expect(screen.queryByText(/来自 Safari/)).toBeNull();
      await reload({ project, externalSelection: null });
      expect(screen.queryByText(/来自 Safari/)).toBeNull();
    }
  );

  it("LoomiDialog keeps external selection strictly ephemeral, handles stale epochs/clear events, and submits as pasted_text attachment", async () => {
    let pushSelection: ((ev: ExternalSelectionEvent) => void) | undefined;
    let pushLocale:
      | ((payload: { preference: "system" | "zh-CN" | "en-US"; resolved: "zh-CN" | "en-US" }) => void)
      | undefined;
    const chatMock = vi.fn(async () => ({ text: "已概括外部选区内容。" }));
    const hideMock = vi.fn(async () => ({ ok: true }));

    restoreClient = installMockVeloomClient({
      loomiPopup: {
        context: vi.fn(async () => ({
          theme: "light",
          locale: "zh-CN",
          platform: "darwin",
          importExternalSelection: true,
          enabled: true,
          readsRecords: true,
          domain: "work",
          enterKeyMode: "enter",
          models: [],
          unavailable: [],
          project: { id: "proj-1", name: "Q4 采购", path: "/tmp/q4" },
          defaultProviderId: null,
          defaultModelId: null,
          skills: [],
          promptTemplates: [],
          pinned: false,
          executions: [],
          pendingPermissions: [],
          pendingElicitations: [],
        })),
        chat: chatMock,
        hide: hideMock,
        open: vi.fn(async () => ({ ok: true })),
        stop: vi.fn(async () => ({ ok: true })),
        setPinned: vi.fn(async (pinned: boolean) => ({ pinned })),
        createTodo: vi.fn(async () => ({ title: "t", workId: "w-1" })),
        listProjectFiles: vi.fn(async () => []),
        onEvent: () => () => {},
        onExternalSelection: (cb: (ev: ExternalSelectionEvent) => void) => {
          pushSelection = cb;
          return () => {};
        },
        onLocaleChanged: (
          cb: (payload: { preference: "system" | "zh-CN" | "en-US"; resolved: "zh-CN" | "en-US" }) => void
        ) => {
          pushLocale = cb;
          return () => {};
        },
      } as unknown as VeloomApi["loomiPopup"],
      quickInbox: {
        submit: vi.fn(async () => ({ ok: true })),
        getDroppedFilePaths: vi.fn(() => []),
      } as unknown as VeloomApi["quickInbox"],
    }).restore;

    render(<LoomiDialog />);
    await waitFor(() => expect(document.getElementById("agent-input")).toBeTruthy());

    // Push external selection snapshot from main process
    act(() => {
      pushSelection?.({ epoch: 5, snapshot: SAMPLE_SNAPSHOT });
    });
    expect(screen.getByText(/来自 Safari/)).toBeTruthy();

    // Ephemeral guarantee: selection text must NEVER be persisted into localStorage drafts
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      const val = k ? (localStorage.getItem(k) ?? "") : "";
      expect(val).not.toContain("供应商报价单");
    }

    // Stale lower-epoch event must be ignored
    act(() => {
      pushSelection?.({
        epoch: 3,
        snapshot: { ...SAMPLE_SNAPSHOT, appName: "OldApp", epoch: 3 },
      });
    });
    expect(screen.getByText(/来自 Safari/)).toBeTruthy();
    expect(screen.queryByText(/来自 OldApp/)).toBeNull();

    // Unsent draft survives live locale switch pushed from main process
    const textarea = document.getElementById("agent-input") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "请帮我核对条款风险" } });
    act(() => {
      pushLocale?.({ preference: "en-US", resolved: "en-US" });
    });
    expect(document.documentElement.lang).toBe("en-US");
    expect((document.getElementById("agent-input") as HTMLTextAreaElement).value).toBe("请帮我核对条款风险");
    expect(screen.getByText(/From Safari/)).toBeTruthy();

    // Explicit submit attaches external selection as pasted_text without merging into user text, then clears card
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(chatMock).toHaveBeenCalledTimes(1));
    const [sentText, sentDomain, sentOpts] = chatMock.mock.calls[0] as unknown as [
      string,
      string,
      { attachments?: Array<{ kind: string; previewText?: string }> },
    ];
    expect(sentText).toBe("请帮我核对条款风险");
    expect(sentDomain).toBe("work");
    expect(sentOpts.attachments?.[0]?.kind).toBe("pasted_text");
    expect(sentOpts.attachments?.[0]?.previewText).toContain("供应商报价单");
    await waitFor(() => expect(screen.queryByText(/From Safari/)).toBeNull());

    // Push a new epoch then verify Escape clears card and calls hide
    act(() => {
      pushSelection?.({ epoch: 6, snapshot: { ...SAMPLE_SNAPSHOT, epoch: 6 } });
    });
    expect(screen.getByText(/From Safari/)).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByText(/From Safari/)).toBeNull();
    expect(hideMock).toHaveBeenCalledTimes(1);

    // Push epoch 7 then clear via null snapshot
    act(() => {
      pushSelection?.({ epoch: 7, snapshot: { ...SAMPLE_SNAPSHOT, epoch: 7 } });
    });
    expect(screen.getByText(/From Safari/)).toBeTruthy();
    act(() => {
      pushSelection?.({ epoch: 8, snapshot: null });
    });
    expect(screen.queryByText(/From Safari/)).toBeNull();
  });

  it("SettingsLoomiSection toggles macOS external selection preference", async () => {
    const onUpdatePreferences = vi.fn(async (patch) => ({ ...DEFAULT_PREFERENCES, ...patch }));
    restoreClient = installMockVeloomClient({
      loom2: {
        core: {
          overview: vi.fn(async () => ({
            options: { enabled: true, selection: { projectIds: [] } },
          })),
        },
      } as unknown as VeloomApi["loom2"],
    }).restore;

    render(
      <SettingsLoomiSection
        preferences={{ ...DEFAULT_PREFERENCES, loomiImportExternalSelection: false }}
        onUpdatePreferences={onUpdatePreferences}
        onNotice={vi.fn()}
      />
    );

    const toggle = screen.getByRole("switch", { name: /带入选中文字/ });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(onUpdatePreferences).toHaveBeenCalledWith({ loomiImportExternalSelection: true });
    });
  });

  it("OnboardingWizard switches live to English from topbar without unmounting and persists locale", async () => {
    const onUpdatePreferences = vi.fn(async (patch) => ({ ...DEFAULT_PREFERENCES, ...patch }));
    restoreClient = installMockVeloomClient({
      loom2: {
        core: {
          overview: vi.fn(async () => ({
            options: { enabled: false, selection: { projectIds: [] } },
          })),
        },
      } as unknown as VeloomApi["loom2"],
    }).restore;

    render(
      <OnboardingWizard
        open
        initialStep={1}
        providers={[]}
        activeProject={null}
        preferences={{ ...DEFAULT_PREFERENCES, locale: "system" }}
        onUpdatePreferences={onUpdatePreferences}
        onOpenSettingsProviders={vi.fn()}
        onPickProject={vi.fn(async () => {})}
        onComplete={vi.fn(async () => {})}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByRole("button", { name: "跳过" })).toBeTruthy();
    const enBtn = screen.getByRole("button", { name: "EN" });
    fireEvent.click(enBtn);

    expect(document.documentElement.lang).toBe("en-US");
    expect(onUpdatePreferences).toHaveBeenCalledWith({ locale: "en-US" });
    expect(screen.getByRole("button", { name: "Skip" })).toBeTruthy();
    expect(screen.getByText("Connect Engine")).toBeTruthy();
    expect(screen.getByText("Workspace & Prefs")).toBeTruthy();
    expect(screen.getByText("Loomi Setup")).toBeTruthy();
    expect(screen.getByText("Welcome to Veloom")).toBeTruthy();
    // Ensure zero residual Chinese copy on Step 1 inline API / CLI probe cards
    expect(screen.getByText("Verify & Connect")).toBeTruthy();
    expect(screen.getByText("Or use a local official CLI (ACP)")).toBeTruthy();
    expect(screen.queryByText(/未检测到|验证并连接|重新探测/)).toBeNull();
  });

  it("SettingsModal switches live between zh-CN and en-US with bilingual search and pluralized hit count", () => {
    const onUpdatePreferences = vi.fn(async (patch) => ({ ...DEFAULT_PREFERENCES, ...patch }));
    restoreClient = installMockVeloomClient().restore;

    render(
      <SettingsModal
        open
        onOpenChange={vi.fn()}
        section="general"
        onChangeSection={vi.fn()}
        themePreference="light"
        onChangeThemePreference={vi.fn()}
        preferences={{ ...DEFAULT_PREFERENCES, locale: "zh-CN" }}
        onUpdatePreferences={onUpdatePreferences}
        project={null}
        providers={[]}
        onRefreshProviders={vi.fn(async () => {})}
      />
    );

    // Switch to English in General -> Display Language
    const englishTab = screen.getByRole("tab", { name: "English" });
    fireEvent.click(englishTab);

    expect(document.documentElement.lang).toBe("en-US");
    expect(onUpdatePreferences).toHaveBeenCalledWith({ locale: "en-US" });
    expect(screen.getAllByRole("heading", { level: 2, name: "General" }).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole("button", { name: "Chat & Execution" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Models & Usage" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Voice Input" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Prompt Templates" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Web Search" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Permissions & Security" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Notifications & DND" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Runtime & Env" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Storage & Backup" })).toBeTruthy();

    // Bilingual search works in English
    const searchInput = screen.getByRole("searchbox", { name: "Search settings" });
    fireEvent.change(searchInput, { target: { value: "language" } });
    expect(screen.getByText("Display Language (Follow System / Simplified Chinese / English)")).toBeTruthy();
    expect(screen.getByText(/1 match/)).toBeTruthy();

    // Switch back to Chinese live
    fireEvent.change(searchInput, { target: { value: "" } });
    fireEvent.click(screen.getByRole("tab", { name: "简体中文" }));
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(screen.getAllByRole("heading", { level: 2, name: "常规" }).length).toBeGreaterThanOrEqual(1);
  });

  it("LoomiPermissionCard updates copy live across zh-CN and en-US while keeping pending approval intact", () => {
    const request: PermissionRequestPayload = {
      sessionId: "loomi:req-1",
      requestId: "perm-1",
      kind: "execute",
      title: "Run workspace command",
      summary: "Check repository status",
      options: [
        { optionId: "allow", name: "", kind: "allow_once" },
        { optionId: "deny", name: "", kind: "reject_once" },
      ],
    };
    const onRespond = vi.fn(async () => {});

    const { rerender } = render(
      <LoomiPermissionCard request={request} queueCount={2} onRespond={onRespond} />
    );
    expect(screen.getByText("需要确认")).toBeTruthy();
    expect(screen.getByText("待确认 1/2")).toBeTruthy();
    expect(screen.getByRole("button", { name: "仅允许本次" })).toBeTruthy();

    act(() => {
      setActiveLocale("en-US");
    });
    rerender(<LoomiPermissionCard request={request} queueCount={2} onRespond={onRespond} />);
    expect(screen.getByText("Confirmation Required")).toBeTruthy();
    expect(screen.getByText("Pending 1/2")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow Once" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
  });

  it("LoomiExportDialog and BudgetNotice react live to locale changes with grammatical English copy", async () => {
    restoreClient = installMockVeloomClient({
      loom2: {
        core: {
          previewBriefExport: vi.fn(async () => ({
            ok: true,
            title: "Q4 Procurement Review",
            versionDigest: "v-1",
            isCompiledDaily: false,
            counts: {
              turns: 1,
              body: 1,
              tables: 1,
              artifacts: 0,
              charts: 0,
              events: 0,
              sources: 1,
              replyDrafts: 0,
            },
            sensitiveNotices: [],
            redactedCredentialsCount: 0,
          })),
        },
      } as unknown as VeloomApi["loom2"],
    }).restore;

    render(
      <>
        <LoomiExportDialog scope={{ mode: "turn", turnId: "t-1" }} onClose={vi.fn()} />
        <BudgetNotice
          status={{
            todayUsd: 0,
            monthUsd: 0,
            dailyLimitUsd: 5,
            monthlyLimitUsd: 50,
            dailyExceeded: false,
            monthlyExceeded: false,
            pauseBackgroundOnLimit: true,
            todayUnverified: 1,
            monthUnverified: 1,
            loomBudgetGap: "daily",
          }}
        />
      </>
    );

    await waitFor(() => expect(screen.getByText("选择导出内容")).toBeTruthy());
    expect(screen.getByRole("button", { name: "选择文件夹并导出" })).toBeTruthy();

    act(() => {
      setActiveLocale("en-US");
    });

    await waitFor(() => expect(screen.getByText("Select content to export")).toBeTruthy());
    expect(screen.getByRole("button", { name: "Choose Folder & Export" })).toBeTruthy();
    expect(screen.getByRole("status", { hidden: true }).textContent).toContain(
      "Today: Loomi turns without USD pricing detected; remaining budget is unknown."
    );
  });
});
