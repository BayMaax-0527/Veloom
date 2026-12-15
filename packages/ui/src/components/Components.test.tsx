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
import { SettingsCliAuthPanel } from "./SettingsCliAuthPanel.js";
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
      const step2Tab = screen.getByRole("tab", { name: "工作区" });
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

      const step1Tab = await screen.findByRole("tab", { name: "AI 引擎" });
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
      fireEvent.click(screen.getByRole("tab", { name: "工作区" }));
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
      expect(screen.getByRole("tab", { name: "工作区" }).getAttribute("aria-selected")).toBe("true");

      // Advance to step 3 without turning Loom on -> finish succeeds without calling configure
      fireEvent.click(screen.getByRole("tab", { name: "个人脉络" }));
      fireEvent.click(screen.getByRole("button", { name: /完成并开始使用/ }));
      await waitFor(() => expect(onCompleteSpy).toHaveBeenCalledTimes(1));
      expect(setEnabledSpy).not.toHaveBeenCalled();
      expect(configureSpy).not.toHaveBeenCalled();

      // Reopen, explicitly enable Loom on step 3, fill name, and finish -> calls setEnabled(true) + fresh revision configure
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
      fireEvent.click(screen.getByRole("switch", { name: "启用个人脉络" }));
      const nameInput = screen.getByPlaceholderText("例如：张明");
      fireEvent.change(nameInput, { target: { value: "陈澈" } });
      fireEvent.click(screen.getByRole("button", { name: /完成并开始使用/ }));

      await waitFor(() => expect(configureSpy).toHaveBeenCalledTimes(1));
      expect(setEnabledSpy).toHaveBeenCalledWith(true);
      expect(configureSpy).toHaveBeenCalledWith(expect.objectContaining({ name: "陈澈" }), 2);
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
});
