import { inspectDomSelection, registerQuoteSource } from "./SelectionQuoteUtils.js";
import {
  computeQuoteVersionDigest,
  type SelectionQuotePayload,
  type SelectionQuoteSaveTarget,
} from "@veloom/shared/SelectionQuote.js";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SelectionActionPopover } from "./SelectionActionPopover.js";
import { SelectionQuoteBar, type StagedQuoteItem } from "./SelectionQuoteBar.js";

function selectNodes(startNode: Node, startOffset: number, endNode: Node, endOffset: number) {
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
}

function QuoteHarness({
  onSave,
}: {
  onSave?: (
    quote: SelectionQuotePayload,
    target: SelectionQuoteSaveTarget,
    domain: "work" | "personal"
  ) => Promise<void> | void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [sessionId, setSessionId] = useState<"s1" | "s2">("s1");
  const [drafts, setDrafts] = useState<Record<"s1" | "s2", { text: string; quotes: StagedQuoteItem[] }>>({
    s1: { text: "已有手写草稿", quotes: [] },
    s2: { text: "另一个会话草稿", quotes: [] },
  });

  const active = drafts[sessionId];
  const msg1Text = "供应商报价表：\n项目 金额\n二期 38万\n周五前我交付接口文档";
  const msg2Text = "第二条回复正文，包含法务复核意见。";

  return (
    <div>
      <button type="button" onClick={() => setSessionId(sessionId === "s1" ? "s2" : "s1")}>
        切换会话
      </button>

      <div ref={containerRef} data-testid="timeline">
        <div
          data-quotable-source="chat_message"
          data-quote-id="msg-1"
          data-quote-session={sessionId}
          data-quote-title="AI 助手"
          data-quote-version={computeQuoteVersionDigest(msg1Text)}
        >
          <p data-testid="p1">周五前我交付接口文档</p>
          <table>
            <tbody>
              <tr>
                <td data-testid="c1">二期项目</td>
                <td data-testid="c2">38万元</td>
              </tr>
            </tbody>
          </table>
          <pre>
            <code data-testid="code1">{"const a = 1;\nconst b = 2;"}</code>
          </pre>
        </div>

        <div
          data-quotable-source="chat_message"
          data-quote-id="msg-2"
          data-quote-session={sessionId}
          data-quote-title="AI 助手 2"
          data-quote-version={computeQuoteVersionDigest(msg2Text)}
        >
          <p data-testid="p2">{msg2Text}</p>
        </div>

        <div
          data-quotable-source="chat_message"
          data-quotable-streaming="true"
          data-quote-id="msg-stream"
          data-quote-session={sessionId}
          data-quote-title="流式回复"
          data-quote-version={computeQuoteVersionDigest("正在流式输出")}
        >
          <p data-testid="p-stream">正在流式输出中的正文</p>
        </div>
      </div>

      <SelectionActionPopover
        containerRef={containerRef}
        defaultDomain="work"
        onQuoteFollowUp={(quotes) => {
          setDrafts((prev) => ({
            ...prev,
            [sessionId]: {
              ...prev[sessionId],
              quotes: [
                ...prev[sessionId].quotes,
                ...quotes.map((quote, idx) => ({ id: `q-${sessionId}-${idx}-${quote.sourceId}`, quote })),
              ],
            },
          }));
        }}
        onSaveQuote={onSave}
      />

      <SelectionQuoteBar
        items={active.quotes}
        onRemove={(id) =>
          setDrafts((prev) => ({
            ...prev,
            [sessionId]: {
              ...prev[sessionId],
              quotes: prev[sessionId].quotes.filter((item) => item.id !== id),
            },
          }))
        }
      />

      <textarea
        aria-label="草稿输入框"
        value={active.text}
        onChange={(e) =>
          setDrafts((prev) => ({
            ...prev,
            [sessionId]: { ...prev[sessionId], text: e.target.value },
          }))
        }
      />
    </div>
  );
}

describe("B3-02 SelectionActionPopover & SelectionQuoteBar", () => {
  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows popover for >=2 non-whitespace chars, ignores streaming/1-char, preserves table/code formatting, and stages quote without altering draft", async () => {
    render(<QuoteHarness />);
    const timeline = screen.getByTestId("timeline");

    // 1. Single char selection does NOT open popover
    const p1Node = screen.getByTestId("p1").firstChild!;
    selectNodes(p1Node, 0, p1Node, 1);
    fireEvent.mouseUp(timeline);
    expect(screen.queryByRole("toolbar", { name: "选区操作" })).toBeNull();

    // 2. Streaming reply selection does NOT open popover
    const streamNode = screen.getByTestId("p-stream").firstChild!;
    selectNodes(streamNode, 0, streamNode, 6);
    fireEvent.mouseUp(timeline);
    expect(screen.queryByRole("toolbar", { name: "选区操作" })).toBeNull();

    // 3. Table selection preserves column tab separator
    const c1 = screen.getByTestId("c1").firstChild!;
    const c2 = screen.getByTestId("c2").firstChild!;
    selectNodes(c1, 0, c2, 4);
    fireEvent.mouseUp(timeline);
    const quoteBtn = await screen.findByRole("button", { name: "引用追问" });
    fireEvent.click(quoteBtn);

    const quoteBar = screen.getByRole("group", { name: "已引用正文材料" });
    expect(quoteBar.textContent).toContain("二期项目\t38万元");
    // Handwritten draft is untouched
    expect((screen.getByLabelText("草稿输入框") as HTMLTextAreaElement).value).toBe("已有手写草稿");

    // 4. Switching sessions isolates staged quotes and keeps drafts independent
    fireEvent.click(screen.getByRole("button", { name: "切换会话" }));
    expect(screen.queryByRole("group", { name: "已引用正文材料" })).toBeNull();
    expect((screen.getByLabelText("草稿输入框") as HTMLTextAreaElement).value).toBe("另一个会话草稿");

    fireEvent.click(screen.getByRole("button", { name: "切换会话" }));
    expect(screen.getByRole("group", { name: "已引用正文材料" })).toBeTruthy();

    // 5. Removing quote preserves handwritten text
    fireEvent.click(screen.getByRole("button", { name: "移除引用 AI 助手" }));
    expect(screen.queryByRole("group", { name: "已引用正文材料" })).toBeNull();
    expect((screen.getByLabelText("草稿输入框") as HTMLTextAreaElement).value).toBe("已有手写草稿");
  });

  it("splits cross-message selection by source, dismisses on scroll/Esc without clearing draft, and confirms domain or cancel for single-sentence save", async () => {
    const saveMock = vi.fn();
    render(<QuoteHarness onSave={saveMock} />);
    const timeline = screen.getByTestId("timeline");

    // 1. Cross-message selection splits cleanly per source
    const p1Node = screen.getByTestId("p1").firstChild!;
    const p2Node = screen.getByTestId("p2").firstChild!;
    selectNodes(p1Node, 0, p2Node, 8);
    fireEvent.mouseUp(timeline);
    fireEvent.click(await screen.findByRole("button", { name: "引用追问" }));

    const cards = document.querySelectorAll("[data-quote-source-id]");
    expect(cards.length).toBe(2);
    expect(cards[0]?.getAttribute("data-quote-source-id")).toBe("msg-1");
    expect(cards[1]?.getAttribute("data-quote-source-id")).toBe("msg-2");

    // 2. Scroll hides popover without clearing draft
    selectNodes(p1Node, 0, p1Node, 10);
    fireEvent.mouseUp(timeline);
    expect(await screen.findByRole("toolbar", { name: "选区操作" })).toBeTruthy();
    fireEvent.scroll(timeline);
    await waitFor(() => {
      expect(screen.queryByRole("toolbar", { name: "选区操作" })).toBeNull();
    });
    expect((screen.getByLabelText("草稿输入框") as HTMLTextAreaElement).value).toBe("已有手写草稿");

    // 3. Secondary menu -> 记为待办 -> 取消 does not save -> 确认「个人」 saves ONLY selected sentence
    selectNodes(p1Node, 0, p1Node, 10);
    fireEvent.mouseUp(timeline);
    fireEvent.click(await screen.findByRole("button", { name: "更多选区操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "记为待办" }));
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(saveMock).not.toHaveBeenCalled();

    // Esc closes secondary menu first, then popover
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("toolbar", { name: "选区操作" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("toolbar", { name: "选区操作" })).toBeNull();

    // Now confirm save as personal todo
    selectNodes(p1Node, 0, p1Node, 10);
    fireEvent.mouseUp(timeline);
    fireEvent.click(await screen.findByRole("button", { name: "更多选区操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "记为待办" }));
    fireEvent.click(screen.getByRole("button", { name: "个人" }));

    await waitFor(() => {
      expect(saveMock).toHaveBeenCalledTimes(1);
    });
    const [savedQuote, savedTarget, savedDomain] = saveMock.mock.calls[0]!;
    expect(savedQuote.text).toBe("周五前我交付接口文档");
    expect(savedTarget).toBe("todo");
    expect(savedDomain).toBe("personal");
  });

  it("ignores selections inside Veloom Surface panels and omits surface text when spanning across them", async () => {
    const onQuote = vi.fn();
    function SurfaceIsolationHarness() {
      const containerRef = useRef<HTMLDivElement>(null);
      return (
        <div>
          <div ref={containerRef} data-testid="surface-timeline">
            <div
              data-quotable-source="chat_message"
              data-quote-id="msg-surface"
              data-quote-session="s1"
              data-quote-title="AI 助手"
              data-quote-version={computeQuoteVersionDigest("前言结论\n\n结尾说明")}
            >
              <p data-testid="before-surface">前言结论</p>
              <section data-veloom-surface="ui">
                <span data-testid="surface-secret">PRIVATE_VOLATILE_TEXT</span>
              </section>
              <div data-surface-preview="">
                <span data-testid="surface-preview-text">流式预览组件</span>
              </div>
              <p data-testid="after-surface">结尾说明</p>
            </div>
          </div>
          <SelectionActionPopover containerRef={containerRef} onQuoteFollowUp={onQuote} />
        </div>
      );
    }

    render(<SurfaceIsolationHarness />);
    const timeline = screen.getByTestId("surface-timeline");

    // 1. Selecting inside [data-veloom-surface] must NOT open SelectionActionPopover
    const secretNode = screen.getByTestId("surface-secret").firstChild!;
    selectNodes(secretNode, 0, secretNode, 10);
    fireEvent.mouseUp(timeline);
    expect(screen.queryByRole("toolbar", { name: "选区操作" })).toBeNull();

    // 2. Selecting inside [data-surface-preview] must NOT open SelectionActionPopover
    const previewNode = screen.getByTestId("surface-preview-text").firstChild!;
    selectNodes(previewNode, 0, previewNode, 4);
    fireEvent.mouseUp(timeline);
    expect(screen.queryByRole("toolbar", { name: "选区操作" })).toBeNull();

    // 3. Spanning across the surface panel excludes private surface content from the extracted quote
    const beforeNode = screen.getByTestId("before-surface").firstChild!;
    const afterNode = screen.getByTestId("after-surface").firstChild!;
    selectNodes(beforeNode, 0, afterNode, 4);
    fireEvent.mouseUp(timeline);
    fireEvent.click(await screen.findByRole("button", { name: "引用追问" }));
    expect(onQuote).toHaveBeenCalledOnce();
    const extracted = onQuote.mock.calls[0]![0][0].text;
    expect(extracted).toContain("前言结论");
    expect(extracted).toContain("结尾说明");
    expect(extracted).not.toContain("PRIVATE_VOLATILE_TEXT");
    expect(extracted).not.toContain("流式预览组件");
  });
  it.each(["已核对原文字符位置 [1–13] 二期付款，含税金额 113", "第一项 113，第二项  113  "])(
    "A14 keeps the exact selected occurrence after whitespace in %s",
    (body) => {
      const { container } = render(
        <div
          data-quotable-source="chat_message"
          data-quote-id="msg"
          data-quote-session="s"
          data-quote-version={computeQuoteVersionDigest(body)}
        >
          <p>{body}</p>
        </div>
      );
      const node = container.querySelector("p")!.firstChild!;
      const offset = body.lastIndexOf("113");
      selectNodes(node, offset, node, offset + 3);
      const result = inspectDomSelection(window.getSelection(), container);
      expect(result.kind).toBe("ready");
      if (result.kind === "ready")
        expect(result.quotes[0]).toMatchObject({ text: "113", startOffset: offset, endOffset: offset + 3 });
    }
  );

  it("A14 maps a verbatim selection in formatted text to the saved message", () => {
    const source = "**合同** 第 8 页，含税金额 113";
    const { container } = render(
      <div
        ref={(node) => (node ? registerQuoteSource(node, source) : undefined)}
        data-quotable-source="chat_message"
        data-quote-id="msg"
        data-quote-session="s"
        data-quote-version={computeQuoteVersionDigest(source)}
      >
        <p>
          <strong>合同</strong> 第 8 页，含税金额 113
        </p>
      </div>
    );
    const node = container.querySelector("p")!.lastChild!;
    const end = node.textContent!.length;
    selectNodes(node, end - 3, node, end);
    const result = inspectDomSelection(window.getSelection(), container);
    expect(result.kind).toBe("ready");
    if (result.kind === "ready")
      expect(result.quotes[0]).toMatchObject({
        text: "113",
        startOffset: source.indexOf("113"),
        endOffset: source.length,
      });
  });
});
