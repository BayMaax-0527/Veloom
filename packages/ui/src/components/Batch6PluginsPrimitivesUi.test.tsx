import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  BUILTIN_MAIL_PLUGIN_ID,
  type MarketplacePluginItem,
  type McpServerConfig,
  type PluginAuthProbeResult,
  resolveEnvKeyGuide,
  resolveRemoteMcpTokenGuide,
} from "@veloom/shared";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import type { CalendarFeedConfig, MailAccountConfig } from "@veloom/shared/OfficeConnectorTypes";
import { StrictMode, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarketplaceCatalog } from "../MarketplaceCatalog.js";
import * as Primitives from "../primitives/Index.js";
import { Popover } from "../primitives/Popover.js";
import popoverStyles from "../primitives/Popover.module.css";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { CalendarConnectorSettings } from "./CalendarConnectorSettings.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import { dismissFloatingToast, FloatingToastViewport, pushFloatingToast } from "./FloatingToast.js";
import { MailConnectorSettings } from "./MailConnectorSettings.js";
import { PluginsHttpMcpAuthFields } from "./PluginsMcpAuthFields.js";
import { type InstalledPluginEntry, PluginAvatar, type PluginsNavView } from "./PluginsSidebar.js";
import { PluginsSkillsDirectory } from "./PluginsSkillsDirectory.js";
import { PluginsWorkbenchDetail } from "./PluginsWorkbenchDetail.js";
import { PluginsWorkbenchDialogs } from "./PluginsWorkbenchDialogs.js";
import { PluginsWorkbenchView } from "./PluginsWorkbenchView.js";
import { ProviderBrandIcon, resolveProxiedBrandIconUrl } from "./ProviderBrandIcon.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMarketItem(id: string, overrides: Partial<MarketplacePluginItem> = {}): MarketplacePluginItem {
  return {
    id,
    name: id,
    displayName: id,
    shortDescription: `${id} description`,
    category: "dev",
    sourceId: "veloom-registry",
    sourceKind: "mcp_registry",
    sourceName: "Veloom Registry",
    engineScope: "all",
    capabilities: ["mcp"],
    installed: false,
    installSpec: { kind: "mcp_http", url: `https://mcp.${id}.test/mcp`, authRequired: true },
    ...overrides,
  };
}

function ConcurrentPluginLoginHarness({
  entryA,
  entryB,
}: {
  entryA: InstalledPluginEntry;
  entryB: InstalledPluginEntry;
}) {
  const [view, setView] = useState<PluginsNavView>({ kind: "detail", itemKey: entryA.key });
  return (
    <div>
      <button type="button" onClick={() => setView({ kind: "detail", itemKey: entryA.key })}>
        open-a
      </button>
      <button type="button" onClick={() => setView({ kind: "detail", itemKey: entryB.key })}>
        open-b
      </button>
      <PluginsWorkbenchView
        activeView={view}
        onSelectView={setView}
        catalog={{ sources: [], items: [], discoveredInstalled: [], fetchedAt: "now" }}
        loadingCatalog={false}
        onRefreshCatalog={async () => {}}
        plugins={[]}
        skills={[]}
        installedEntries={[entryA, entryB]}
        authProbes={{
          [entryA.key]: { pluginKey: entryA.key, state: "needs_login", canOpenLoginWindow: true },
          [entryB.key]: { pluginKey: entryB.key, state: "needs_login", canOpenLoginWindow: true },
        }}
        onUpdateAuthProbe={() => {}}
        onReloadExtensions={async () => {}}
        project={null}
        providers={[]}
        activeProviderId="codex"
        activeEngineLabel="Codex"
        engineFilterOnlyCurrent={false}
        onToggleEngineFilter={() => {}}
        onRunPromptInChat={() => {}}
      />
    </div>
  );
}

function makeInstalledMcpEntry(id: string, displayName: string): InstalledPluginEntry {
  const mcpServer: McpServerConfig = {
    id,
    name: displayName,
    transport: "http",
    url: `https://mcp.${id}.test/mcp`,
    enabled: true,
    source: "user",
  };
  return {
    key: `mcp:${id}`,
    name: displayName,
    displayName,
    shortDescription: `${displayName} connector`,
    category: "dev",
    sourceName: "Veloom",
    sourceKind: "mcp",
    engineScope: "all",
    capabilities: ["mcp"],
    enabled: true,
    authState: "needs_login",
    skills: [],
    mcpServer,
  };
}

