import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { LiteCardView, LiteTurn, LiteWorkView } from "@veloom/shared/LoomLite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { LoomiTurnCards } from "./LoomiCards.js";
import { MarkdownView } from "./MarkdownView.js";
import { MessageTimeline } from "./MessageTimeline.js";
import {
  copyMarkdownTableToClipboard,
  copyRichMarkdownToClipboard,
  formatTsvCell,
  renderRichMarkdownForClipboard,
  renderTableForClipboard,
} from "./markdown/RichClipboardCopy.js";
import { DeliverableCard } from "./RightAgentWorkCards.js";

const ALLOWED_HTML_TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "strong",
  "em",
  "del",
  "code",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "li",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "a",
  "hr",
  "br",
]);

class MockClipboardItem {
  readonly items: Record<string, Blob>;
  constructor(items: Record<string, Blob>) {
    this.items = items;
  }
}

async function readBlobText(blob: Blob): Promise<string> {
  if (typeof blob.text === "function") return blob.text();
  return new Response(blob).text();
}

function createStubAgent(): AgentController {
  const now = Date.now();
  const noop = async () => {};
  return {
    view: { turns: [], cards: [], work: [], gaps: [] },
    loading: false,
    pending: false,
    selection: null,
    card: null,
    mode: "chat",
    chatKey: "chat",
    highlightedTurnId: null,
    setMode: () => {},
    focus: () => {},
    clearFocus: () => {},
    run: vi.fn(noop) as unknown as AgentController["run"],
    refresh: vi.fn(noop),
    edit: () => {},
    draft: () => ({ text: "", paths: [], copies: {} }),
    createdAt: now,
  } as unknown as AgentController;
}

