import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { formatFileLinkCategoryBadge } from "@veloom/shared/AttachmentTypes.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MessageRecord, OfficePreviewData, TimelineBlock } from "../../../shared/src/Types.js";
import { useChatScroll } from "../app/UseChatScroll.js";
import { mailAccountStatus } from "./MailConnectorSettings.js";
import { MarkdownView } from "./MarkdownView.js";
import { MessageTimeline } from "./MessageTimeline.js";
import { formatMessageCompactTimestamp, ThoughtBlockView } from "./MessageTimelineItems.js";
import { OfficeDocPreview } from "./OfficeDocPreview.js";

afterEach(() => cleanup());

describe("MessageTimeline rolling 1-line process folding", () => {
  it("folds interleaved thoughts, intermediate outputs, and tools into a 1-line rolling bar while streaming and expands on click", () => {
    const streamingBlocks: TimelineBlock[] = [
      { id: "b1", type: "thought", text: "第一步思考\n正在分析数据结构" },
      {
        id: "b2",
        type: "tool",
        tool: { toolCallId: "t1", name: "read", title: "sales.xlsx", kind: "read", status: "completed" },
      },
      { id: "b3", type: "text", text: "中间汇报：表格已经读取完毕，接下来检查演示文稿。" },
      {
        id: "b4",
        type: "tool",
        tool: { toolCallId: "t2", name: "read", title: "deck.pptx", kind: "read", status: "in_progress" },
      },
    ];

    const { rerender } = render(
      <MessageTimeline blocks={streamingBlocks} providerLabel="OpenCode" isStreaming isLatest />
    );

    const toggle = screen.getByRole("button", { name: /思考与执行 · 4 步/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("正在读取 · deck.pptx");
    // Intermediate output stays folded until expanded
    expect(screen.queryByText(/中间汇报：表格已经读取完毕/)).toBeNull();

    // Clicking expands the full process trace including intermediate text
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(/中间汇报：表格已经读取完毕/)).toBeTruthy();

    // Clicking again folds it back cleanly
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(/中间汇报：表格已经读取完毕/)).toBeNull();

    // Once the final summary arrives and streaming ends, summary renders visibly below the folded process bar
    const finalBlocks: TimelineBlock[] = [
      ...streamingBlocks.slice(0, 3),
      {
        id: "b4",
        type: "tool",
        tool: { toolCallId: "t2", name: "read", title: "deck.pptx", kind: "read", status: "completed" },
      },
      { id: "b5", type: "text", text: "最终结论：已完成 Excel 与 PPT 核查。" },
    ];

    rerender(<MessageTimeline blocks={finalBlocks} providerLabel="OpenCode" isStreaming={false} isLatest />);
    const doneToggle = screen.getByRole("button", { name: "思考与执行过程" });
    expect(doneToggle.className).toContain("is-compact");
    expect(doneToggle.getAttribute("aria-expanded")).toBe("false");
    expect(doneToggle.textContent).toBe("思考与执行过程");
    expect(screen.queryByText(/deck\.pptx/)).toBeNull();
    expect(screen.getByText(/最终结论：已完成 Excel 与 PPT 核查/)).toBeTruthy();

    fireEvent.click(doneToggle);
    expect(doneToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(/deck\.pptx/)).toBeTruthy();
  });

  it("folds a single completed tool execution turn into compact '思考与执行过程' and pure multi-thought into '思考过程'", () => {
    const singleToolBlocks: TimelineBlock[] = [
      {
        id: "t1",
        type: "tool",
        tool: { toolCallId: "tc1", name: "read", title: "budget.xlsx", kind: "read", status: "completed" },
      },
      { id: "r1", type: "text", text: "预算表已核对完成。" },
    ];
    const { rerender } = render(
      <MessageTimeline blocks={singleToolBlocks} providerLabel="OpenCode" isStreaming={false} isLatest />
    );
    const execToggle = screen.getByRole("button", { name: "思考与执行过程" });
    expect(execToggle.className).toContain("is-compact");
    expect(execToggle.textContent).toBe("思考与执行过程");
    expect(screen.queryByText(/budget\.xlsx/)).toBeNull();

    const pureMultiThoughtBlocks: TimelineBlock[] = [
      { id: "th1", type: "thought", text: "第一段推理" },
      { id: "th2", type: "thought", text: "第二段推理" },
      { id: "r2", type: "text", text: "纯思考结论。" },
    ];
    rerender(
      <MessageTimeline
        blocks={pureMultiThoughtBlocks}
        providerLabel="OpenCode"
        isStreaming={false}
        isLatest
      />
    );
    const thoughtToggle = screen.getByRole("button", { name: "思考过程" });
    expect(thoughtToggle.className).toContain("is-compact");
    expect(thoughtToggle.textContent).toBe("思考过程");
    expect(screen.queryByText(/第一段推理/)).toBeNull();
  });

  it("renders a standalone streaming ThoughtBlockView as 1-line rolling preview collapsed by default", () => {
    render(<ThoughtBlockView text={"初始想法\n正在校验最后一个字段"} isActiveTrailing />);
    const btn = screen.getByRole("button", { name: /思考中/ });
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(btn.textContent).toContain("正在校验最后一个字段");
    expect(screen.queryByText(/初始想法/)).toBeNull();

    fireEvent.click(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(/初始想法/)).toBeTruthy();
  });

  it("renders a completed ThoughtBlockView as a compact toggle without raw preview until expanded", () => {
    render(
      <ThoughtBlockView
        text={"We need answer only marker T59\nSecond line details"}
        isActiveTrailing={false}
      />
    );
    const btn = screen.getByRole("button", { name: "思考过程" });
    expect(btn.className).toContain("is-compact");
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(btn.textContent).toBe("思考过程");
    expect(screen.queryByText(/We need answer only marker T59/)).toBeNull();

    fireEvent.click(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(/We need answer only marker T59/)).toBeTruthy();

    fireEvent.click(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(/We need answer only marker T59/)).toBeNull();
  });

  it("formats compact message timestamps across within-month, over-month, and over-year buckets", () => {
    const now = new Date(2026, 11, 23, 10, 0, 0);
    expect(formatMessageCompactTimestamp(new Date(2026, 11, 23, 9, 58, 0), now)).toBe("23,09:58");
    expect(formatMessageCompactTimestamp(new Date(2026, 11, 5, 8, 5, 0), now)).toBe("05,08:05");
    expect(formatMessageCompactTimestamp(new Date(2026, 10, 15, 14, 20, 0), now)).toBe("11-15,14:20");
    expect(formatMessageCompactTimestamp(new Date(2025, 10, 15, 14, 20, 0), now)).toBe("25,11-15,14:20");
    expect(formatMessageCompactTimestamp(null, now)).toBe("");
    expect(formatMessageCompactTimestamp("invalid-date", now)).toBe("");
  });

  it("renders Plan 2A message actions with split retry, overflow menu, and compact timestamp after engine", () => {
    const onRegenerate = vi.fn();
    const onExportToSpace = vi.fn();
    const onDistillToLoom = vi.fn();
    const onForkFromMessage = vi.fn();
    const onCreateTodo = vi.fn();
    const now = new Date();
    const recentIso = new Date(now.getTime() - 5 * 60_000).toISOString();

    const { container } = render(
      <MessageTimeline
        blocks={[{ id: "t1", type: "text", text: "T59 2026-12-21 W59" }]}
        providerLabel="OpenCode"
        createdAt={recentIso}
        isStreaming={false}
        isLatest
        onRegenerate={onRegenerate}
        retryModelSlot={
          <button type="button" aria-haspopup="menu" aria-label="换模型重试">
            v
          </button>
        }
        onExportToSpace={onExportToSpace}
        onDistillToLoom={onDistillToLoom}
        onForkFromMessage={onForkFromMessage}
        onCreateTodo={onCreateTodo}
      />
    );

    // Inline controls: Copy + split retry (Regenerate + model dropdown) + More
    expect(screen.getByRole("button", { name: "复制全文" })).toBeTruthy();
    const splitEl = container.querySelector(".msg-retry-split");
    expect(splitEl).toBeTruthy();
    expect(splitEl?.querySelector('button[aria-label="重新生成"]')).toBeTruthy();
    expect(splitEl?.querySelector('button[aria-haspopup="menu"]')).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "重新生成" }));
    expect(onRegenerate).toHaveBeenCalledTimes(1);

    // Metadata shows provider label + compact timestamp
    const timeEl = container.querySelector("time.msg-timestamp");
    expect(timeEl?.textContent).toBe(formatMessageCompactTimestamp(recentIso));
    expect(container.querySelector(".msg-end-info")?.textContent).toContain("OpenCode");

    // Secondary actions live inside the overflow menu
    expect(screen.queryByRole("menu", { name: "消息更多操作" })).toBeNull();
    const moreBtn = screen.getByRole("button", { name: "更多操作" });
    fireEvent.click(moreBtn);
    expect(screen.getByRole("menu", { name: "消息更多操作" })).toBeTruthy();

    fireEvent.click(screen.getByRole("menuitem", { name: "保存到空间" }));
    expect(onExportToSpace).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu", { name: "消息更多操作" })).toBeNull();

    fireEvent.click(moreBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: "发给 Loomi" }));
    expect(onDistillToLoom).toHaveBeenCalledTimes(1);

    fireEvent.click(moreBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: "从此处开分支" }));
    expect(onForkFromMessage).toHaveBeenCalledTimes(1);

    fireEvent.click(moreBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: "转为工作待办" }));
    expect(onCreateTodo).toHaveBeenCalledWith("work");

    fireEvent.click(moreBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: "转为个人待办" }));
    expect(onCreateTodo).toHaveBeenCalledWith("personal");

    // Escape closes the overflow menu and restores focus to trigger
    fireEvent.click(moreBtn);
    expect(screen.getByRole("menu", { name: "消息更多操作" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "消息更多操作" })).toBeNull();
    expect(document.activeElement).toBe(moreBtn);
  });
});

