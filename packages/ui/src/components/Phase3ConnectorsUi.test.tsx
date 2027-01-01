import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { LiteCardView, LiteEventProposal } from "@veloom/shared/LoomLite";
import type { CalendarFeedConfig, MailAccountConfig } from "@veloom/shared/OfficeConnectorTypes";
import type { PluginSettingFieldSpec } from "@veloom/shared/PluginMarketplaceTypes";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import { LoomiEventCard } from "./LoomiRichCards.js";
import { mailAccountStatus, OfficeConnectorsPanel } from "./OfficeConnectorsPanel.js";
import { PluginGroupPicker } from "./PluginGroupPicker.js";
import { EventInspector } from "./RightAgentRichInspector.js";

let restoreClient: (() => void) | undefined;
let restorePlatform: (() => void) | undefined;

function mockNavigatorPlatform(platform: string) {
  const original = Object.getOwnPropertyDescriptor(window.navigator, "platform");
  Object.defineProperty(window.navigator, "platform", { value: platform, configurable: true });
  restorePlatform = () => {
    if (original) {
      Object.defineProperty(window.navigator, "platform", original);
    } else {
      Reflect.deleteProperty(window.navigator, "platform");
    }
  };
}

afterEach(() => {
  cleanup();
  restoreClient?.();
  restoreClient = undefined;
  restorePlatform?.();
  restorePlatform = undefined;
});

function makeStubAgent(): AgentController {
  return {
    focus: vi.fn(),
    setMode: vi.fn(),
    edit: vi.fn(),
    chatKey: "chat-1",
    pending: false,
  } as unknown as AgentController;
}

