import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import type { SurfaceRequest } from "@veloom/shared/surface/SurfaceStorage.js";
import { MarkdownView } from "../MarkdownView.js";
import { createMockVeloomClient, resetVeloomClient, setVeloomClient } from "../../services/VeloomClient.js";
import AppBlock from "./AppBlock.js";
import { loomiSurface } from "./LoomiSurface.js";

const SANDBOX_URL = "veloom-app://sandbox/01234567-0123-0123-0123-012345678901";
const APP_HTML = `<button id="ask">建议追问</button>`;
const APP_MD = "```veloom-app\n" + APP_HTML + "\n```";

function mountFakeFrame(iframe: HTMLIFrameElement) {
  const postMessage = vi.fn();
  const fakeWin = { postMessage } as unknown as Window;
  Object.defineProperty(iframe, "contentWindow", { value: fakeWin, configurable: true });
  return { fakeWin, postMessage };
}

function emitFromFrame(fakeWin: Window, data: unknown) {
  const event = new MessageEvent("message", { origin: "null", data });
  Object.defineProperty(event, "source", { value: fakeWin, configurable: true });
  window.dispatchEvent(event);
}

afterEach(() => {
  cleanup();
  resetVeloomClient();
  delete document.documentElement.dataset.theme;
});

describe("AppBlock Loomi 离线应用", () => {
  it("embedded previews clamp large and small resize requests without remounting", async () => {
    const app = vi.fn(async () => SANDBOX_URL);
    setVeloomClient(createMockVeloomClient({ surface: { app } }));
    const view = render(<AppBlock code={APP_HTML} active embedded />);
    fireEvent.click(await view.findByText("运行"));
    const frame = (await view.findByTitle("应用预览")) as HTMLIFrameElement;
    const { fakeWin } = mountFakeFrame(frame);
    for (const [height, expected] of [
      [760, "640"],
      [372, "372"],
      [30, "120"],
    ]) {
      emitFromFrame(fakeWin, { type: "resize", height });
      await waitFor(() => expect(frame.height).toBe(expected));
      expect(view.getByTitle("应用预览")).toBe(frame);
    }
  });

  it("Loomi 离线应用在 canShare=true 时经只读复核后可填入草稿", async () => {
    const app = vi.fn(async () => SANDBOX_URL);
    const state = vi.fn(async (_req: SurfaceRequest) => ({ revision: 0, changes: {}, canShare: true }));
    setVeloomClient(createMockVeloomClient({ surface: { app, state } }));
    const edit = vi.fn();
    const setMode = vi.fn();
    const setError = vi.fn();
    const bridge = loomiSurface(
      {
        chatKey: "loomi-chat-1",
        read: () => ({ text: "", attachments: [], copies: {} }),
        edit,
        setMode,
        setError,
        create: vi.fn(),
      },
      "turn-u68",
      "work"
    );

    const container = document.createElement("div");
    render(<MarkdownView surface={bridge} content={APP_MD} />, { container });
    const view = within(container);

    fireEvent.click(await view.findByText("运行"));
    const iframe = (await view.findByTitle("应用预览")) as HTMLIFrameElement;
    const { fakeWin } = mountFakeFrame(iframe);

    // 0. Dismissing an ask intent never invokes surface.state or prefill
    emitFromFrame(fakeWin, { type: "ask", text: "忽略此条请求" });
    await view.findByText("忽略此条请求");
    fireEvent.click(view.getByRole("button", { name: "忽略" }));
    expect(state).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole("button", { name: "停止" }));

    fireEvent.click(await view.findByText("运行"));
    const nextFrame = (await view.findByTitle("应用预览")) as HTMLIFrameElement;
    const { fakeWin: nextWin } = mountFakeFrame(nextFrame);
    emitFromFrame(nextWin, { type: "ask", text: "U68 请核对预算差额" });
    await view.findByText("应用请求");
    expect(view.getByText("U68 请核对预算差额")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "填入草稿" }));
    await view.findByText("已填入草稿，可编辑后发送");

    expect(state).toHaveBeenCalledOnce();
    const req = state.mock.calls[0]![0];
    expect(req.owner).toEqual({ kind: "loomi", turnId: "turn-u68", domain: "work" });
    expect(req.slot).toBe(0);
    expect(req.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(req.save).toBeUndefined();
    expect(setMode).toHaveBeenCalledWith("chat");
    expect(edit).toHaveBeenCalledOnce();
    const updater = edit.mock.calls[0]![1] as (d: { text: string }) => { text: string; domain: string };
    expect(updater({ text: "" })).toEqual({
      text: "离线应用建议的追问：U68 请核对预算差额",
      domain: "work",
    });
    expect(setError).not.toHaveBeenCalled();
  });

  it("Loomi 离线应用在 canShare=false 或授权复核失败时 fail-closed，不填入草稿", async () => {
    const app = vi.fn(async () => SANDBOX_URL);
    const state = vi
      .fn<
        (
          _req: SurfaceRequest
        ) => Promise<{ revision: number; changes: Record<string, never>; canShare: boolean }>
      >()
      .mockResolvedValueOnce({ revision: 0, changes: {}, canShare: false })
      .mockRejectedValueOnce(new Error("该回复已不可用"));
    setVeloomClient(createMockVeloomClient({ surface: { app, state } }));
    const prefill = vi.fn();
    const loomiOwner = { kind: "loomi" as const, turnId: "turn-local-only", domain: "personal" as const };

    // 1. canShare === false
    const first = document.createElement("div");
    render(
      <MarkdownView
        surface={{ owner: loomiOwner, allowApp: true, draftKey: "k1", prefill }}
        content={APP_MD}
      />,
      { container: first }
    );
    const firstView = within(first);
    fireEvent.click(await firstView.findByText("运行"));
    const firstFrame = (await firstView.findByTitle("应用预览")) as HTMLIFrameElement;
    const { fakeWin: win1 } = mountFakeFrame(firstFrame);
    emitFromFrame(win1, { type: "ask", text: "本机限定内容" });
    fireEvent.click(await firstView.findByRole("button", { name: "填入草稿" }));
    await firstView.findByText("当前应用仅可在本机使用，未填入草稿。");
    expect(prefill).not.toHaveBeenCalled();

    // 2. surface.state rejects
    const second = document.createElement("div");
    render(
      <MarkdownView
        surface={{ owner: loomiOwner, allowApp: true, draftKey: "k2", prefill }}
        content={APP_MD}
      />,
      { container: second }
    );
    const secondView = within(second);
    fireEvent.click(await secondView.findByText("运行"));
    const secondFrame = (await secondView.findByTitle("应用预览")) as HTMLIFrameElement;
    const { fakeWin: win2 } = mountFakeFrame(secondFrame);
    emitFromFrame(win2, { type: "ask", text: "已失效回复" });
    fireEvent.click(await secondView.findByRole("button", { name: "填入草稿" }));
    await secondView.findByText("无法验证原回复权限，未填入草稿。");
    expect(prefill).not.toHaveBeenCalled();

    // 3. View without prefill explains why draft cannot be populated
    const readOnly = document.createElement("div");
    render(<MarkdownView surface={{ allowApp: true }} content={APP_MD} />, { container: readOnly });
    const roView = within(readOnly);
    fireEvent.click(await roView.findByText("运行"));
    const roFrame = (await roView.findByTitle("应用预览")) as HTMLIFrameElement;
    const { fakeWin: roWin } = mountFakeFrame(roFrame);
    emitFromFrame(roWin, { type: "ask", text: "无草稿视图" });
    await roView.findByText("当前视图无法填入草稿，请在原回复中操作。");
  });

  it("Loomi 工作/个人草稿域冲突时拒绝混入并提示核对范围；异步期间切换草稿不误填", async () => {
    const app = vi.fn(async () => SANDBOX_URL);
    const state = vi.fn(async (_req: SurfaceRequest) => ({ revision: 0, changes: {}, canShare: true }));
    setVeloomClient(createMockVeloomClient({ surface: { app, state } }));
    const edit = vi.fn();
    const setError = vi.fn();
    const conflictBridge = loomiSurface(
      {
        chatKey: "loomi-chat-2",
        read: () => ({ domain: "personal", text: "个人草稿", attachments: [], copies: {} }),
        edit,
        setMode: vi.fn(),
        setError,
        create: vi.fn(),
      },
      "turn-work-1",
      "work"
    );

    const container = document.createElement("div");
    render(<MarkdownView surface={conflictBridge} content={APP_MD} />, { container });
    const view = within(container);
    fireEvent.click(await view.findByText("运行"));
    const iframe = (await view.findByTitle("应用预览")) as HTMLIFrameElement;
    const { fakeWin } = mountFakeFrame(iframe);
    emitFromFrame(fakeWin, { type: "ask", text: "工作追问" });
    fireEvent.click(await view.findByRole("button", { name: "填入草稿" }));
    await view.findByText("未填入，请核对当前草稿范围");
    expect(edit).not.toHaveBeenCalled();
    expect(setError).toHaveBeenCalledOnce();

    // Draft switch while state check is in flight cancels stale prefill
    let resolveState!: (v: { revision: number; changes: Record<string, never>; canShare: boolean }) => void;
    const slowState = vi.fn(
      () =>
        new Promise<{ revision: number; changes: Record<string, never>; canShare: boolean }>((r) => {
          resolveState = r;
        })
    );
    setVeloomClient(createMockVeloomClient({ surface: { app, state: slowState } }));
    const prefill = vi.fn();
    const owner = { kind: "loomi" as const, turnId: "turn-race", domain: "work" as const };
    const raceContainer = document.createElement("div");
    const rendered = render(
      <MarkdownView surface={{ owner, allowApp: true, draftKey: "draft-a", prefill }} content={APP_MD} />,
      { container: raceContainer }
    );
    const raceView = within(raceContainer);
    fireEvent.click(await raceView.findByText("运行"));
    const raceFrame = (await raceView.findByTitle("应用预览")) as HTMLIFrameElement;
    const { fakeWin: raceWin } = mountFakeFrame(raceFrame);
    emitFromFrame(raceWin, { type: "ask", text: "切草稿测试" });
    fireEvent.click(await raceView.findByRole("button", { name: "填入草稿" }));
    await waitFor(() => expect(slowState).toHaveBeenCalledOnce());
    rendered.rerender(
      <MarkdownView surface={{ owner, allowApp: true, draftKey: "draft-b", prefill }} content={APP_MD} />
    );
    resolveState({ revision: 0, changes: {}, canShare: true });
    await waitFor(() => expect(prefill).not.toHaveBeenCalled());
  });

  it("加载离线应用时向沙箱同步扩展主题令牌", async () => {
    const app = vi.fn(async () => SANDBOX_URL);
    setVeloomClient(createMockVeloomClient({ surface: { app } }));
    document.documentElement.dataset.theme = "dark";
    const container = document.createElement("div");
    render(<MarkdownView surface={{ allowApp: true }} content={APP_MD} />, { container });
    const view = within(container);

    fireEvent.click(await view.findByText("运行"));
    const iframe = (await view.findByTitle("应用预览")) as HTMLIFrameElement;
    const { postMessage } = mountFakeFrame(iframe);

    fireEvent.load(iframe);
    expect(postMessage).toHaveBeenCalledOnce();
    const [payload, targetOrigin] = postMessage.mock.calls[0]!;
    expect(targetOrigin).toBe("*");
    expect(payload.type).toBe("theme");
    expect(payload.scheme).toBe("dark");
    expect(Object.keys(payload.tokens)).toEqual(
      expect.arrayContaining([
        "--vl-bg",
        "--vl-surface",
        "--vl-subtle",
        "--vl-hover-solid",
        "--vl-text",
        "--vl-muted",
        "--vl-border",
        "--vl-border-l2",
        "--vl-accent",
        "--vl-radius-sm",
      ])
    );
  });
});