describe("OfficeDocPreview built-in styled PPTX canvas", () => {
  it("defaults to styled canvas mode without LibreOffice, supports block anchoring and mode toggle", () => {
    const onAnchorChange = vi.fn();
    const onAskAi = vi.fn();
    const data: OfficePreviewData = {
      kind: "ppt",
      aspectRatio: 16 / 9,
      pptSlides: [
        {
          slideNumber: 1,
          title: "Q4 汇报",
          notes: "演示备注内容",
          background: "linear-gradient(135deg, #0F172A 0%, #1D4ED8 100%)",
          slideWidthPx: 1280,
          slideHeightPx: 720,
          blocks: [
            {
              id: "s1-ms-b1",
              kind: "shape",
              text: "",
              decorative: true,
              fill: "#F97316",
              box: { x: 0, y: 0, w: 1, h: 0.03 },
            },
            {
              id: "s1-b1",
              kind: "title",
              text: "Q4 汇报",
              box: { x: 0.06, y: 0.08, w: 0.88, h: 0.14 },
              paragraphs: [
                {
                  align: "left",
                  runs: [{ text: "Q4 汇报", fontSizePt: 34, bold: true, color: "#FFFFFF" }],
                },
              ],
            },
            {
              id: "s1-b2",
              kind: "image",
              text: "品牌图示",
              imageDataUrl:
                "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
              box: { x: 0.6, y: 0.25, w: 0.3, h: 0.4 },
            },
          ],
        },
      ],
    };

    const { container } = render(
      <OfficeDocPreview
        relativePath="slides/q4.pptx"
        data={data}
        onAnchorChange={onAnchorChange}
        onAskAi={onAskAi}
      />
    );

    // Defaults to styled proportional canvas (not flat structured outline)
    expect(container.querySelector('[data-ppt-canvas="true"]')).toBeTruthy();
    expect(screen.getByAltText("品牌图示")).toBeTruthy();

    // Clicking decorative shape does nothing; clicking content block anchors it
    onAnchorChange.mockClear();
    const decoEl = container.querySelector('[data-ppt-block-id="s1-ms-b1"]') as HTMLElement;
    fireEvent.click(decoEl);
    expect(onAnchorChange).not.toHaveBeenCalled();

    const titleEl = container.querySelector('[data-ppt-block-id="s1-b1"]') as HTMLElement;
    fireEvent.click(titleEl);
    expect(onAnchorChange).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "ppt", slideNumber: 1, slideBlockId: "s1-b1" })
    );
    const floatBar = document.body.querySelector(".vl-doc-selection-float") as HTMLElement | null;
    expect(floatBar).toBeTruthy();
    expect(screen.getByRole("button", { name: "发给 AI" })).toBeTruthy();

    // Toggle to structured outline and back to styled canvas
    fireEvent.click(screen.getByRole("button", { name: "结构" }));
    expect(container.querySelector('[data-ppt-canvas="true"]')).toBeNull();
    expect(container.querySelector(".ppt-slide-blocks")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "版式" }));
    expect(container.querySelector('[data-ppt-canvas="true"]')).toBeTruthy();
  });
});

