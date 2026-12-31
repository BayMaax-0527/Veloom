import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ArtifactPreviewTab } from "../RightWorkbenchArtifacts.js";
import { RightWorkbenchSendToAiPill } from "../RightWorkbenchSendToAiPill.js";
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
    expect(await screen.findByText("360")).toBeTruthy();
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
    expect(await screen.findByText("PRIVATE")).toBeTruthy();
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
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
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
  it("已闭合的面板在流式输出后续正文时立即渲染，单行未闭合块显示字符进度", async () => {
    const closedPlusTrailing = content + "\n\n后续仍在流式输出的解释文字";
    const { rerender } = render(<MarkdownView isStreaming surface={{}} content={closedPlusTrailing} />);
    expect(await screen.findByRole("slider", { name: "本金" })).toBeTruthy();
    rerender(
      <MarkdownView isStreaming surface={{ allowApp: true }} content={"```veloom-app\n<div>hello</div>"} />
    );
    expect(screen.getByText(/已接收 \d+ 字符/)).toBeTruthy();
  });
  it("覆盖全部布局与输入组件：Button setState 独立状态、collapsible Card tone、Switch/Input label、Slider 单位与 Callout tone", async () => {
    const prefill = vi.fn();
    setVeloomClient(createMockVeloomClient({ surface: { state: async () => record } }));
    const rich = {
      root: "rootCard",
      state: { step: 0, ratio: 3.5, capital: 200, enabled: false, mode: "std", qty: 22 },
      elements: {
        rootCard: {
          type: "Card",
          props: { title: "完整目录面板", badge: "试算", tone: "warn", collapsible: true },
          children: ["grid", "badge", "steps", "diff", "notice", "actions"],
        },
        grid: {
          type: "Grid",
          props: { cols: 2, gap: "sm" },
          children: ["sCap", "sRate", "sw", "sel", "num"],
        },
        sCap: { type: "Slider", props: { label: "本金", unit: " 万", min: 10, max: 500, bind: "/capital" } },
        sRate: {
          type: "Slider",
          props: { label: "利率", unit: "%", min: 1, max: 10, step: 0.5, bind: "/ratio" },
        },
        sw: { type: "Switch", props: { label: "含税计算", description: "仅影响展示", bind: "/enabled" } },
        sel: {
          type: "Select",
          props: {
            label: "策略",
            options: [
              { value: "std", label: "稳健" },
              { value: "pro", label: "进取" },
            ],
            bind: "/mode",
          },
        },
        num: { type: "Input", props: { label: "数量", type: "number", bind: "/qty" } },
        badge: { type: "Badge", props: { label: "强调标签", tone: "accent" } },
        steps: {
          type: "Steps",
          props: {
            activeBind: "/step",
            steps: [
              { title: "第一步", detail: "初筛" },
              { title: "第二步", detail: "复核", status: "推荐" },
            ],
          },
        },
        diff: { type: "DiffView", props: { before: "旧条款", after: "新条款", mode: "split" } },
        notice: { type: "Callout", props: { title: "风险提示", body: "注意汇率波动", tone: "danger" } },
        actions: {
          type: "Stack",
          props: { direction: "row", gap: "sm" },
          children: ["nextStep", "setQty", "askBtn", "resetBtn"],
        },
        nextStep: {
          type: "Button",
          props: {
            label: "进入复核",
            variant: "primary",
            onClick: { type: "setState", bind: "/step", value: 1 },
          },
        },
        setQty: {
          type: "Button",
          props: {
            label: "设为 99",
            variant: "soft",
            onClick: { type: "setState", bind: "/qty", value: 99 },
          },
        },
        askBtn: {
          type: "Button",
          props: {
            label: "继续分析",
            variant: "ghost",
            onClick: { type: "prefill", text: "补充敏感性分析" },
          },
        },
        resetBtn: {
          type: "Button",
          props: { label: "全部重置", variant: "danger", onClick: { type: "reset" } },
        },
      },
    };
    const { container } = render(
      <>
        <MarkdownView surface={{ owner, prefill }} content={wrap(rich)} />
        <SurfaceReferenceBar scope={scope} />
      </>
    );
    await screen.findByText("200 万");
    expect(screen.getByText("3.5%")).toBeTruthy();
    expect(container.querySelector("details[data-tone='warn']")).toBeTruthy();
    expect(container.querySelector("[data-tone='danger']")?.textContent).toContain("风险提示");
    expect(container.querySelector("[data-mode='split']")).toBeTruthy();

    // Switch label click toggles state via htmlFor
    const sw = screen.getByRole("switch", { name: "含税计算" });
    fireEvent.click(screen.getByText("含税计算"));
    expect(sw.getAttribute("aria-checked")).toBe("true");

    // Select change
    fireEvent.change(screen.getByLabelText("策略"), { target: { value: "pro" } });

    // Standalone Button setState updates /step, highlights Steps, and stages reference
    fireEvent.click(screen.getByRole("button", { name: "进入复核" }));
    const stepItems = container.querySelectorAll("ol li");
    expect(stepItems[1]?.getAttribute("aria-current")).toBe("step");
    expect(screen.getByText(/将引用 · 完整目录面板.*进入复核/)).toBeTruthy();

    // NumberField cleared to empty immediately reflects external Button setState without blur
    const numInput = screen.getByRole("spinbutton", { name: "数量" }) as HTMLInputElement;
    fireEvent.change(numInput, { target: { value: "" } });
    expect(numInput.value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "设为 99" }));
    expect(numInput.value).toBe("99");

    // Button prefill triggers prefill callback
    fireEvent.click(screen.getByRole("button", { name: /继续分析/ }));
    await waitFor(() => expect(prefill).toHaveBeenCalledOnce());
    expect(prefill.mock.calls[0]![0]).toContain("补充敏感性分析");
    expect(prefill.mock.calls[0]![0]).toContain('"step":1');

    // Button reset restores initial state
    fireEvent.click(screen.getByRole("button", { name: "全部重置" }));
    expect(numInput.value).toBe("22");
    expect(stepItems[0]?.getAttribute("aria-current")).toBe("step");
  });
  it("覆盖 Loomi 建议组件、表格大小写无关筛选与 Copy 复位，以及 VeloomChart 自定义/默认纵轴标签", async () => {
    const promote = vi.fn(async () => true);
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const loomiWidgets = {
      root: "wrap",
      state: { principal: 100 },
      elements: {
        wrap: {
          type: "Stack",
          children: ["tbl", "ev", "draft", "confirm", "artifact", "mem", "chartCustom", "chartDefault"],
        },
        tbl: {
          type: "LoomiDataTable",
          props: {
            title: "报价表",
            columns: [
              { key: "vendor", label: "供应商" },
              { key: "price", label: "报价" },
            ],
            rows: [
              { vendor: "Alpha Corp", price: 120 },
              { vendor: "Beta Lab", price: 95 },
            ],
          },
        },
        ev: { type: "LoomiEvent", props: { title: "合同评审会", time: "周四 15:00", location: "302" } },
        draft: { type: "LoomiDraft", props: { title: "回复草稿", body: "建议按二期方案推进。" } },
        confirm: {
          type: "LoomiConfirm",
          props: { title: "变更确认", body: "请核对影响", impacts: ["影响排期", "影响排期"] },
        },
        artifact: { type: "LoomiArtifact", props: { title: "评估纪要", body: "摘要正文" } },
        mem: { type: "LoomiMemory", props: { title: "历史报价线索", body: "去年单价 90", source: "邮件" } },
        chartCustom: {
          type: "VeloomChart",
          props: {
            title: "美元增长",
            chartType: "line",
            yLabel: "美元",
            seriesExpr: { $math: ["compoundSeries", { $state: "/principal" }, 5, 3] },
          },
        },
        chartDefault: {
          type: "VeloomChart",
          props: {
            title: "通用增长",
            chartType: "line",
            seriesExpr: { $math: ["compoundSeries", { $state: "/principal" }, 5, 3] },
          },
        },
      },
    };
    render(<MarkdownView surface={{ promote, prefill: vi.fn() }} content={wrap(loomiWidgets)} />);
    const filter = await screen.findByLabelText("筛选行");
    // Case-insensitive filtering
    fireEvent.change(filter, { target: { value: "alpha" } });
    expect(screen.getByText("Alpha Corp")).toBeTruthy();
    expect(screen.queryByText("Beta Lab")).toBeNull();
    // Copy button sets "已复制" and resets back to "复制" when table text changes
    const copyBtns = screen.getAllByRole("button", { name: "复制" });
    fireEvent.click(copyBtns[0]!);
    await screen.findByRole("button", { name: "已复制" });
    fireEvent.change(filter, { target: { value: "beta" } });
    expect(screen.queryByRole("button", { name: "已复制" })).toBeNull();
    expect(screen.getByText("Beta Lab")).toBeTruthy();
    // Empty filter state
    fireEvent.change(filter, { target: { value: "not-found" } });
    expect(screen.getByText("没有匹配的数据")).toBeTruthy();
    // LoomiEvent promotes with time suffix
    fireEvent.click(screen.getByRole("button", { name: "转为 Loomi 待办" }));
    fireEvent.click(screen.getByRole("button", { name: "工作" }));
    await screen.findByText("已添加到 Loomi 待办");
    expect(promote).toHaveBeenCalledWith("合同评审会 · 周四 15:00", "work");
    // Custom yLabel vs neutral default ("数值", not hardcoded "金额（万）")
    const dataButtons = screen.getAllByRole("button", { name: /数据/ });
    fireEvent.click(dataButtons[0]!);
    expect(screen.getByText("美元")).toBeTruthy();
    fireEvent.click(dataButtons[1]!);
    expect(screen.getByText("数值")).toBeTruthy();
    expect(screen.queryByText("金额（万）")).toBeNull();
  });
  it("瞬时保存失败后再次调整可自动重同步恢复；授权吊销后停止暂存无效参数引用", async () => {
    let failNextSave = true;
    let canShare = true;
    let rev = 0;
    const state = vi.fn(async (r: SurfaceRequest) => {
      if (r.save) {
        if (failNextSave) {
          failNextSave = false;
          throw Error("transient");
        }
        rev = r.save.revision + 1;
      }
      return { revision: rev, changes: r.save?.changes ?? {}, canShare };
    });
    const prefill = vi.fn();
    setVeloomClient(createMockVeloomClient({ surface: { state } }));
    render(
      <>
        <MarkdownView surface={{ owner, prefill }} content={content} />
        <SurfaceReferenceBar scope={scope} />
      </>
    );
    await screen.findByRole("slider");
    adjust("220");
    await screen.findByText("无法同步，当前修改仅本次有效");
    // Next edit resyncs revision and recovers cleanly
    adjust("240");
    await screen.findByText("参数已在本机保存");
    // Revoke share permission: allowShare syncs canShare=false so further edits do not stage doomed refs
    canShare = false;
    fireEvent.click(screen.getByText("引用到草稿"));
    await screen.findByText("当前面板仅可在本机使用");
    removeReferences(scope, references(scope));
    adjust("280");
    expect(references(scope)).toHaveLength(0);
  });
  it("右栏面板保留引用到草稿并归属主对话作用域，隐藏无效悬浮发给 AI 按钮，切页不销毁 AppBlock", async () => {
    const sendActionRef = { current: null };
    const onSend = vi.fn();
    const { rerender: rerenderPill } = render(
      <RightWorkbenchSendToAiPill
        activeTab={{
          id: "t1",
          kind: "artifact",
          lang: "veloom-ui",
          code: JSON.stringify(panel),
          title: "收益试算",
        }}
        activeTabId="t1"
        tabSendActionRef={sendActionRef}
        onAskAiForSelection={onSend}
      />
    );
    expect(screen.queryByRole("button", { name: "将当前内容发给 AI" })).toBeNull();
    rerenderPill(
      <RightWorkbenchSendToAiPill
        activeTab={{ id: "t2", kind: "artifact", lang: "html", code: "<div>ok</div>", title: "HTML" }}
        activeTabId="t2"
        tabSendActionRef={sendActionRef}
        onAskAiForSelection={onSend}
      />
    );
    expect(screen.getByRole("button", { name: "将当前内容发给 AI" })).toBeTruthy();

    // Right workbench strips quick:true so edits stage into main chat scope and supports prefill
    const appMock = vi.fn(async () => "veloom-app://sandbox/01234567-0123-0123-0123-012345678901");
    setVeloomClient(createMockVeloomClient({ surface: { state: async () => record, app: appMock } }));
    const onSendToChat = vi.fn((_prompt: string) => true);
    render(
      <>
        <ArtifactPreviewTab
          tabId="surface-tab"
          active
          lang="veloom-ui"
          code={JSON.stringify(panel)}
          title="收益试算"
          location={{ owner, slot: 1, quick: true }}
          onSendToChat={onSendToChat}
        />
        <SurfaceReferenceBar scope={chatScope(owner.sessionId, false)} />
      </>
    );
    const wbSlider = await screen.findByRole("slider", { name: "本金" });
    fireEvent.change(wbSlider, { target: { value: "260" } });
    expect(references(chatScope(owner.sessionId, false))).toHaveLength(1);
    expect(references(chatScope(owner.sessionId, true))).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "引用到草稿" }));
    await waitFor(() => expect(onSendToChat).toHaveBeenCalledOnce());
    expect(onSendToChat.mock.calls[0]![0]).toContain('"amount":260');

    // AppBlock preserves mounted iframe across tab switches (active true -> false -> true)
    const container = document.createElement("div");
    const appView = render(
      <ArtifactPreviewTab
        tabId="app-tab"
        active
        lang="veloom-app"
        code="<canvas></canvas>"
        title="离线应用"
      />,
      { container }
    );
    fireEvent.click(await within(container).findByText("运行"));
    const iframe = (await within(container).findByTitle("应用预览")) as HTMLIFrameElement;
    expect(iframe.hidden).toBe(false);
    appView.rerender(
      <ArtifactPreviewTab
        tabId="app-tab"
        active={false}
        lang="veloom-app"
        code="<canvas></canvas>"
        title="离线应用"
      />
    );
    expect(container.querySelector("iframe")?.hidden).toBe(true);
    appView.rerender(
      <ArtifactPreviewTab
        tabId="app-tab"
        active
        lang="veloom-app"
        code="<canvas></canvas>"
        title="离线应用"
      />
    );
    expect(container.querySelector("iframe")?.hidden).toBe(false);
    expect(appMock).toHaveBeenCalledOnce();
  });
  it("LoomiSurface 在草稿未显式指定 domain 时仍允许自动引用", () => {
    const edit = vi.fn();
    const bridge = loomiSurface(
      {
        read: () => ({ text: "未选范围草稿", attachments: [], copies: {} }),
        edit,
        chatKey: "chat",
        create: vi.fn(),
        setError: vi.fn(),
        setMode: vi.fn(),
      },
      "turn",
      "personal"
    );
    expect(bridge.referenceScope(true)).toBe(loomiScope("chat", "personal"));
    expect(edit).toHaveBeenCalledWith("chat", { domain: "personal" });
  });
  it("对齐 Loomi 三区卡片骨架：根卡片标题提干不重复、右栏隐藏重复源码按钮、Loomi* 建议卡呈现结构化语义", async () => {
    const promote = vi.fn(async () => true);
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    // 1. Root non-collapsible Card title hoisted once into Zone 1 header (not rendered twice)
    const { unmount } = render(<MarkdownView surface={{ prefill: vi.fn() }} content={content} />);
    await screen.findByRole("slider", { name: "本金" });
    expect(screen.getAllByText("收益试算")).toHaveLength(1);
    unmount();

    // 2. Right-workbench ArtifactPreviewTab embeds Surface without duplicate inner source toggles
    setVeloomClient(
      createMockVeloomClient({
        surface: { state: async () => ({ revision: 0, changes: {}, canShare: true }) },
      })
    );
    const wb = render(
      <ArtifactPreviewTab active lang="veloom-ui" code={JSON.stringify(panel)} title="收益试算" />
    );
    await screen.findByRole("slider", { name: "本金" });
    expect(screen.queryByLabelText("查看源码")).toBeNull();
    wb.unmount();

    const wbApp = render(
      <ArtifactPreviewTab active lang="veloom-app" code="<canvas></canvas>" title="离线应用" />
    );
    await screen.findByText("运行");
    expect(screen.queryByLabelText("查看应用源码")).toBeNull();
    wbApp.unmount();

    // 3. Loomi* suggestion cards render Loomi metadata, circular todo check, and Markdown table copy
    const suggestionsSpec = {
      root: "stack",
      state: { todoOk: false },
      elements: {
        stack: { type: "Stack", children: ["todo", "tbl", "ev", "draft", "confirm", "mem", "art"] },
        todo: { type: "LoomiTodo", props: { title: "核对报价单", body: "确认含税口径", bind: "/todoOk" } },
        tbl: {
          type: "LoomiDataTable",
          props: {
            title: "报价汇总",
            columns: [
              { key: "name", label: "项目" },
              { key: "cost", label: "金额" },
            ],
            rows: [
              { name: "一期", cost: 120 },
              { name: "二期", cost: 38 },
            ],
          },
        },
        ev: { type: "LoomiEvent", props: { title: "预算沟通", time: "周五 14:00", location: "线上" } },
        draft: { type: "LoomiDraft", props: { title: "回复财务", body: "按分批方案推进。" } },
        confirm: { type: "LoomiConfirm", props: { title: "变更审批", impacts: ["延后二期"] } },
        mem: { type: "LoomiMemory", props: { title: "预算红线", body: "120 万免批", source: "制度" } },
        art: { type: "LoomiArtifact", props: { title: "决策备忘", body: "已同步采购方。" } },
      },
    };
    const { container } = render(
      <MarkdownView surface={{ promote, prefill: vi.fn() }} content={wrap(suggestionsSpec)} />
    );
    await screen.findByText("数据表 · 2 列 × 2 行");
    expect(container.querySelectorAll("[data-loomi-suggestion]")).toHaveLength(7);
    expect(screen.getByText("待办建议")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("完成 核对报价单"));
    expect(screen.getByText("已完成")).toBeTruthy();
    expect(screen.getByText("取消本地完成")).toBeTruthy();
    // Numeric column aligns right and copies Markdown table
    const tableCopy = within(
      container.querySelector('[data-loomi-suggestion="LoomiDataTable"]') as HTMLElement
    ).getByRole("button", { name: "复制" });
    fireEvent.click(tableCopy);
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(writeText.mock.calls[0]![0]).toContain("| --- | ---: |");
  });
  it("Loomi 混合正文与交互面板时按块分离气泡与独立卡片，且不改变面板 slot 索引", async () => {
    const preview = vi.fn();
    const { container } = render(
      <MarkdownView
        passive
        proseGroupClassName="loomi-prose-bubble"
        surface={{ owner }}
        content={content}
        onPreviewArtifact={preview}
      />
    );
    await screen.findByRole("slider", { name: "本金" });
    const bubbles = container.querySelectorAll(".loomi-prose-bubble");
    expect(bubbles).toHaveLength(2);
    expect(bubbles[0]?.textContent).toContain("说明正文");
    expect(bubbles[1]?.textContent).toContain("末尾说明");
    // Surface card must NOT be nested inside any prose bubble
    const card = container.querySelector("[data-veloom-surface='ui']");
    expect(card).toBeTruthy();
    expect(card?.closest(".loomi-prose-bubble")).toBeNull();
    // Preserves original top-level AST block slot (index 1, after leading paragraph at 0)
    fireEvent.click(screen.getByLabelText("在右栏打开面板"));
    expect(preview.mock.calls[0]?.[3]).toEqual({ owner, slot: 1 });
  });
  it("MetricRow 标记 data-count 并按序渲染全部指标卡片", async () => {
    const metricSpec = {
      root: "card",
      state: {},
      elements: {
        card: { type: "Card", props: { title: "会前指标" }, children: ["row"] },
        row: {
          type: "MetricRow",
          props: {
            items: [
              { label: "关键要点", value: "4", tone: "accent" },
              { label: "待办跟进", value: "2", tone: "accent" },
              { label: "对方待回", value: "1", tone: "warn" },
              { label: "我方承诺", value: "1", tone: "success" },
            ],
          },
        },
      },
    };
    const { container } = render(<MarkdownView surface={{}} content={wrap(metricSpec)} />);
    await screen.findByText("关键要点");
    const row = container.querySelector('[data-count="4"]');
    expect(row).toBeTruthy();
    expect(row?.children).toHaveLength(4);
    expect(screen.getByText("我方承诺")).toBeTruthy();
  });
});