afterEach(() => {
  cleanup();
  setActiveLocale("zh-CN");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Batch 6 Plugins, Connectors, Popover, Toast, Brand Icons & Primitives", () => {
  it("R1-P2-27: PluginsWorkbenchView surfaces real dialog errors inline and clears stale errors on switch", async () => {
    const addSourceMock = vi.fn(async () => ({
      ok: false,
      error: "无效市场源 URL",
    }));
    const upsertMcpMock = vi.fn(async () => {
      throw new Error("无效 MCP 端点");
    });
    const createCliMock = vi.fn(async () => ({
      ok: false,
      error: "CLI 注册校验失败",
    }));
    const { restore } = installMockVeloomClient({
      extensions: {
        listMarketplaceSources: async () => [],
        addMarketplaceSource: addSourceMock,
        upsertMcpServer: upsertMcpMock,
        createCliPlugin: createCliMock,
      },
    });
    try {
      render(
        <PluginsWorkbenchView
          activeView={{ kind: "marketplace", category: null }}
          onSelectView={() => {}}
          catalog={{ sources: [], items: [], discoveredInstalled: [], fetchedAt: "now" }}
          loadingCatalog={false}
          onRefreshCatalog={async () => {}}
          plugins={[]}
          skills={[]}
          installedEntries={[]}
          authProbes={{}}
          onUpdateAuthProbe={() => {}}
          onReloadExtensions={async () => {}}
          project={null}
          providers={[]}
          activeProviderId="codex"
          activeEngineLabel="Codex"
          engineFilterOnlyCurrent={false}
          onToggleEngineFilter={() => {}}
          onRunPromptInChat={() => {}}
        />
      );

      // 1. Open Marketplace Source Manager and trigger an error
      fireEvent.click(screen.getByRole("button", { name: "管理市场源" }));
      const urlInput = await screen.findByPlaceholderText("https://.../marketplace.json 或本地路径");
      fireEvent.change(urlInput, { target: { value: "https://broken.example/marketplace.json" } });
      fireEvent.click(screen.getByRole("button", { name: "添加并拉取" }));

      const sourceAlert = await screen.findByRole("alert");
      expect(sourceAlert.textContent).toContain("无效市场源 URL");

      // 2. Close Source Manager -> open Add MCP modal -> stale error must be cleared
      fireEvent.click(screen.getByRole("button", { name: "关闭" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      fireEvent.click(screen.getByRole("button", { name: "添加" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: /新增 MCP 服务/ }));

      const mcpNameInput = await screen.findByPlaceholderText("如 github / internal-docs");
      expect(screen.queryByRole("alert")).toBeNull();

      // 3. Submit invalid MCP server -> error displays inline inside the MCP modal
      fireEvent.change(mcpNameInput, {
        target: { value: "broken-mcp" },
      });
      fireEvent.change(screen.getByPlaceholderText("https://mcp.example.com/mcp"), {
        target: { value: "https://broken.example/mcp" },
      });
      fireEvent.click(screen.getByRole("button", { name: "保存并启用" }));

      const mcpAlert = await screen.findByRole("alert");
      expect(mcpAlert.textContent).toContain("无效 MCP 端点");

      // 4. Close Add MCP modal -> open Register CLI modal -> stale error cleared & new CLI error displays inline
      fireEvent.click(screen.getByRole("button", { name: "关闭" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      fireEvent.click(screen.getByRole("button", { name: "添加" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: /登记本机 CLI 工具/ }));

      const cliNameInput = await screen.findByPlaceholderText("如 GitHub CLI");
      expect(screen.queryByRole("alert")).toBeNull();
      fireEvent.change(cliNameInput, { target: { value: "My CLI" } });
      fireEvent.change(screen.getByPlaceholderText("gh"), { target: { value: "mycli" } });
      fireEvent.click(screen.getByRole("button", { name: "创建插件" }));

      const cliAlert = await screen.findByRole("alert");
      expect(cliAlert.textContent).toContain("CLI 注册校验失败");
    } finally {
      restore();
    }
  });

  it("R1-P2-28: MailConnectorSettings catches save, toggle, and delete errors and renders role=alert", async () => {
    const account: MailAccountConfig = {
      id: "mail-1",
      name: "Work Mail",
      preset: "custom",
      email: "user@example.com",
      imapHost: "imap.example.com",
      imapPort: 993,
      imapTls: true,
      smtpHost: "smtp.example.com",
      smtpPort: 465,
      smtpTls: true,
      username: "user@example.com",
      hasPassword: true,
      enabled: true,
      domainScope: "work",
    };
    const upsertMailAccount = vi.fn(async () => {
      throw new Error("SSRF host rejected");
    });
    const deleteMailAccount = vi.fn(async () => {
      throw new Error("Keychain delete failed");
    });
    const { restore } = installMockVeloomClient({
      extensions: {
        upsertMailAccount,
        deleteMailAccount,
      },
    });

    try {
      render(
        <>
          <MailConnectorSettings mailAccounts={[account]} cardClass="lv2-card" onReload={async () => {}} />
          <ConfirmDialogHost />
        </>
      );

      // Toggle failure -> shows role="alert"
      fireEvent.click(screen.getByRole("button", { name: "停用" }));
      expect((await screen.findByRole("alert")).textContent).toContain("SSRF host rejected");

      // Delete failure -> confirms in modal then updates role="alert"
      fireEvent.click(screen.getByRole("button", { name: "删除邮箱 user@example.com" }));
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "删除" }));
      await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Keychain delete failed"));

      // Save failure inside form -> shows role="alert"
      fireEvent.click(screen.getByRole("button", { name: "添加邮箱" }));
      fireEvent.change(screen.getByPlaceholderText("name@company.com"), {
        target: { value: "new@example.com" },
      });
      fireEvent.click(screen.getByRole("button", { name: "加密保存" }));
      expect((await screen.findByRole("alert")).textContent).toContain("SSRF host rejected");
    } finally {
      restore();
    }
  });

  it("R1-P2-28: CalendarConnectorSettings catches save, toggle, and delete errors and renders role=alert", async () => {
    const feed: CalendarFeedConfig = {
      id: "cal-1",
      name: "Team Calendar",
      sourceKind: "ics_url",
      location: "https://cal.example.com/feed.ics",
      enabled: true,
      domainScope: "work",
    };
    const upsertCalendarFeed = vi.fn(async () => {
      throw new Error("Blocked private ICS URL");
    });
    const deleteCalendarFeed = vi.fn(async () => {
      throw new Error("Calendar delete failed");
    });
    const { restore } = installMockVeloomClient({
      extensions: {
        upsertCalendarFeed,
        deleteCalendarFeed,
      },
    });

    try {
      render(
        <>
          <CalendarConnectorSettings calendarFeeds={[feed]} cardClass="lv2-card" onReload={async () => {}} />
          <ConfirmDialogHost />
        </>
      );

      // Toggle failure -> shows role="alert"
      fireEvent.click(screen.getByRole("button", { name: "停用" }));
      expect((await screen.findByRole("alert")).textContent).toContain("Blocked private ICS URL");

      // Delete failure -> confirms in modal then shows role="alert"
      fireEvent.click(screen.getByRole("button", { name: "删除日程源 Team Calendar" }));
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "删除" }));
      await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Calendar delete failed"));

      // Save failure inside form -> shows role="alert"
      fireEvent.click(screen.getByRole("button", { name: "添加日程源" }));
      fireEvent.change(screen.getByPlaceholderText("例如：工作日历"), {
        target: { value: "Private Cal" },
      });
      fireEvent.change(screen.getByPlaceholderText("https://calendar.example.com/private/basic.ics"), {
        target: { value: "https://127.0.0.1/cal.ics" },
      });
      fireEvent.click(screen.getByRole("button", { name: "保存日程源" }));
      expect((await screen.findByRole("alert")).textContent).toContain("Blocked private ICS URL");
    } finally {
      restore();
    }
  });

  it("R1-P2-31: PluginsSkillsDirectory SkillEmblem uses currentColor and semantic tokens instead of dark-mode-invisible #334155", () => {
    const { container } = render(
      <PluginsSkillsDirectory
        skills={[
          { name: "agent-reach", description: "Web fetch skill", path: "/skills/reach", scope: "global" },
          { name: "devtools-debug", description: "Debug skill", path: "/skills/debug", scope: "global" },
        ]}
        installedEntries={[]}
        hasProject={false}
        skillSearch=""
        onSkillSearchChange={() => {}}
        busyKeys={new Set()}
        runAction={async (_k, fn) => await fn()}
        onReloadExtensions={async () => {}}
        showNotice={() => {}}
      />
    );

    const tileSvgs = Array.from(container.querySelectorAll(".vl-skill-icon-tile svg"));
    expect(tileSvgs.length).toBe(2);
    for (const svg of tileSvgs) {
      expect(svg.innerHTML).not.toContain("#334155");
      expect(svg.innerHTML).not.toContain("#E2E8F0");
      expect(svg.innerHTML).toContain('stroke="currentColor"');
    }
    expect(tileSvgs.some((svg) => svg.innerHTML.includes('fill="var(--vl-surface)"'))).toBe(true);
  });

  it("R1-P2-32: Popover elevates portal z-index, clamps align=end to left viewport margin, and reacts to ResizeObserver", () => {
    let observedCallback: ResizeObserverCallback | null = null;
    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observedCallback = cb;
      }
      observe = observeSpy;
      unobserve = vi.fn();
      disconnect = disconnectSpy;
    }
    const origResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    const origInnerWidth = window.innerWidth;
    const origInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { value: 1000, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 600, configurable: true });

    let dynamicHeight = 120;
    const offsetWidthSpy = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(260);
    const offsetHeightSpy = vi
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(() => dynamicHeight);
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 20,
      y: 420,
      top: 420,
      bottom: 452,
      left: 20,
      right: 80,
      width: 60,
      height: 32,
      toJSON: () => ({}),
    });

    try {
      const { unmount } = render(
        <Popover
          defaultOpen
          portal
          align="end"
          side="bottom"
          ariaLabel="对齐浮层"
          trigger={({ toggle, open: _open, ...aria }) => (
            <button type="button" onClick={toggle} {...aria}>
              打开
            </button>
          )}
        >
          <div>内容</div>
        </Popover>
      );

      const dialog = screen.getByRole("dialog", { name: "对齐浮层" });
      expect(dialog.getAttribute("data-vl-popover-portal")).toBe("true");
      expect(dialog.className).toContain(popoverStyles.panelPortal);
      // rect.right (80) - width (260) = -180 -> clamped to 8px left margin
      expect(dialog.style.left).toBe("8px");
      expect(dialog.style.top).toBe("458px");
      expect(observeSpy).toHaveBeenCalled();

      // Dynamic growth triggers ResizeObserver -> panel flips above anchor instead of overflowing bottom
      dynamicHeight = 220;
      act(() => {
        observedCallback?.([], {} as ResizeObserver);
      });
      expect(dialog.style.top).toBe("auto");
      expect(dialog.style.bottom).toBe("186px");

      unmount();
      expect(disconnectSpy).toHaveBeenCalled();
    } finally {
      globalThis.ResizeObserver = origResizeObserver;
      Object.defineProperty(window, "innerWidth", { value: origInnerWidth, configurable: true });
      Object.defineProperty(window, "innerHeight", { value: origInnerHeight, configurable: true });
      offsetWidthSpy.mockRestore();
      offsetHeightSpy.mockRestore();
      rectSpy.mockRestore();
    }
  });

  it("R2-P2-22: MarketplaceCatalog.refresh during active search retains home metadata for installed plugins and still refreshes home on return", async () => {
    const notionHome = makeMarketItem("notion", {
      displayName: "Notion",
      brandColor: "#111111",
      logoUrl: "https://cdn.example.com/notion.png",
      installSpec: { kind: "mcp_http", url: "https://mcp.notion.com/mcp", authRequired: true },
    });
    const exaHome = makeMarketItem("exa", {
      displayName: "Exa",
      installSpec: { kind: "mcp_http", url: "https://mcp.exa.ai/mcp", authRequired: false },
    });
    let homeCalls = 0;

    const catalog = new MarketplaceCatalog({
      listMarketplace: async (input) => {
        if (!input?.query) {
          homeCalls += 1;
          return {
            sources: [],
            items: [
              homeCalls > 1 ? { ...notionHome, installed: true } : notionHome,
              homeCalls > 1 ? { ...exaHome, installed: true } : exaHome,
            ],
            discoveredInstalled: [],
            fetchedAt: `home-${homeCalls}`,
          };
        }
        return {
          sources: [],
          items: [{ ...exaHome, installed: true }],
          discoveredInstalled: [],
          fetchedAt: "search-exa",
        };
      },
      loadMoreMarketplace: async () => ({ ok: false, items: [], nextCursor: null, hasMore: false }),
    });

    await catalog.ensureLoaded();
    expect(homeCalls).toBe(1);

    await catalog.refresh(false, "exa");
    // Simulate post-install refresh while still viewing the "exa" search results
    await catalog.refresh(false);

    const snap = catalog.getSnapshot();
    expect(snap.query).toBe("exa");
    expect(snap.catalog?.items.map((item) => item.id)).toEqual(["exa"]);
    const mergedNotion = snap.installedCatalog?.items.find((item) => item.id === "notion");
    expect(mergedNotion?.brandColor).toBe("#111111");
    expect(mergedNotion?.logoUrl).toBe("https://cdn.example.com/notion.png");
    expect(mergedNotion?.installSpec.kind === "mcp_http" && mergedNotion.installSpec.authRequired).toBe(true);

    // Returning home after a mutation must fetch a fresh home catalog instead of stale cache
    await catalog.refresh(false, "");
    expect(homeCalls).toBe(2);
    expect(catalog.getSnapshot().catalog?.fetchedAt).toBe("home-2");
  });

  it("R1-P3-09: PluginsWorkbenchDetail hides ineffective config toggle in more menu when config panel is forced open", () => {
    const mailEntry: InstalledPluginEntry = {
      key: `veloom:${BUILTIN_MAIL_PLUGIN_ID}`,
      name: "Mail",
      displayName: "Mail",
      shortDescription: "Built-in mail",
      category: "connector",
      sourceName: "Veloom",
      sourceKind: "veloom",
      engineScope: "all",
      capabilities: ["skill"],
      enabled: true,
      authState: "ready",
      skills: [],
      manifest: {
        id: BUILTIN_MAIL_PLUGIN_ID,
        name: "Mail",
        version: "1.0.0",
        description: "Built-in mail",
        bundled: true,
        enabled: true,
        category: "connector",
        path: "/builtin/mail",
        skillsCount: 0,
        mcpServersCount: 0,
      },
    };
    const mcpEntry = makeInstalledMcpEntry("slack", "Slack");
    const baseProps = {
      returnLabel: "返回",
      onBack: () => {},
      configOpen: false,
      onToggleConfigOpen: vi.fn(),
      checkingAuth: new Map<string, PluginAuthProbeResult | null>(),
      loggingInKeys: new Set<string>(),
      busyKeys: new Set<string>(),
      latestViewRef: { current: { kind: "detail" as const, itemKey: mailEntry.key } },
      onRunPromptInChat: () => {},
      onSearchOpenMarket: () => {},
      onOpenManualMcp: () => {},
      onInstallMarketItem: async () => {},
      onToggleEnabled: async () => {},
      onRunAuthProbe: async () => {},
      onOpenLogin: async () => {},
      onRequestUninstall: () => {},
      invalidateAuth: () => {},
      recheckWithSavedConfig: () => {},
      runAction: async (_k: string, fn: () => Promise<void>) => await fn(),
      showNotice: () => {},
      onReloadExtensions: async () => {},
    };

    // 1. Built-in Mail plugin forces config panel open -> menu hides "编辑配置"
    const { rerender } = render(
      <PluginsWorkbenchDetail
        {...baseProps}
        detailKey={mailEntry.key}
        activeDetail={{ kind: "installed", entry: mailEntry, market: null }}
        authProbes={{}}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    expect(screen.queryByRole("menuitem", { name: /编辑配置|收起配置面板/ })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });

    // 2. MCP server requiring OAuth Client ID forces config open -> menu hides "编辑配置"
    rerender(
      <PluginsWorkbenchDetail
        {...baseProps}
        detailKey={mcpEntry.key}
        activeDetail={{ kind: "installed", entry: mcpEntry, market: null }}
        authProbes={{
          [mcpEntry.key]: {
            pluginKey: mcpEntry.key,
            state: "needs_config",
            requiresOAuthClientConfig: true,
          },
        }}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    expect(screen.queryByRole("menuitem", { name: /编辑配置|收起配置面板/ })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });

    // 3. Normal ready MCP server allows toggling config -> menu shows "编辑配置"
    rerender(
      <PluginsWorkbenchDetail
        {...baseProps}
        detailKey={mcpEntry.key}
        activeDetail={{ kind: "installed", entry: mcpEntry, market: null }}
        authProbes={{
          [mcpEntry.key]: {
            pluginKey: mcpEntry.key,
            state: "ready",
          },
        }}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    const editItem = screen.getByRole("menuitem", { name: "编辑配置" });
    fireEvent.click(editItem);
    expect(baseProps.onToggleConfigOpen).toHaveBeenCalledTimes(1);
  });

  it("R1-P3-11: PluginTokenGuides and PluginsHttpMcpAuthFields localize labels & placeholders cleanly in zh-CN and en-US", () => {
    const cjkRe = /[\u4e00-\u9fff]/;

    const yuqueEn = resolveEnvKeyGuide("YUQUE_TOKEN", "https://yuque.com/docs", "en-US");
    expect(cjkRe.test(yuqueEn.label)).toBe(false);
    expect(cjkRe.test(yuqueEn.placeholder)).toBe(false);
    expect(cjkRe.test(yuqueEn.browserLabel ?? "")).toBe(false);

    const customSecretEn = resolveEnvKeyGuide("CUSTOM_API_TOKEN", undefined, "en-US");
    expect(cjkRe.test(customSecretEn.placeholder)).toBe(false);
    expect(customSecretEn.placeholder).toContain("CUSTOM_API_TOKEN");

    const remoteEn = resolveRemoteMcpTokenGuide("https://mcp.exa.ai/mcp", "https://docs.exa.ai", "en-US");
    expect(cjkRe.test(remoteEn.tokenPlaceholder)).toBe(false);
    expect(cjkRe.test(remoteEn.browserButtonLabel ?? "")).toBe(false);

    const server: McpServerConfig = {
      id: "exa-1",
      name: "Exa",
      transport: "http",
      url: "https://mcp.exa.ai/mcp",
      enabled: true,
      source: "user",
    };

    setActiveLocale("zh-CN");
    const { rerender } = render(
      <PluginsHttpMcpAuthFields
        server={server}
        homepageUrl="https://docs.exa.ai"
        busy={false}
        importingGhCli={false}
        inlineMcpUrl="https://mcp.exa.ai/mcp"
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
        inlineMcpHeaders=""
        onChangeHeaders={() => {}}
        onOpenExternalUrl={() => {}}
        onCopyCallbackUri={() => {}}
      />
    );
    expect(screen.queryByText("Remote MCP URL")).toBeNull();
    expect(screen.getByText("服务端点")).toBeTruthy();

    act(() => setActiveLocale("en-US"));
    rerender(
      <PluginsHttpMcpAuthFields
        server={server}
        homepageUrl="https://docs.exa.ai"
        busy={false}
        importingGhCli={false}
        inlineMcpUrl="https://mcp.exa.ai/mcp"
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
        inlineMcpHeaders=""
        onChangeHeaders={() => {}}
        onOpenExternalUrl={() => {}}
        onCopyCallbackUri={() => {}}
      />
    );
    expect(screen.getByText("Endpoint")).toBeTruthy();
    expect(screen.getByPlaceholderText(/Optional: paste Exa API Key/)).toBeTruthy();
  });

  it("R1-P3-12: PluginAvatar resets cleanly in StrictMode without render-phase mutation, and source Switch uses neutral aria-label", async () => {
    const dataA = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
    const dataB = "data:image/png;base64,iVBORw0KGgo=";
    const { container, rerender } = render(
      <StrictMode>
        <PluginAvatar name="Alpha" logoUrl={dataA} size={32} />
      </StrictMode>
    );
    expect(container.querySelector("img")?.getAttribute("src")).toBe(dataA);

    rerender(
      <StrictMode>
        <PluginAvatar name="Beta" logoUrl={dataB} size={32} />
      </StrictMode>
    );
    expect(container.querySelector("img")?.getAttribute("src")).toBe(dataB);

    const { restore } = installMockVeloomClient({
      extensions: {
        listMarketplaceSources: async () => [
          {
            id: "veloom",
            name: "Veloom Built-in",
            kind: "mcp_registry",
            enabled: true,
            builtin: true,
          },
        ],
      },
    });
    try {
      render(
        <PluginsWorkbenchDialogs
          catalog={null}
          notice={null}
          busyKeys={new Set()}
          uninstallTarget={null}
          onCloseUninstall={() => {}}
          onConfirmUninstall={async () => {}}
          sourceManagerOpen
          onSourceManagerOpenChange={() => {}}
          mcpModalOpen={false}
          onMcpModalOpenChange={() => {}}
          mcpPrefill={null}
          cliModalOpen={false}
          onCliModalOpenChange={() => {}}
          restoreDialogFocus={() => {}}
          runAction={async (_k, fn) => await fn()}
          showNotice={() => {}}
          onReloadExtensions={async () => {}}
          onRefreshCatalog={async () => {}}
        />
      );
      const toggle = await screen.findByRole("switch", { name: "Veloom Built-in" });
      expect(toggle.getAttribute("aria-checked")).toBe("true");
    } finally {
      restore();
    }
  });

  it("R2-P3-05: FloatingToastViewport cleans up hoveredIds and reschedules auto-dismiss on unmount", () => {
    vi.useFakeTimers();
    const id = pushFloatingToast("Hovered toast cleanup", { scope: "right", durationMs: 2500 });
    try {
      const { unmount } = render(<FloatingToastViewport scope="right" />);
      const toastEl = screen.getByRole("status");
      fireEvent.mouseEnter(toastEl);

      // Unmount while hovered (no mouseLeave event fired)
      unmount();

      // Advance beyond the 1400ms rescheduled dismiss timeout
      act(() => {
        vi.advanceTimersByTime(1600);
      });

      // Remounting the viewport must NOT display a permanently stuck toast
      render(<FloatingToastViewport scope="right" />);
      expect(screen.queryByText("Hovered toast cleanup")).toBeNull();
    } finally {
      dismissFloatingToast(id);
    }
  });

  it("R2-P3-07: PluginsWorkbenchView tracks concurrent logins per plugin key and blocks duplicate login clicks", async () => {
    const entryA = makeInstalledMcpEntry("alpha", "Alpha");
    const entryB = makeInstalledMcpEntry("beta", "Beta");
    const loginA = deferred<{ ok: boolean; result: PluginAuthProbeResult }>();
    const loginB = deferred<{ ok: boolean; result: PluginAuthProbeResult }>();
    const openPluginAuthWindow = vi.fn((input: { pluginKey: string }) =>
      input.pluginKey === entryA.key ? loginA.promise : loginB.promise
    );

    const { restore } = installMockVeloomClient({
      extensions: {
        openPluginAuthWindow,
      },
    });

    try {
      render(<ConcurrentPluginLoginHarness entryA={entryA} entryB={entryB} />);
      // Start login for Alpha
      fireEvent.click(screen.getByRole("button", { name: "浏览器登录" }));
      expect(screen.getByRole("button", { name: "等待浏览器授权…" }).hasAttribute("disabled")).toBe(true);

      // Switch to Beta and start login for Beta
      fireEvent.click(screen.getByRole("button", { name: "open-b" }));
      fireEvent.click(screen.getByRole("button", { name: "浏览器登录" }));
      expect(openPluginAuthWindow).toHaveBeenCalledTimes(2);

      // Resolve Beta first
      await act(async () => {
        loginB.resolve({ ok: true, result: { pluginKey: entryB.key, state: "ready" } });
        await loginB.promise;
      });

      // Switch back to Alpha -> Alpha must STILL be in logging-in state (scalar lock bug fixed!)
      fireEvent.click(screen.getByRole("button", { name: "open-a" }));
      expect(screen.getByRole("button", { name: "等待浏览器授权…" }).hasAttribute("disabled")).toBe(true);

      // Now finish Alpha
      await act(async () => {
        loginA.resolve({ ok: true, result: { pluginKey: entryA.key, state: "ready" } });
        await loginA.promise;
      });
      await waitFor(() => {
        expect(screen.queryByRole("button", { name: "等待浏览器授权…" })).toBeNull();
      });
    } finally {
      restore();
    }
  });

  it("R3-P3-06: ProviderBrandIcon and PluginAvatar never fetch raw https:// directly from the renderer", async () => {
    const requestedSrcs: string[] = [];
    const createdImages: Array<{ onload: (() => void) | null; src: string }> = [];
    const OrigImage = globalThis.Image;
    class SpyImage {
      referrerPolicy = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = "";
      get src() {
        return this._src;
      }
      set src(value: string) {
        this._src = value;
        requestedSrcs.push(value);
      }
      constructor() {
        createdImages.push(this);
      }
    }
    globalThis.Image = SpyImage as unknown as typeof Image;

    try {
      // 1. Without Veloom desktop client: no external https:// fetch, renders crisp local fallback
      expect(resolveProxiedBrandIconUrl("https://cdn.agentclientprotocol.com/devin.svg", false)).toBeNull();
      const { container: noHostBrand } = render(
        <ProviderBrandIcon
          provider={{
            id: "devin",
            kind: "acp",
            label: "Devin",
            iconUrl: "https://cdn.agentclientprotocol.com/devin.svg",
          }}
        />
      );
      expect(requestedSrcs).toEqual([]);
      expect(noHostBrand.querySelector(".vl-brand-fallback")).not.toBeNull();

      const { container: noHostAvatar } = render(
        <PluginAvatar
          name="Devin"
          logoUrl="https://cdn.example.com/devin.png"
          logoFallbacks={["http://insecure.example/devin.png"]}
          size={32}
        />
      );
      expect(noHostAvatar.querySelector("img")).toBeNull();
      expect(noHostAvatar.textContent).toBe("D");

      // 2. With Veloom desktop client: routes https:// strictly through veloom-media://plugin-icon/
      const { restore } = installMockVeloomClient();
      try {
        const { container: proxiedBrand } = render(
          <ProviderBrandIcon
            provider={{
              id: "devin",
              kind: "acp",
              label: "Devin",
              iconUrl: "https://cdn.agentclientprotocol.com/devin.svg",
            }}
          />
        );
        expect(requestedSrcs.length).toBe(1);
        expect(requestedSrcs[0]?.startsWith("veloom-media://plugin-icon/?")).toBe(true);
        expect(requestedSrcs.some((src) => src.startsWith("https://"))).toBe(false);

        act(() => {
          createdImages[0]?.onload?.();
        });
        const img = proxiedBrand.querySelector("img");
        expect(img?.getAttribute("src")).toBe(requestedSrcs[0]);

        // PluginAvatar also rejects insecure http:// URLs even when desktop client is active
        const { container: httpAvatar } = render(
          <PluginAvatar name="Insecure" logoUrl="http://insecure.example/icon.png" size={32} />
        );
        expect(httpAvatar.querySelector("img")).toBeNull();
      } finally {
        restore();
      }
    } finally {
      globalThis.Image = OrigImage;
    }
  });

  it("R4-P3-06: Primitives index keeps live Input primitive and drops dead SearchInput/SettingRow/SettingSection", () => {
    expect(Primitives.Input).toBeDefined();
    expect("SearchInput" in Primitives).toBe(false);
    expect("SettingRow" in Primitives).toBe(false);
    expect("SettingSection" in Primitives).toBe(false);
  });
});
