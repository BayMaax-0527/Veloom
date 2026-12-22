import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttachableWorkspaceFile, DeliveryReview } from "@veloom/shared/LoomDelivery";
import type { LiteReplyDraft } from "@veloom/shared/LoomLite";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { ReviewContent } from "./CoreDeliveryReviewParts.js";
import { MailAttachmentPicker, MailCcEditor } from "./MailDraftExtras.js";
import { ProductEditDialog } from "./RightAgentWorkEditors.js";
import type { AgentController } from "../app/UseProactiveAgent.js";

let restoreClient: (() => void) | null = null;

afterEach(() => {
  cleanup();
  restoreClient?.();
  restoreClient = null;
});

const SAMPLE_FILES: AttachableWorkspaceFile[] = [
  {
    originalId: "orig-1",
    name: "报价单.xlsx",
    locator: "quotes/报价单.xlsx",
    bytes: 120 * 1024,
    version: "abcdef1234567890abcdef1234567890",
    projectName: "Q4 采购",
    domain: "work",
  },
  {
    originalId: "orig-2",
    name: "合同条款.md",
    locator: "legal/合同条款.md",
    bytes: 150 * 1024,
    version: "11111122222233334444555566667777",
    projectName: "Q4 采购",
    domain: "work",
  },
  {
    originalId: "orig-3",
    name: "大体积附件.pdf",
    locator: "specs/大体积附件.pdf",
    bytes: 420 * 1024,
    version: "99999988888877776666555544443333",
    projectName: "Q4 采购",
    domain: "work",
  },
  {
    originalId: "orig-4",
    name: "补充说明1.txt",
    locator: "补充说明1.txt",
    bytes: 2 * 1024,
    version: "aaaa1111bbbb2222cccc3333dddd4444",
    projectName: "Q4 采购",
    domain: "work",
  },
  {
    originalId: "orig-5",
    name: "补充说明2.txt",
    locator: "补充说明2.txt",
    bytes: 2 * 1024,
    version: "eeee5555ffff66667777888899990000",
    projectName: "Q4 采购",
    domain: "work",
  },
];