function ScrollHarness({
  navTab,
  sessionId,
  messages,
  getScrollHeight,
  onScrollIntoView,
}: {
  navTab: "chat" | "loom";
  sessionId: string | null;
  messages: MessageRecord[];
  getScrollHeight: () => number;
  onScrollIntoView: () => void;
}) {
  const scroll = useChatScroll({
    navTab,
    activeSessionId: sessionId,
    messages,
    activeLiveTurn: null,
    pendingPermission: null,
    pendingElicitation: null,
    isStreaming: false,
    messageTarget: null,
    setMessageTarget: vi.fn(),
  });
  return (
    <div
      data-testid="chat-scroller"
      ref={(node) => {
        if (node) {
          Object.defineProperty(node, "scrollHeight", { configurable: true, get: getScrollHeight });
          Object.defineProperty(node, "clientHeight", { configurable: true, get: () => 400 });
        }
        scroll.chatScrollRef.current = node;
      }}
    >
      <div
        ref={(node) => {
          if (node) node.scrollIntoView = onScrollIntoView;
          scroll.chatEndRef.current = node;
        }}
      />
    </div>
  );
}

describe("useChatScroll initial session entry", () => {
  it("snaps directly to the bottom before paint without smooth-scrolling from top when entering a conversation", () => {
    const smoothScrollSpy = vi.fn();
    let setScrollHeight = 1600;
    const getScrollHeight = () => setScrollHeight;

    const msg1: MessageRecord = {
      id: "m1",
      sessionId: "s-1",
      role: "assistant",
      content: "历史回复一",
      thought: "",
      toolCalls: [],
      providerId: "opencode",
      createdAt: "2026-12-18T00:00:00Z",
    };

    // Initial mount with session loading (messages empty), then messages arrive asynchronously
    const { rerender } = render(
      <ScrollHarness
        navTab="chat"
        sessionId="s-1"
        messages={[]}
        getScrollHeight={getScrollHeight}
        onScrollIntoView={smoothScrollSpy}
      />
    );
    rerender(
      <ScrollHarness
        navTab="chat"
        sessionId="s-1"
        messages={[msg1]}
        getScrollHeight={getScrollHeight}
        onScrollIntoView={smoothScrollSpy}
      />
    );
    const scroller = screen.getByTestId("chat-scroller");
    expect(scroller.scrollTop).toBe(1600);
    expect(smoothScrollSpy).not.toHaveBeenCalled();

    // Appending a new message inside the already-open conversation smoothly scrolls
    const msg2: MessageRecord = { ...msg1, id: "m2", content: "最新追问" };
    rerender(
      <ScrollHarness
        navTab="chat"
        sessionId="s-1"
        messages={[msg1, msg2]}
        getScrollHeight={getScrollHeight}
        onScrollIntoView={smoothScrollSpy}
      />
    );
    expect(smoothScrollSpy).toHaveBeenCalledWith({ behavior: "smooth" });

    // Switching to another tab and returning back to chat snaps instantaneously (no smooth scroll from top!)
    smoothScrollSpy.mockClear();
    scroller.scrollTop = 0;
    setScrollHeight = 2400;
    rerender(
      <ScrollHarness
        navTab="loom"
        sessionId="s-1"
        messages={[msg1, msg2]}
        getScrollHeight={getScrollHeight}
        onScrollIntoView={smoothScrollSpy}
      />
    );
    rerender(
      <ScrollHarness
        navTab="chat"
        sessionId="s-1"
        messages={[msg1, msg2]}
        getScrollHeight={getScrollHeight}
        onScrollIntoView={smoothScrollSpy}
      />
    );
    expect(scroller.scrollTop).toBe(2400);
    expect(smoothScrollSpy).not.toHaveBeenCalled();
  });
});

