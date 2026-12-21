import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ArtifactPreviewTab } from "../RightWorkbenchArtifacts.js";
import { MarkdownView } from "../MarkdownView.js";
import { createMockVeloomClient, resetVeloomClient, setVeloomClient } from "../../services/VeloomClient.js";
import type { SurfaceRequest, SurfaceRecord } from "@veloom/shared/surface/SurfaceStorage.js";
import { SurfaceReferenceBar } from "./SurfaceReferenceBar.js";
import { chatScope, loomiScope, references, removeReferences, withReferences } from "./SurfaceReferences.js";
import { loomiSurface } from "./LoomiSurface.js";

const owner = { kind: "chat" as const, sessionId: "chat", messageId: "reply", blockId: "text" };
const panel = {
  root: "card",
  state: { amount: 100, done: [], secret: "" },
  elements: {
    card: {
      type: "Card",
      props: { title: "收益试算" },
      children: ["input", "total", "chart", "tasks", "notes", "bad"],
    },
    input: { type: "Slider", props: { label: "本金", min: 10, max: 500, bind: "/amount" } },
    total: { type: "Text", props: { content: { $math: ["multiply", 2, { $state: "/amount" }] } } },
    chart: {
      type: "VeloomChart",
      props: {
        title: "试算曲线",
        chartType: "line",
        seriesExpr: { $math: ["compoundSeries", { $state: "/amount" }, 3.5, 10] },
      },
    },
    tasks: { type: "Checklist", props: { items: [{ id: "quote", label: "核实成本" }], bind: "/done" } },
    notes: { type: "Input", props: { type: "text", bind: "/secret", label: "备注" } },
    bad: { type: "Text", props: { html: "refuse" } },
  },
};
const wrap = (spec: unknown) => "说明正文\n\n```veloom-ui\n" + JSON.stringify(spec) + "\n```\n\n末尾说明";
const content = wrap(panel);