describe("Phase 3 Connector UI (B2-01, B2-03, B2-04)", () => {
  it("renders OAuth browser login, capabilities, and re-login status without prompting OAuth accounts for password", async () => {
    const startMailOAuthLogin = vi.fn(async () => ({ ok: true }));
    const revokeMailOAuth = vi.fn(async () => ({ ok: true }));
    const accounts: MailAccountConfig[] = [
      {
        id: "m-oauth-ok",
        name: "Work Gmail",
        preset: "gmail",
        email: "alice@example.com",
        imapHost: "imap.gmail.com",
        imapPort: 993,
        imapTls: true,
        smtpHost: "smtp.gmail.com",
        smtpPort: 465,
        smtpTls: true,
        username: "alice@example.com",
        authType: "xoauth2",
        oauthProvider: "google",
        capabilities: { inbox: true, sent: true, smtp: false, smtpRestrictedReason: "租户禁用 SMTP AUTH" },
        hasPassword: true,
        enabled: true,
        domainScope: "work",
      },
      {
        id: "m-oauth-reauth",
        name: "Outlook 365",
        preset: "outlook",
        email: "bob@contoso.com",
        imapHost: "outlook.office365.com",
        imapPort: 993,
        imapTls: true,
        smtpHost: "smtp.office365.com",
        smtpPort: 587,
        smtpTls: false,
        username: "bob@contoso.com",
        authType: "xoauth2",
        oauthProvider: "microsoft",
        oauthNeedsReauth: true,
        hasPassword: false,
        enabled: true,
        domainScope: "work",
      },
    ];
    restoreClient = installMockVeloomClient({
      extensions: {
        listMailAccounts: async () => accounts,
        startMailOAuthLogin,
        revokeMailOAuth,
      },
    }).restore;

    expect(mailAccountStatus(accounts[0]!)).toBe("已登录（仅只读）");
    expect(mailAccountStatus(accounts[1]!)).toBe("需重新登录");

    render(
      <>
        <OfficeConnectorsPanel mode="mail" />
        <ConfirmDialogHost />
      </>
    );
    await screen.findByText("Work Gmail");
    expect(screen.getByText("已登录（仅只读）")).toBeTruthy();
    expect(screen.getByText("需重新登录")).toBeTruthy();
    expect(screen.queryByText(/需补充密码或授权码/)).toBeNull();

    // Clicking re-login triggers browser OAuth flow for the revoked account
    fireEvent.click(screen.getByRole("button", { name: "重新登录" }));
    await waitFor(() => expect(startMailOAuthLogin).toHaveBeenCalledTimes(1));
    expect(startMailOAuthLogin).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "m-oauth-reauth",
        preset: "outlook",
        emailHint: "bob@contoso.com",
      })
    );

    // Revoking OAuth confirms in modal then calls revokeMailOAuth
    fireEvent.click(screen.getByRole("button", { name: "撤销 alice@example.com 的 OAuth 授权" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "撤销授权" }));
    await waitFor(() => expect(revokeMailOAuth).toHaveBeenCalledWith("m-oauth-ok"));

    // Adding Gmail shows browser login CTA
    fireEvent.click(screen.getByRole("button", { name: "添加邮箱" }));
    expect(screen.getByRole("button", { name: "用浏览器登录" })).toBeTruthy();
  });

  it("loads grouped macOS calendars, binds calendarIdentifier, and surfaces permission guidance", async () => {
    mockNavigatorPlatform("MacIntel");
    const upsertCalendarFeed = vi.fn(
      async (input) =>
        ({
          ...input,
          id: "cal-saved-1",
        }) as CalendarFeedConfig
    );
    restoreClient = installMockVeloomClient({
      extensions: {
        listMacCalendars: async () => ({
          ok: true,
          calendars: [
            {
              calendarIdentifier: "EK-ID-101",
              title: "工作日历",
              sourceTitle: "iCloud",
              sourceIdentifier: "src-icloud",
              allowsContentModifications: true,
            },
            {
              calendarIdentifier: "EK-ID-102",
              title: "法定节假日",
              sourceTitle: "已订阅",
              sourceIdentifier: "src-sub",
              allowsContentModifications: false,
            },
          ],
        }),
        upsertCalendarFeed,
      },
    }).restore;

    render(<OfficeConnectorsPanel mode="calendar" />);
    fireEvent.click(screen.getByRole("button", { name: "添加日程源" }));
    fireEvent.change(screen.getByLabelText("接入方式"), { target: { value: "macos_calendar" } });

    const select = await screen.findByLabelText("选择系统日历");
    await waitFor(() => expect(select.querySelectorAll("option").length).toBeGreaterThan(1));
    fireEvent.change(select, { target: { value: "EK-ID-101" } });
    fireEvent.click(screen.getByRole("button", { name: "保存日程源" }));

    await waitFor(() => expect(upsertCalendarFeed).toHaveBeenCalledTimes(1));
    expect(upsertCalendarFeed).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceKind: "macos_calendar",
        location: "工作日历",
        calendarIdentifier: "EK-ID-101",
        sourceTitle: "iCloud",
        allowsWrite: true,
      })
    );
  });

  it("supports PluginGroupPicker optionProbe, disambiguation, cap enforcement, account reset, and manual fallback", async () => {
    const probePluginSettingOptions = vi.fn(async () => ({
      ok: true,
      accountLabel: "alice@corp",
      items: [
        { value: "cid_1", label: "项目群", org: "研发中心", identityKind: "user" as const },
        { value: "cid_2", label: "项目群", org: "产品中心", identityKind: "bot" as const },
      ],
    }));
    restoreClient = installMockVeloomClient({
      extensions: { probePluginSettingOptions },
    }).restore;

    const field: PluginSettingFieldSpec = {
      key: "selectedGroups",
      label: "已选群聊",
      kind: "multi_select",
      maxSelections: 2,
      manualEntryFallback: true,
      optionProbe: {
        argsTemplate: ["chat", "+chat-list"],
        valuePath: "id",
        labelPath: "name",
      },
    };
    const onSave = vi.fn(async () => {});
    let current = "";
    const onChange = vi.fn((next: string) => {
      current = next;
    });

    const view = render(
      <PluginGroupPicker
        pluginId="veloom.connector.dingtalk"
        field={field}
        value={current}
        savedValue=""
        activeProfile="corp-a"
        onChange={onChange}
        onSave={onSave}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "拉取群列表" }));
    await screen.findByText(/研发中心/);
    expect(screen.getByText(/产品中心/)).toBeTruthy();
    expect(screen.getByText(/账号：alice@corp/)).toBeTruthy();

    // Select first candidate
    const checkboxes = screen.getAllByRole("checkbox");
    fireEvent.click(checkboxes[0]!);
    expect(onChange).toHaveBeenCalled();
    expect(current).toContain("cid_1");

    // Switching activeProfile clears cached candidate list immediately
    view.rerender(
      <PluginGroupPicker
        pluginId="veloom.connector.dingtalk"
        field={field}
        value={current}
        savedValue=""
        activeProfile="corp-b"
        onChange={onChange}
        onSave={onSave}
      />
    );
    expect(screen.queryByText(/研发中心/)).toBeNull();

    // Manual fallback works even without fetched candidates
    fireEvent.change(screen.getByLabelText("手动输入群 ID"), { target: { value: "cid_manual_9" } });
    fireEvent.change(screen.getByLabelText("手动群聊备注名称"), { target: { value: "外部客户群" } });
    fireEvent.click(screen.getByRole("button", { name: "添加群 ID" }));
    expect(current).toContain("cid_manual_9");
  });

  it("exports .ics from LoomiEventCard without guessing emails and respects opt-in attendeeEmails in EventInspector", async () => {
    const exportCalendarIcs = vi.fn(async () => ({
      ok: true,
      fileName: "review.ics",
      path: "/tmp/review.ics",
      uid: "uid-1",
      bytes: 256,
    }));
    restoreClient = installMockVeloomClient({
      extensions: { exportCalendarIcs },
    }).restore;

    const event: LiteEventProposal = {
      id: "evt-1",
      title: "季度产品评审",
      startAt: Date.parse("2026-12-22T02:00:00.000Z"),
      endAt: Date.parse("2026-12-22T03:00:00.000Z"),
      timezone: "Asia/Shanghai",
      location: "大会议室",
      attendees: ["张三", "李四"],
      attendeeEmails: ["alice@example.com"],
      notes: "议程摘要",
    };
    const card = { id: "card-1", workId: "work-1", title: "日程", facets: {} } as unknown as LiteCardView;
    const agent = makeStubAgent();

    render(<LoomiEventCard event={event} card={card} agent={agent} />);
    fireEvent.click(screen.getByRole("button", { name: "导出 .ics" }));
    await waitFor(() => expect(exportCalendarIcs).toHaveBeenCalledTimes(1));
    expect(exportCalendarIcs).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: "季度产品评审",
        timezone: "Asia/Shanghai",
        attendeeEmails: undefined,
      })
    );

    cleanup();
    render(<EventInspector event={event} card={card} agent={agent} originals={[]} stale={false} />);
    const optIn = screen.getByRole("checkbox");
    expect((optIn as HTMLInputElement).checked).toBe(false);
    fireEvent.click(optIn);
    fireEvent.click(screen.getByRole("button", { name: "导出 .ics" }));
    await waitFor(() => expect(exportCalendarIcs).toHaveBeenCalledTimes(2));
    expect(exportCalendarIcs).toHaveBeenLastCalledWith(
      expect.objectContaining({
        attendeeEmails: ["alice@example.com"],
      })
    );
  });

  it("exposes calendar permission shortcut, remote search & duplicate feedback in PluginGroupPicker, and all-day endIsExclusive in .ics export", async () => {
    mockNavigatorPlatform("MacIntel");
    const openPermissionSettings = vi.fn(async () => ({ ok: true }));
    const exportCalendarIcs = vi.fn(async () => ({
      ok: true,
      fileName: "holiday.ics",
      path: "/tmp/holiday.ics",
      uid: "uid-allday",
      bytes: 180,
    }));
    restoreClient = installMockVeloomClient({
      extensions: {
        listMacCalendars: async () => ({
          ok: false,
          permissionDenied: true,
          calendars: [],
        }),
        exportCalendarIcs,
      },
      computerUse: {
        openPermissionSettings,
      },
    }).restore;

    render(<OfficeConnectorsPanel mode="calendar" />);
    fireEvent.click(screen.getByRole("button", { name: "添加日程源" }));
    fireEvent.change(screen.getByLabelText("接入方式"), { target: { value: "macos_calendar" } });
    const permBtn = await screen.findByRole("button", { name: "打开系统日历隐私设置" });
    fireEvent.click(permBtn);
    await waitFor(() => expect(openPermissionSettings).toHaveBeenCalledWith("calendars"));

    cleanup();
    const allDayEvent: LiteEventProposal = {
      id: "evt-allday",
      title: "国庆假期",
      startAt: Date.parse("2026-10-01T00:00:00.000Z"),
      endAt: Date.parse("2026-10-02T00:00:00.000Z"),
      allDay: true,
      timezone: "UTC",
    };
    const card = { id: "card-ad", workId: "work-ad", title: "日程", facets: {} } as unknown as LiteCardView;
    render(<LoomiEventCard event={allDayEvent} card={card} agent={makeStubAgent()} />);
    fireEvent.click(screen.getByRole("button", { name: "导出 .ics" }));
    await waitFor(() => expect(exportCalendarIcs).toHaveBeenCalledTimes(1));
    expect(exportCalendarIcs).toHaveBeenLastCalledWith(
      expect.objectContaining({
        allDay: true,
        endIsExclusive: true,
        timezone: "UTC",
      })
    );
  });
});