describe("MarkdownView grouped file-link category badges", () => {
  it("groups sibling extensions into unified category labels and semantic tones", () => {
    expect(formatFileLinkCategoryBadge("report.docx", "zh-CN")).toEqual({
      category: "document",
      label: "文档",
      tone: "blue",
    });
    expect(formatFileLinkCategoryBadge("README.md", "zh-CN")).toEqual({
      category: "document",
      label: "文档",
      tone: "blue",
    });
    expect(formatFileLinkCategoryBadge("whitepaper.pdf", "zh-CN")).toEqual({
      category: "document",
      label: "文档",
      tone: "blue",
    });
    expect(formatFileLinkCategoryBadge("notes.txt", "en-US")).toEqual({
      category: "document",
      label: "Doc",
      tone: "blue",
    });

    expect(formatFileLinkCategoryBadge("sales.xlsx", "zh-CN")).toEqual({
      category: "sheet",
      label: "表格",
      tone: "green",
    });
    expect(formatFileLinkCategoryBadge("export.csv", "zh-CN")).toEqual({
      category: "sheet",
      label: "表格",
      tone: "green",
    });
    expect(formatFileLinkCategoryBadge("legacy.xls", "en-US")).toEqual({
      category: "sheet",
      label: "Sheet",
      tone: "green",
    });

    expect(formatFileLinkCategoryBadge("deck.pptx", "zh-CN")).toEqual({
      category: "slides",
      label: "演示",
      tone: "amber",
    });
    expect(formatFileLinkCategoryBadge("map.vmap", "zh-CN")).toEqual({
      category: "mindmap",
      label: "思维导图",
      tone: "purple",
    });
    expect(formatFileLinkCategoryBadge("hero.webp", "zh-CN")).toEqual({
      category: "image",
      label: "图片",
      tone: "teal",
    });
    expect(formatFileLinkCategoryBadge("chart.png", "zh-CN")).toEqual({
      category: "image",
      label: "图片",
      tone: "teal",
    });
    expect(formatFileLinkCategoryBadge("index.ts", "zh-CN")).toEqual({
      category: "code",
      label: "代码",
      tone: "neutral",
    });
  });

  it("renders scaled tinted pill badges next to local Markdown file links", () => {
    const onOpenLocalFile = vi.fn();
    const md = [
      "- [方案.pptx](file:///tmp/plan.pptx)",
      "- [报告.docx](file:///tmp/report.docx)",
      "- [说明.md](file:///tmp/README.md)",
      "- [看板.xlsx](file:///tmp/data.xlsx)",
      "- [主视觉.webp](file:///tmp/hero.webp)",
      "- [作战图.vmap](file:///tmp/map.vmap)",
    ].join("\n");

    const { container } = render(<MarkdownView content={md} onOpenLocalFile={onOpenLocalFile} />);
    const badges = Array.from(container.querySelectorAll(".md-file-link-kind")).map((el) => ({
      text: el.textContent,
      tone: el.getAttribute("data-tone"),
    }));
    expect(badges).toEqual([
      { text: "演示", tone: "amber" },
      { text: "文档", tone: "blue" },
      { text: "文档", tone: "blue" },
      { text: "表格", tone: "green" },
      { text: "图片", tone: "teal" },
      { text: "思维导图", tone: "purple" },
    ]);
  });

  it("reports credentialsUnavailable distinctly for mail accounts and renders semantic timeline notices", () => {
    expect(
      mailAccountStatus({
        enabled: true,
        hasPassword: false,
        credentialsUnavailable: true,
        authType: "password",
      })
    ).toBe("凭据不可用，需重新授权");

    const { container } = render(
      <MessageTimeline
        blocks={[
          {
            id: "n1",
            type: "notice",
            severity: "warning",
            title: "部分外部 MCP 服务未连接",
            description: "MCP「GitHub」本地凭据无法读取",
          },
        ]}
        providerLabel="OpenCode Go"
        isStreaming={false}
        isLatest
      />
    );
    const notice = container.querySelector('.tl-notice[data-severity="warning"]');
    expect(notice).toBeTruthy();
    expect(notice?.textContent).toContain("部分外部 MCP 服务未连接");
    expect(notice?.textContent).toContain("本地凭据无法读取");
  });
});