describe("Wave 1: RichClipboardCopy HTML & plain text rendering", () => {
  const originalClipboardItem = globalThis.ClipboardItem;

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, "ClipboardItem", {
      configurable: true,
      writable: true,
      value: originalClipboardItem,
    });
  });

  it("renders headings, inline formatting, nested lists, code blocks, and bordered tables within strict HTML whitelist", () => {
    const md = [
      "# Q4 总结",
      "",
      "这是一段包含 **加粗**、*斜体*、~~删除~~ 和 `inline_code` 的内容。",
      "",
      "> 关键提示：请核对明细。",
      "",
      "- 外层条目",
      "  - 内层子项",
      "- [x] 已完成任务",
      "",
      "1. 第一步",
      "2. 第二步",
      "",
      "```ts",
      "const total = 120;",
      "```",
      "",
      "| 部门 | 金额 |",
      "| :--- | ---: |",
      "| **研发** | 120 万 |",
      "| 市场 | 45 万 |",
      "",
      "---",
      "",
      "访问 [Veloom 官网](https://veloom.app/docs) 或联系 [支持邮箱](mailto:support@veloom.app)。",
    ].join("\n");

    const { html, plain } = renderRichMarkdownForClipboard(md);

    // Every emitted HTML tag must belong strictly to the 22-tag whitelist
    const emittedTags = Array.from(html.matchAll(/<\/?([a-z0-9]+)(?=[\s/>])/gi), (m) => m[1]!.toLowerCase());
    expect(emittedTags.length).toBeGreaterThan(0);
    for (const tag of emittedTags) {
      expect(ALLOWED_HTML_TAGS.has(tag)).toBe(true);
    }

    // Structural HTML checks & inline table border/padding CSS for Word/Feishu/Outlook
    expect(html).toContain("<h1 ");
    expect(html).toContain("<strong>加粗</strong>");
    expect(html).toContain("<em>斜体</em>");
    expect(html).toContain("<del>删除</del>");
    expect(html).toContain("<pre ");
    expect(html).toContain("const total = 120;");
    expect(html).toContain("<blockquote ");
    expect(html).toContain("<ul ");
    expect(html).toContain("<ol ");
    expect(html).toContain("border-collapse:collapse");
    expect(html).toContain("border:1px solid #d0d7de;padding:6px 10px");
    expect(html).toContain("text-align:right;");
    expect(html).toContain('<a href="https://veloom.app/docs"');
    expect(html).toContain('<a href="mailto:support@veloom.app"');
    expect(html).toContain("<hr ");

    // Plain text has no raw Markdown syntax noise
    expect(plain).not.toContain("**");
    expect(plain).not.toContain("###");
    expect(plain).not.toContain("# Q4");
    expect(plain).not.toContain("| ---");
    expect(plain).not.toContain("```");
    expect(plain).toContain("Q4 总结");
    expect(plain).toContain("这是一段包含 加粗、斜体、删除 和 inline_code 的内容。");
    expect(plain).toContain("• 外层条目");
    expect(plain).toContain("  • 内层子项");
    expect(plain).toContain("1. 第一步");
    expect(plain).toContain("部门\t金额");
    expect(plain).toContain("研发\t120 万");
    expect(plain).toContain("Veloom 官网 (https://veloom.app/docs)");
  });

  it("preserves reference links and checks their scheme in both channels", () => {
    const { html, plain } = renderRichMarkdownForClipboard(
      "[预算][Q4] [无效][bad]\n\n[q4]: https://example.invalid/a\n[bad]: javascript:alert(1)"
    );
    expect(html).toContain('href="https://example.invalid/a"');
    expect(plain).toContain("预算 (https://example.invalid/a)");
    expect(html + plain).not.toContain("javascript:");
  });
  it("escapes raw HTML XSS payloads and strips unsafe link schemes", () => {
    const hostile = [
      '<script>alert("xss")</script>',
      "",
      '内联 <img src=x onerror="alert(1)"> 与 <iframe src="https://evil.example"></iframe>',
      "",
      "[点我](javascript:alert(1)) | [数据](data:text/html,<script>alert(1)</script>) | [本地](file:///etc/passwd) | [凭据](https://user:pass@evil.example/x)",
    ].join("\n");

    const { html, plain } = renderRichMarkdownForClipboard(hostile);

    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/<img\b/i);
    expect(html).not.toMatch(/<iframe\b/i);
    expect(html).not.toMatch(/<a\b/i);
    expect(html).not.toMatch(/javascript:/i);
    expect(html).not.toMatch(/file:\/\/\//i);
    expect(html).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(html).toContain("点我");
    expect(html).toContain("数据");

    // Plain text preserves safe labels without leaking unsafe URIs
    expect(plain).toContain("点我");
    expect(plain).not.toContain("javascript:alert(1)");
    expect(plain).not.toContain("file:///etc/passwd");
  });

  it("writes rich ClipboardItem (text/html + text/plain), falls back gracefully, and supports raw mode", async () => {
    const write = vi.fn(async (_items: unknown[]) => {});
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(globalThis, "ClipboardItem", {
      configurable: true,
      writable: true,
      value: MockClipboardItem,
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write, writeText },
    });

    const md = "## 标题\n\n包含 **加粗** 文本";

    // 1. Rich mode uses ClipboardItem with both channels
    expect(await copyRichMarkdownToClipboard(md)).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();
    const writtenItem = write.mock.calls[0]![0][0] as MockClipboardItem;
    expect(await readBlobText(writtenItem.items["text/html"]!)).toContain("<strong>加粗</strong>");
    expect(await readBlobText(writtenItem.items["text/plain"]!)).toBe("标题\n\n包含 加粗 文本");

    // 2. Graceful fallback when clipboard.write rejects
    write.mockRejectedValueOnce(new Error("NotAllowedError"));
    expect(await copyRichMarkdownToClipboard(md, "rich")).toBe(true);
    expect(writeText).toHaveBeenCalledWith("标题\n\n包含 加粗 文本");

    // 3. Graceful fallback when ClipboardItem is unavailable
    writeText.mockClear();
    Object.defineProperty(globalThis, "ClipboardItem", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    expect(await copyRichMarkdownToClipboard(md, "rich")).toBe(true);
    expect(writeText).toHaveBeenCalledWith("标题\n\n包含 加粗 文本");

    // 4. Raw mode writes unmodified Markdown source
    writeText.mockClear();
    expect(await copyRichMarkdownToClipboard(md, "raw")).toBe(true);
    expect(writeText).toHaveBeenCalledWith(md);
  });

  it("formats TSV and bordered HTML for Excel/Sheets table clipboard alignment", async () => {
    expect(formatTsvCell("plain 123")).toBe("plain 123");
    expect(formatTsvCell('a\tb\n"quoted"')).toBe('"a\tb\n""quoted"""');

    const headers = ["项目", "说明", "金额"];
    const rows = [
      ["华东仓", "第一行\n第二行", "120000"],
      ["华南仓", '含 "引号"\t与制表符', "<script>x</script>"],
    ];
    const payload = renderTableForClipboard(headers, rows, ["left", "left", "right"]);

    expect(payload.plain).toBe(
      [
        "项目\t说明\t金额",
        '华东仓\t"第一行\n第二行"\t120000',
        '华南仓\t"含 ""引号""\t与制表符"\t<script>x</script>',
      ].join("\n")
    );
    expect(payload.html).toContain("<table style=");
    expect(payload.html).toContain("第一行<br>第二行");
    expect(payload.html).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(payload.html).not.toContain("<script>");

    const write = vi.fn(async (_items: unknown[]) => {});
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(globalThis, "ClipboardItem", {
      configurable: true,
      writable: true,
      value: MockClipboardItem,
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write, writeText },
    });

    expect(await copyMarkdownTableToClipboard(headers, rows, ["left", "left", "right"])).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    const writtenItem = write.mock.calls[0]![0][0] as MockClipboardItem;
    expect(await readBlobText(writtenItem.items["text/plain"]!)).toBe(payload.plain);
    expect(await readBlobText(writtenItem.items["text/html"]!)).toBe(payload.html);
  });
});