afterEach(() => {
  cleanup();
  resetVeloomClient();
  const scope = chatScope(owner.sessionId);
  removeReferences(scope, references(scope));
});
describe("Veloom Surface", () => {
  it("isolates malformed nodes and only shares visible, non-text changes on an explicit action", async () => {
    const prefill = vi.fn(),
      preview = vi.fn();
    const { container } = render(
      <MarkdownView passive content={content} surface={{ prefill }} onPreviewArtifact={preview} />
    );
    const slider = await screen.findByRole("slider", { name: "本金" });
    expect(screen.getByText("200")).toBeTruthy();
    expect(screen.getByText("末尾说明")).toBeTruthy();
    expect(screen.getByText(/Text 的参数/)).toBeTruthy();
    const svg = () =>
      container.querySelector('[data-chart-type="line"] svg[data-chart-scene],g[data-chart-scene]')
        ?.innerHTML;
    const original = svg();
    expect(original).toBeTruthy();
    fireEvent.change(slider, { target: { value: "180" } });
    expect(screen.getByText("360")).toBeTruthy();
    await waitFor(() => expect(svg()).not.toBe(original));
    fireEvent.click(screen.getByLabelText("核实成本"));
    fireEvent.change(screen.getByLabelText("备注"), { target: { value: "PRIVATE_TEXT" } });
    expect(prefill).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("引用到草稿"));
    await waitFor(() => expect(prefill).toHaveBeenCalledOnce());
    expect(prefill.mock.calls[0][0]).toContain('"amount":180');
    expect(prefill.mock.calls[0][0]).toContain("quote");
    expect(prefill.mock.calls[0][0]).not.toContain("PRIVATE_TEXT");
    fireEvent.click(screen.getByLabelText("在右栏打开面板"));
    expect(preview).toHaveBeenCalledWith("veloom-ui", JSON.stringify(panel), "收益试算", undefined);
    fireEvent.click(screen.getByLabelText("恢复初始值"));
    expect(screen.getByText("200")).toBeTruthy();
    expect((screen.getByLabelText("核实成本") as HTMLInputElement).checked).toBe(false);
  });
  it("refuses opt-out contexts, nested quotes and unfinished blocks", () => {
    const { rerender } = render(<MarkdownView content={content} />);
    expect(screen.queryByText("收益试算")).toBeNull();
    expect(document.querySelector("pre")).toBeTruthy();
    rerender(
      <MarkdownView
        passive
        surface={{}}
        content={content
          .split("\n")
          .map((x) => "> " + x)
          .join("\n")}
      />
    );
    expect(document.querySelector("blockquote pre")).toBeTruthy();
    const partial = "```veloom-ui\n" + JSON.stringify(panel);
    rerender(<MarkdownView passive surface={{}} content={partial} isStreaming />);
    expect(screen.getByRole("status")).toBeTruthy();
    rerender(<MarkdownView passive surface={{}} content={partial} />);
    expect(document.querySelector("pre")).toBeTruthy();
  });
  it("flushes a pending save on unmount and reloads just this message; revocation suppresses sharing", async () => {
    const records = new Map<string, SurfaceRecord>();
    let canShare = true;
    const state = vi.fn(async (r: SurfaceRequest) => {
      const key = JSON.stringify(r.owner);
      if (r.save) records.set(key, { ...r.save, revision: r.save.revision + 1, canShare });
      return { ...(records.get(key) ?? { revision: 0, changes: {} }), canShare };
    });
    const prefill = vi.fn();
    setVeloomClient(createMockVeloomClient({ surface: { state } }));
    const el = <MarkdownView surface={{ owner, prefill }} content={content} />;
    const a = render(el);
    fireEvent.change(await screen.findByRole("slider"), { target: { value: "321" } });
    fireEvent.change(screen.getByLabelText("备注"), { target: { value: "PRIVATE_TEXT" } });
    a.unmount();
    await waitFor(() => expect(records.size).toBe(1));
    expect(JSON.stringify([...records])).not.toContain("PRIVATE_TEXT");
    const b = render(
      <MarkdownView surface={{ owner: { ...owner, messageId: "other" } }} content={content} />
    );
    expect(((await screen.findByRole("slider")) as HTMLInputElement).value).toBe("100");
    b.rerender(el);
    await waitFor(() => expect((screen.getByRole("slider") as HTMLInputElement).value).toBe("321"));
    canShare = false;
    fireEvent.click(screen.getByText("引用到草稿"));
    await screen.findByText("当前面板仅可在本机使用");
    expect(prefill).not.toHaveBeenCalled();
  });
  it("shares edits in both directions with the workbench and coalesces them into one save", async () => {
    const state = vi.fn(async (r: SurfaceRequest) => ({
      revision: r.save ? 1 : 0,
      changes: r.save?.changes ?? {},
      canShare: true,
    }));
    setVeloomClient(createMockVeloomClient({ surface: { state } }));
    const preview = vi.fn();
    const original = render(
      <MarkdownView surface={{ owner }} content={content} onPreviewArtifact={preview} />
    );
    const first = (await screen.findByRole("slider")) as HTMLInputElement;
    fireEvent.change(first, { target: { value: "170" } });
    fireEvent.click(screen.getByLabelText("在右栏打开面板"));
    const [lang, code, title, location] = preview.mock.calls[0]!;
    expect(location).toEqual({ owner, slot: 1 });
    const workbench = render(
      <ArtifactPreviewTab active lang={lang} code={code} title={title} location={location} />
    );
    const second = screen.getAllByRole("slider")[1] as HTMLInputElement;
    expect(second.value).toBe("170");
    fireEvent.change(second, { target: { value: "230" } });
    expect(first.value).toBe("230");
    fireEvent.click(screen.getAllByLabelText("核实成本")[0]!);
    expect((screen.getAllByLabelText("核实成本")[1] as HTMLInputElement).checked).toBe(true);
    workbench.unmount();
    original.rerender(<MarkdownView surface={{ owner: { ...owner } }} content={content} />);
    expect(first.value).toBe("230");
    await waitFor(() => expect(state).toHaveBeenCalledTimes(2));
    expect(state.mock.calls[1]![0].save).toEqual({ revision: 0, changes: { amount: 230, done: ["quote"] } });
  });
  it("keeps volatile text out of task titles and chart actions, while allowing local display", async () => {
    render(
      <MarkdownView
        surface={{ promote: vi.fn() }}
        content={wrap({
          root: "main",
          state: { secret: "" },
          elements: {
            main: { type: "Stack", children: ["text", "display", "out"] },
            text: { type: "Input", props: { label: "临时输入", bind: "/secret" } },
            display: { type: "Text", props: { content: { $state: "/secret" } } },
            out: { type: "LoomiEvent", props: { title: { $state: "/secret" }, time: "明天" } },
          },
        })}
      />
    );
    fireEvent.change(await screen.findByLabelText("临时输入"), { target: { value: "PRIVATE" } });
    expect(screen.getByText("PRIVATE")).toBeTruthy();
    expect(screen.getByText(/LoomiEvent 的参数/)).toBeTruthy();
    expect(screen.queryByText("转为 Loomi 待办")).toBeNull();
  });
  it("accepts empty intermediate numeric input and restores the last number on blur", async () => {
    render(
      <MarkdownView
        surface={{}}
        content={wrap({
          root: "n",
          state: { n: 22 },
          elements: { n: { type: "Input", props: { label: "数值", type: "number", bind: "/n" } } },
        })}
      />
    );
    const input = (await screen.findByRole("spinbutton")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "" } });
    expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: "-2.25" } });
    expect(input.value).toBe("-2.25");
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    expect(input.value).toBe("-2.25");
  });
  it("renders tabs and locally switches their content", async () => {
    render(
      <MarkdownView
        surface={{}}
        content={wrap({
          root: "panel",
          state: { plan: "a" },
          elements: {
            panel: { type: "Card", props: { title: "方案比较" }, children: ["choose", "result"] },
            choose: {
              type: "Tabs",
              props: {
                items: [
                  { id: "a", label: "月付" },
                  { id: "b", label: "年付" },
                ],
                bind: "/plan",
              },
              children: ["a", "b"],
            },
            a: { type: "Text", props: { content: "每月 30 元，可随时取消" } },
            b: { type: "Text", props: { content: "全年 288 元，每月折合 24 元" } },
            result: { type: "Callout", props: { body: "按使用周期选择，切换不会购买。" } },
          },
        })}
      />
    );
    expect(await screen.findByText(/每月 30/)).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "年付" }), { button: 0 });
    expect(await screen.findByText(/全年 288/)).toBeTruthy();
  });
  it("rejects fake receipts, exposes no business authority and requires a destination for promotion", async () => {
    const promote = vi.fn(async () => true);
    const draft = {
      root: "todo",
      state: { ok: false },
      elements: { todo: { type: "LoomiTodo", props: { bind: "/ok", title: "跟进报价" } } },
    };
    const { rerender } = render(
      <MarkdownView surface={{ promote }} content={wrap({ ...draft, verified: true })} />
    );
    expect(await screen.findByText(/不能声明宿主/)).toBeTruthy();
    rerender(<MarkdownView surface={{ promote }} content={wrap(draft)} />);
    fireEvent.click(await screen.findByText("本地标记完成"));
    fireEvent.click(screen.getByText("转为 Loomi 待办"));
    expect(promote).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("个人"));
    await screen.findByText("已添加到 Loomi 待办");
    expect(promote).toHaveBeenCalledWith("跟进报价", "personal");
  });
  it("does not merge an unrelated personal draft with work data", () => {
    const edit = vi.fn(),
      setError = vi.fn();
    const bridge = loomiSurface(
      {
        edit,
        setError,
        chatKey: "chat",
        setMode: vi.fn(),
        create: vi.fn(),
        read: () => ({ domain: "personal", text: "旧草稿", attachments: [], copies: {} }),
      },
      "a",
      "work"
    );
    expect(bridge.prefill("工作内容")).toBe(false);
    expect(edit).not.toHaveBeenCalled();
    expect(setError).toHaveBeenCalledOnce();
  });
  it("checks the Loomi source at acceptance and only fills an editable draft", async () => {
    const app = vi.fn(async () => "veloom-app://sandbox/01234567-0123-0123-0123-012345678901");
    const state = vi.fn(async (_r: SurfaceRequest) => ({ canShare: true, revision: 0, changes: {} }));
    setVeloomClient(createMockVeloomClient({ surface: { app, state } }));
    const prefill = vi.fn();
    const loomi = { kind: "loomi" as const, turnId: "u68", domain: "work" as const };
    const { container } = render(
      <MarkdownView
        passive
        surface={{ owner: loomi, allowApp: true, prefill }}
        content={"```veloom-app\n<button>追问</button>\n```"}
      />,
      { container: document.createElement("div") }
    );
    const screen = within(container);
    const ask = async () => {
      fireEvent.click(await screen.findByText("运行"));
      const frame = (await screen.findByTitle("应用预览")) as HTMLIFrameElement;
      // The DOM test environment cannot navigate the custom sandbox scheme.
      Object.defineProperty(frame, "contentWindow", { value: { postMessage: vi.fn() } });
      fireEvent(
        window,
        new MessageEvent("message", {
          source: frame.contentWindow,
          origin: "null",
          data: { type: "ask", text: "样品核对需要几步？" },
        })
      );
      await screen.findByText("应用请求");
    };
    await ask();
    fireEvent.click(screen.getByText("忽略"));
    expect(prefill).not.toHaveBeenCalled();
    expect(state).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("停止"));
    await ask();
    state.mockResolvedValueOnce({ canShare: false, revision: 0, changes: {} });
    fireEvent.click(screen.getByText("填入草稿"));
    await screen.findByText(/仅可在本机使用/);
    expect(prefill).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("停止"));
    await ask();
    fireEvent.click(screen.getByText("填入草稿"));
    await waitFor(() => expect(prefill).toHaveBeenCalledWith("离线应用建议的追问：样品核对需要几步？"));
    expect(state.mock.calls[1]?.[0]).toEqual({
      owner: loomi,
      slot: 0,
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(prefill).toHaveBeenCalledOnce();
  });
  it("never starts a script on render, history replay, unclosed input or passive Markdown", async () => {
    const app = vi.fn(async () => "veloom-app://sandbox/01234567-0123-0123-0123-012345678901");
    setVeloomClient(createMockVeloomClient({ surface: { app } }));
    const raw = "```veloom-app\n<canvas></canvas>\n```";
    // Inspect the detached DOM here. Only the Electron test can load the custom protocol.
    const { container, rerender } = render(<MarkdownView passive content={raw} />, {
      container: document.createElement("div"),
    });
    const view = within(container);
    expect(container.querySelector("pre")).toBeTruthy();
    rerender(<MarkdownView surface={{ allowApp: true }} content={raw} />);
    const run = await view.findByText("运行");
    expect(app).not.toHaveBeenCalled();
    expect(container.querySelector("iframe")).toBeNull();
    fireEvent.click(run);
    const frame = await view.findByTitle("应用预览");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.hasAttribute("srcdoc")).toBe(false);
    fireEvent.click(view.getByText("停止"));
    expect(container.querySelector("iframe")).toBeNull();
    rerender(<MarkdownView surface={{ allowApp: true }} content={raw.slice(0, -3)} />);
    expect(container.querySelector("pre")).toBeTruthy();
    expect(app).toHaveBeenCalledOnce();
  });
});
describe("参数引用", () => {
  const scope = chatScope(owner.sessionId);
  const record = { revision: 0, changes: {}, canShare: true };
  const slider = () => screen.getAllByRole("slider")[0] as HTMLInputElement;
  const adjust = (value: string) => fireEvent.change(slider(), { target: { value } });
  it("只展示当前草稿的可分享变化，取消不改动面板，重置和手动引用不留下重复项", async () => {
    const state = vi.fn(async () => record);
    const prefill = vi.fn();
    setVeloomClient(createMockVeloomClient({ surface: { state } }));
    const host = (key: string) => (
      <>
        <MarkdownView surface={{ owner, prefill }} content={content} />
        <SurfaceReferenceBar scope={key} />
      </>
    );
    const { rerender } = render(host(scope));
    await screen.findByRole("slider");
    adjust("210");
    adjust("250");
    fireEvent.click(screen.getByLabelText("核实成本"));
    fireEvent.change(screen.getByLabelText("备注"), { target: { value: "SECRET" } });
    expect(screen.getByText(/将引用 · 收益试算 · 本金 250 · 核实成本/)).toBeTruthy();
    expect(state).toHaveBeenCalledOnce();
    expect(prefill).not.toHaveBeenCalled();
    const items = references(scope);
    expect(items.length).toBe(1);
    const text = await withReferences("继续", items, scope);
    expect(text).toContain('"amount":250');
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("210");
    for (const other of [chatScope("other"), chatScope(owner.sessionId, true), loomiScope(scope, "work")]) {
      rerender(host(other));
      expect(screen.queryByText(/将引用/)).toBeNull();
    }
    rerender(host(scope));
    fireEvent.click(screen.getByLabelText(/^取消引用 /));
    expect(slider().value).toBe("250");
    expect(references(scope)).toHaveLength(0);
    fireEvent.change(screen.getByLabelText("备注"), { target: { value: "PRIVATE" } });
    expect(references(scope)).toHaveLength(0);
    adjust("300");
    fireEvent.click(screen.getByLabelText("恢复初始值"));
    expect(references(scope)).toHaveLength(0);
    adjust("320");
    adjust("100");
    expect(references(scope)).toHaveLength(0);
    adjust("310");
    fireEvent.click(screen.getByText("引用到草稿"));
    await waitFor(() => expect(prefill).toHaveBeenCalledOnce());
    expect(references(scope)).toHaveLength(0);
  });
  it("发送前复核授权，异步期间取消或调整都不能误发，旧回执不消费新版本", async () => {
    const state = vi.fn(async () => record);
    setVeloomClient(createMockVeloomClient({ surface: { state } }));
    render(
      <>
        <MarkdownView surface={{ owner }} content={content} />
        <SurfaceReferenceBar scope={scope} />
      </>
    );
    await screen.findByRole("slider");
    adjust("250");
    const first = references(scope);
    state.mockResolvedValueOnce({ ...record, canShare: false });
    await expect(withReferences("继续", first, scope)).rejects.toThrow("不可用");
    expect(references(scope)).toBe(first);
    const stale = withReferences("继续", first, scope);
    adjust("260");
    await expect(stale).rejects.toThrow("已变更");
    removeReferences(scope, first);
    expect(references(scope)[0]?.summary).toContain("260");
    const cancel = withReferences("继续", references(scope), scope);
    fireEvent.click(screen.getByLabelText(/^取消引用 /));
    await expect(cancel).rejects.toThrow("已变更");
    expect(await withReferences("继续", references(scope), scope)).toBe("继续");
  });
  it("最近两个面板分别取消，排队快照不随之后的调整漂移", async () => {
    setVeloomClient(createMockVeloomClient({ surface: { state: async () => record } }));
    render(
      <>
        {["a", "b", "c"].map((messageId) => (
          <MarkdownView key={messageId} surface={{ owner: { ...owner, messageId } }} content={content} />
        ))}
        <SurfaceReferenceBar scope={scope} />
      </>
    );
    await waitFor(() => expect(screen.getAllByRole("slider")).toHaveLength(3));
    screen.getAllByRole("slider").forEach((s, i) => {
      fireEvent.change(s, { target: { value: String(210 + i) } });
    });
    expect(references(scope).map((item) => item.summary)).toEqual([
      "收益试算 · 本金 211",
      "收益试算 · 本金 212",
    ]);
    expect(screen.getByText(/最多引用 2 个面板.*收益试算 · 本金 210/)).toBeTruthy();
    const queued = references(scope);
    fireEvent.click(screen.getByLabelText(/取消引用 .*211/));
    expect(references(scope)).toHaveLength(1);
    expect(screen.queryByText(/最多引用/)).toBeNull();
    adjust("333");
    const sent = await withReferences("继续", queued);
    expect(sent).toContain("211");
    expect(sent).not.toContain("333");
    expect(sent).not.toContain("210");
    expect(sent).not.toContain("最多引用");
    expect(new TextEncoder().encode(sent).length).toBeLessThanOrEqual(200);
  });
  it("源数据仅限本机或草稿范围冲突时不附加参数", async () => {
    const edit = vi.fn();
    const bridge = loomiSurface(
      {
        read: () => ({ text: "个人草稿", domain: "personal", attachments: [], copies: {} }),
        edit,
        chatKey: "chat",
        create: vi.fn(),
        setError: vi.fn(),
        setMode: vi.fn(),
      },
      "turn",
      "work"
    );
    expect(bridge.referenceScope(true)).toBeUndefined();
    expect(edit).not.toHaveBeenCalled();
    setVeloomClient(
      createMockVeloomClient({ surface: { state: async () => ({ ...record, canShare: false }) } })
    );
    render(<MarkdownView surface={{ ...bridge, referenceScope: () => scope }} content={content} />);
    await screen.findByRole("slider");
    adjust("310");
    expect(references(scope)).toHaveLength(0);
  });
  it("流式预览只展示已完成的字段，不能操作或持久化", async () => {
    const state = vi.fn(async () => record);
    setVeloomClient(createMockVeloomClient({ surface: { state } }));
    const { rerender } = render(
      <MarkdownView isStreaming surface={{ owner }} content={content.split('"total":{"type"')[0]!} />
    );
    expect(await screen.findByText("本金 100")).toBeTruthy();
    expect(screen.queryByRole("slider")).toBeNull();
    expect(state).not.toHaveBeenCalled();
    rerender(<MarkdownView surface={{ owner }} content={content} />);
    await screen.findByRole("slider");
    expect(state).toHaveBeenCalledOnce();
  });
});