describe("Phase 4 Delivery UI (B2-02 / B2-03 Exec / B2-04 Write)", () => {
  it("MailCcEditor adds valid Cc chips, blocks primary recipient/invalid/duplicates, and shows no-Bcc hint", () => {
    const onChange = vi.fn();
    render(
      <MailCcEditor value={["finance@example.com"]} primaryRecipient="lead@example.com" onChange={onChange} />
    );

    expect(screen.getByText(/不支持密送/)).toBeTruthy();
    const input = screen.getByLabelText("添加抄送邮箱");

    fireEvent.change(input, { target: { value: "not-an-email" } });
    fireEvent.click(screen.getByRole("button", { name: /添加抄送/ }));
    expect(screen.getByRole("alert").textContent).toContain("格式无效");
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "lead@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: /添加抄送/ }));
    expect(screen.getByRole("alert").textContent).toContain("主收件人重复");

    fireEvent.change(input, { target: { value: "legal@example.com" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith(["finance@example.com", "legal@example.com"]);

    fireEvent.click(screen.getByRole("button", { name: "移除抄送 finance@example.com" }));
    expect(onChange).toHaveBeenCalledWith([]);
  });

  it("MailAttachmentPicker enforces 512 KiB size limit and 4-file count limit immediately", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <MailAttachmentPicker domain="work" selectedIds={["orig-1"]} files={SAMPLE_FILES} onChange={onChange} />
    );

    // 120 KiB + 420 KiB = 540 KiB > 512 KiB -> immediately blocked with alert
    fireEvent.click(screen.getByLabelText(/大体积附件\.pdf/));
    expect(screen.getByRole("alert").textContent).toContain("512 KiB");
    expect(onChange).not.toHaveBeenCalled();

    // 120 KiB + 150 KiB = 270 KiB <= 512 KiB -> allowed
    fireEvent.click(screen.getByLabelText(/合同条款\.md/));
    expect(onChange).toHaveBeenCalledWith(["orig-1", "orig-2"]);

    // Already at 4 files -> 5th file blocked immediately
    onChange.mockClear();
    rerender(
      <MailAttachmentPicker
        domain="work"
        selectedIds={["orig-1", "orig-2", "orig-4", "orig-5"]}
        files={SAMPLE_FILES}
        onChange={onChange}
      />
    );
    fireEvent.click(screen.getByLabelText(/大体积附件\.pdf/));
    expect(screen.getByRole("alert").textContent).toContain("最多附带 4 个空间文件");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("ProductEditDialog saves edited Cc and workspace attachmentRefs via agent.run", async () => {
    restoreClient = installMockVeloomClient({
      loom2: {
        listAttachableFiles: async () => SAMPLE_FILES.slice(0, 2),
      },
    }).restore;
    const run = vi.fn(async () => true);
    const close = vi.fn();
    const agent = {
      run,
      error: "",
      focusedDomain: "work",
      card: { domain: "work" },
    } as unknown as AgentController;
    const draft: LiteReplyDraft = {
      id: "draft-1",
      revision: 2,
      channel: "email",
      subject: "报价回复",
      recipient: "lead@example.com",
      sourceRef: "orig-mail-1",
      bodyText: "已附上最新报价单。",
      dependencies: [],
    };

    render(<ProductEditDialog agent={agent} edit={{ cardId: "card-1", product: draft }} close={close} />);

    const ccInput = screen.getByLabelText("添加抄送邮箱");
    fireEvent.change(ccInput, { target: { value: "ops@example.com" } });
    fireEvent.keyDown(ccInput, { key: "Enter" });

    await waitFor(() => expect(screen.getByLabelText(/报价单\.xlsx/)).toBeTruthy());
    fireEvent.click(screen.getByLabelText(/报价单\.xlsx/));

    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        op: "edit",
        cardId: "card-1",
        productId: "draft-1",
        revision: 2,
        cc: ["ops@example.com"],
        attachmentRefs: ["orig-1"],
      })
    );
  });

  it("ReviewContent renders email Cc + attachment sizes, Feishu task metadata, and macOS calendar write metadata", () => {
    const baseProposal = {
      id: "p1",
      kind: "draft" as const,
      state: "preview" as const,
      targetRef: "ref1",
      refs: ["ref1"],
      body: "正文内容",
      target: "lead@example.com",
      title: "回复报价",
      risk: "",
      edited: true,
    };

    const mailView: DeliveryReview = {
      reviewId: "rev-mail",
      item: { id: "c1", revision: 1, proposal: "p1" },
      kind: "draft",
      channel: "mail_reply",
      title: "回复报价",
      target: "lead@example.com",
      from: "chen@example.com",
      cc: ["finance@example.com"],
      attachmentNames: ["quotes/报价单.xlsx"],
      attachmentVersions: ["abcdef1234567890"],
      attachmentSizes: [122880],
      attachmentLimitBytes: 524288,
      subject: "Re: 报价",
      thread: "<msg@example.com>",
      body: "请查收报价单。",
      risk: "",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const { rerender } = render(<ReviewContent entry={{ view: mailView, proposal: baseProposal }} />);
    expect(screen.getByText("finance@example.com")).toBeTruthy();
    expect(screen.getByText(/120 KiB/)).toBeTruthy();
    expect(screen.getByText(/SHA-256 abcdef123456/)).toBeTruthy();

    const taskView: DeliveryReview = {
      ...mailView,
      reviewId: "rev-task",
      channel: "plugin_cli",
      pluginActionLabel: "创建飞书任务",
      pluginTaskMeta: {
        title: "核对终版合同",
        assignee: "王敏",
        dueAt: "2026-12-25",
        listName: "Q4 采购清单",
      },
      cc: undefined,
      attachmentNames: undefined,
      target: "Q4 采购清单",
      from: "飞书",
    };
    rerender(<ReviewContent entry={{ view: taskView, proposal: baseProposal }} />);
    expect(screen.getByText(/创建飞书任务/)).toBeTruthy();
    expect(screen.getByText("王敏")).toBeTruthy();
    expect(screen.getByText("2026-12-25")).toBeTruthy();

    const calView: DeliveryReview = {
      ...mailView,
      reviewId: "rev-cal",
      channel: "calendar_write",
      cc: undefined,
      attachmentNames: undefined,
      calendarMeta: {
        account: "iCloud",
        calendarTitle: "工作个人日历",
        startIso: "2026-12-24T06:00:00.000Z",
        endIso: "2026-12-24T07:00:00.000Z",
        timezone: "Asia/Shanghai",
        location: "3楼会议室B",
        duplicateRisk: "与「周例会」重叠 30 分钟",
        syncNote: "仅创建本人日程，不发送参会邀请；若该日历已开启云端同步，变更将同步至云端。",
      },
      subject: "采购终审沟通会",
    };
    rerender(<ReviewContent entry={{ view: calView, proposal: baseProposal }} />);
    expect(screen.getByText("写入 macOS 日历")).toBeTruthy();
    expect(screen.getByText("工作个人日历")).toBeTruthy();
    expect(screen.getByText(/不发送参会邀请/)).toBeTruthy();
    expect(screen.getByText(/周例会/)).toBeTruthy();

    const pluginMsgView: DeliveryReview = {
      ...mailView,
      reviewId: "rev-group",
      channel: "plugin_cli",
      pluginActionLabel: "发送飞书群消息",
      pluginTargetMeta: {
        chatId: "oc_group_88",
        groupName: "项目同步群",
        identityKind: "user",
        originSnippet: "请确认今天上线窗口",
      },
      cc: undefined,
      attachmentNames: undefined,
      target: "项目同步群",
      from: "飞书 · alice",
    };
    rerender(<ReviewContent entry={{ view: pluginMsgView, proposal: baseProposal }} />);
    expect(screen.getByText("oc_group_88")).toBeTruthy();
    expect(screen.getByText("个人身份")).toBeTruthy();
    expect(screen.getByText("请确认今天上线窗口")).toBeTruthy();
  });

  it("MailAttachmentPicker blocks duplicate basenames across folders and MailCcEditor commits on blur", () => {
    const onChange = vi.fn();
    const dupFiles: AttachableWorkspaceFile[] = [
      SAMPLE_FILES[0]!,
      { ...SAMPLE_FILES[0]!, originalId: "orig-dup", locator: "archive/报价单.xlsx" },
    ];
    render(
      <MailAttachmentPicker domain="work" selectedIds={["orig-1"]} files={dupFiles} onChange={onChange} />
    );
    fireEvent.click(screen.getByLabelText(/archive\/报价单\.xlsx/));
    expect(screen.getByRole("alert").textContent).toContain("同名文件");
    expect(onChange).not.toHaveBeenCalled();

    cleanup();
    const onCcChange = vi.fn();
    render(<MailCcEditor value={[]} primaryRecipient="lead@example.com" onChange={onCcChange} />);
    const input = screen.getByLabelText("添加抄送邮箱");
    fireEvent.change(input, { target: { value: "ops@example.com" } });
    fireEvent.blur(input);
    expect(onCcChange).toHaveBeenCalledWith(["ops@example.com"]);
  });
});