describe("Wave 1: MarkdownView table toolbar and dual-channel reply/card copy UI", () => {
  const originalClipboardItem = globalThis.ClipboardItem;

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, "ClipboardItem", {
      configurable: true,
      writable: true,
      value: originalClipboardItem,
    });
  });

  const sampleTableMd = [
    "### Q4 费用明细",
    "",
    "| 部门 | 费用 | 备注 |",
    "| --- | ---: | --- |",
    "| **研发** | 120 万 | 核心投入 |",
    "| 市场 | 45 万 | 活动预算 |",
  ].join("\n");

  it("shows table toolbar on closed non-passive tables, hides in passive/streaming mode, and runs copy & xlsx export", async () => {
    const write = vi.fn(async (_items: unknown[]) => {});
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(globalThis, "ClipboardItem", {
      configurable: true,
      writable: true,
      value: MockClipboardItem,
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write, writeText },
    });

    const exportMarkdownTableXlsx = vi.fn(async () => ({
      ok: true,
      path: "/workspace/Q4 费用明细.xlsx",
      relativePath: "Q4 费用明细.xlsx",
    }));
    const mock = installMockVeloomClient({
      files: { exportMarkdownTableXlsx } as unknown as NonNullable<
        Parameters<typeof installMockVeloomClient>[0]
      >["files"],
    });

    try {
      // Passive mode hides table toolbar
      const { rerender } = render(<MarkdownView content={sampleTableMd} passive projectRoot="/workspace" />);
      expect(screen.queryByRole("toolbar", { name: "表格操作" })).toBeNull();

      // Streaming mode hides table toolbar
      rerender(<MarkdownView content={sampleTableMd} isStreaming projectRoot="/workspace" />);
      expect(screen.queryByRole("toolbar", { name: "表格操作" })).toBeNull();

      // trailingCursor mode hides table toolbar
      rerender(<MarkdownView content={sampleTableMd} trailingCursor projectRoot="/workspace" />);
      expect(screen.queryByRole("toolbar", { name: "表格操作" })).toBeNull();

      // Non-passive closed table renders toolbar with Copy Table & Export .xlsx
      rerender(<MarkdownView content={sampleTableMd} projectRoot="/workspace" />);
      expect(screen.getByRole("toolbar", { name: "表格操作" })).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "复制表格" }));
      await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
      const copiedItem = write.mock.calls[0]![0][0] as MockClipboardItem;
      expect(await readBlobText(copiedItem.items["text/plain"]!)).toBe(
        "部门\t费用\t备注\n研发\t120 万\t核心投入\n市场\t45 万\t活动预算"
      );
      expect(await readBlobText(copiedItem.items["text/html"]!)).toContain("<table style=");
      expect(await screen.findByRole("button", { name: "已复制" })).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "导出 .xlsx" }));
      await waitFor(() => expect(exportMarkdownTableXlsx).toHaveBeenCalledTimes(1));
      expect(exportMarkdownTableXlsx).toHaveBeenCalledWith({
        headers: ["部门", "费用", "备注"],
        rows: [
          ["研发", "120 万", "核心投入"],
          ["市场", "45 万", "活动预算"],
        ],
        title: "Q4 费用明细",
        projectRoot: "/workspace",
      });
      expect(await screen.findByRole("button", { name: "已导出" })).toBeTruthy();
    } finally {
      mock.restore();
    }
  });

  it("wires rich default copy and secondary Copy raw Markdown in MessageTimeline", async () => {
    const write = vi.fn(async (_items: unknown[]) => {});
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(globalThis, "ClipboardItem", {
      configurable: true,
      writable: true,
      value: MockClipboardItem,
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write, writeText },
    });

    const markdownReply = "### 结论\n\n请重点关注 **第 2 项**。";
    const { rerender } = render(
      <MessageTimeline
        blocks={[{ id: "b1", type: "text", text: markdownReply }]}
        providerLabel="OpenCode"
        isStreaming={false}
        isLatest
      />
    );

    // Primary button copies rich HTML + clean plain text
    fireEvent.click(screen.getByRole("button", { name: "复制全文" }));
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    const richItem = write.mock.calls[0]![0][0] as MockClipboardItem;
    expect(await readBlobText(richItem.items["text/html"]!)).toContain("<strong>第 2 项</strong>");
    expect(await readBlobText(richItem.items["text/plain"]!)).toBe("结论\n\n请重点关注 第 2 项。");

    // Overflow menu exposes "复制原始 Markdown"
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "复制原始 Markdown" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(markdownReply));
    const indented = "    print('first')\n    print('last')\n";
    rerender(
      <MessageTimeline
        key="indented"
        blocks={[{ id: "b2", type: "text", text: indented }]}
        providerLabel="OpenCode"
        isStreaming={false}
        isLatest
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "复制全文" }));
    await waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    const codeItem = write.mock.calls[1]![0][0] as MockClipboardItem;
    expect(await readBlobText(codeItem.items["text/html"]!)).toContain("<pre");
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "复制原始 Markdown" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(indented));
  });

  it("wires rich default copy and secondary Copy raw Markdown in LoomiCards and RightAgentWorkCards", async () => {
    const write = vi.fn(async (_items: unknown[]) => {});
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(globalThis, "ClipboardItem", {
      configurable: true,
      writable: true,
      value: MockClipboardItem,
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write, writeText },
    });

    const now = Date.now();
    const draftProduct = {
      id: "draft-1",
      revision: 1,
      channel: "email" as const,
      recipient: "finance@example.org",
      subject: "预算确认",
      sourceRef: "src-1",
      bodyText: "同意按 **120 万元** 执行。",
    };
    const card: LiteCardView = {
      id: "card-1",
      turnId: "turn-1",
      workId: "work-1",
      domain: "work",
      title: "确认预算回信",
      statusBadge: "草稿已备",
      preparedSummary: "",
      state: "open",
      facets: { replyDrafts: [draftProduct] },
      citations: [],
      facts: [],
      updatedAt: now,
    };
    const work: LiteWorkView = {
      id: "work-1",
      revision: 1,
      kind: "owner_todo",
      domain: "work",
      title: "确认预算回信",
      note: "",
      progress: "open",
      muted: false,
      paths: [],
      citations: [],
      updatedAt: now,
    };
    const turn: LiteTurn = {
      id: "turn-1",
      role: "assistant_proactive",
      domain: "work",
      text: "已起草预算回信。",
      createdAt: now,
      unread: false,
    };
    const agent = createStubAgent();
    (agent as { view: unknown }).view = { turns: [turn], cards: [card], work: [work], gaps: [] };

    // 1. LoomiCards single draft
    const { unmount } = render(<LoomiTurnCards cards={[card]} agent={agent} turn={turn} />);
    fireEvent.click(screen.getByRole("button", { name: "复制草稿" }));
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    const loomiRich = write.mock.calls[0]![0][0] as MockClipboardItem;
    expect(await readBlobText(loomiRich.items["text/html"]!)).toContain("<strong>120 万元</strong>");
    expect(await readBlobText(loomiRich.items["text/plain"]!)).toBe(
      "主题：预算确认\n\n同意按 120 万元 执行。"
    );

    fireEvent.click(screen.getByRole("button", { name: "复制原始 Markdown" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("主题：预算确认\n\n同意按 **120 万元** 执行。")
    );
    unmount();

    // 2. RightAgentWorkCards DeliverableCard
    write.mockClear();
    writeText.mockClear();
    const mock = installMockVeloomClient();
    try {
      render(
        <DeliverableCard
          agent={agent}
          card={card}
          product={draftProduct}
          history={
            {
              records: [],
              loading: false,
              refresh: async () => {},
              latest: undefined,
            } as unknown as Parameters<typeof DeliverableCard>[0]["history"]
          }
          editProduct={() => {}}
        />
      );
      fireEvent.click(screen.getByRole("button", { name: "复制草稿" }));
      await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
      const rightRich = write.mock.calls[0]![0][0] as MockClipboardItem;
      expect(await readBlobText(rightRich.items["text/html"]!)).toContain("<strong>120 万元</strong>");
      expect(await readBlobText(rightRich.items["text/plain"]!)).toBe(
        "主题：预算确认\n\n同意按 120 万元 执行。"
      );

      fireEvent.click(screen.getByRole("button", { name: "复制原始 Markdown" }));
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith("主题：预算确认\n\n同意按 **120 万元** 执行。")
      );
    } finally {
      mock.restore();
    }
  });
});
