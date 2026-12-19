import type { ComputerUseActionCategory } from "@veloom/shared/ComputerUseTypes.js";

const PREVIEW_MAX_LONG_EDGE = 960;

export interface ObserverSubmitPayload {
  opId?: string;
  method: string;
  target?: { appId?: string; appName?: string; windowId?: string };
  useSystemInput?: boolean;
  at?: number;
}

export interface ObserverFinishPayload {
  opId?: string;
  method: string;
  target?: { appId?: string; appName?: string; windowId?: string };
  windowId?: string;
  at?: number;
}

export interface ObserverPreparePayload {
  method: string;
  windowId?: string;
  input?:
    | { type: "pointer"; x: number; y: number; gesture?: Record<string, unknown> }
    | { type: "key"; key: string; modifiers?: string[]; direction?: "down" | "up" }
    | { type: "text"; length: number };
  at?: number;
}

export function classifyCuaActionCategory(method: string): ComputerUseActionCategory {
  const m = method.trim();
  if (
    m === "click" ||
    m === "mouseMove" ||
    m === "drag" ||
    m === "scroll" ||
    m === "toggleMouse" ||
    m === "invoke" ||
    m === "performAction" ||
    m === "selectText"
  ) {
    return "pointer";
  }
  if (m === "typeText" || m === "paste" || m === "pressKey" || m === "sendKeyEvent" || m === "setValue") {
    return "keyboard";
  }
  if (m === "screenshot") return "screenshot";
  return "window";
}

export function formatCuaMethodLabel(method: string, appName?: string): string {
  const app = appName?.trim() || "";
  switch (method) {
    case "getApp":
      return app ? `连接应用 · ${app}` : "连接目标应用";
    case "launchApp":
      return app ? `启动应用 · ${app}` : "启动目标应用";
    case "activate":
      return app ? `激活窗口 · ${app}` : "激活目标窗口";
    case "show":
      return app ? `恢复窗口 · ${app}` : "恢复目标窗口";
    case "listWindows":
      return app ? `获取窗口列表 · ${app}` : "获取窗口列表";
    case "getState":
      return app ? `读取界面结构 · ${app}` : "读取界面结构";
    case "screenshot":
      return app ? `截取窗口画面 · ${app}` : "截取窗口画面";
    case "click":
      return "点击目标位置";
    case "mouseMove":
      return "移动光标";
    case "drag":
      return "拖拽目标元素";
    case "scroll":
      return "滚动窗口内容";
    case "invoke":
    case "performAction":
      return "触发控件操作";
    case "setValue":
      return "写入控件内容";
    case "typeText":
      return "输入文本";
    case "paste":
      return "粘贴内容";
    case "pressKey":
    case "sendKeyEvent":
      return "发送快捷键";
    case "selectText":
      return "选中文本范围";
    default:
      return app ? `${method} · ${app}` : method;
  }
}

export function formatKeyChordDisplay(key: string, modifiers?: readonly string[]): string {
  const isMac = process.platform === "darwin";
  const modMap: Record<string, string> = isMac
    ? {
        command: "⌘",
        cmd: "⌘",
        meta: "⌘",
        control: "⌃",
        ctrl: "⌃",
        option: "⌥",
        alt: "⌥",
        shift: "⇧",
        fn: "fn",
      }
    : {
        command: "Win",
        cmd: "Win",
        meta: "Win",
        control: "Ctrl",
        ctrl: "Ctrl",
        option: "Alt",
        alt: "Alt",
        shift: "Shift",
        fn: "Fn",
      };
  const parts: string[] = [];
  for (const mod of modifiers ?? []) {
    const mapped = modMap[mod.toLowerCase()] ?? mod;
    if (!parts.includes(mapped)) parts.push(mapped);
  }
  const cleanKey = key.trim();
  if (cleanKey) {
    parts.push(cleanKey.length === 1 ? cleanKey.toUpperCase() : cleanKey);
  }
  return parts.join(" + ") || "按键";
}

export function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0.5;
  return Math.min(1, Math.max(0, n));
}

export async function compressBase64FrameToJpegDataUrl(
  base64Data: string,
  fallbackMime: string
): Promise<{
  dataUrl: string;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
} | null> {
  try {
    const buf = Buffer.from(base64Data, "base64");
    if (buf.length < 32) return null;
    const { nativeImage } = await import("electron");
    const img = nativeImage.createFromBuffer(buf);
    if (img.isEmpty()) return null;
    const size = img.getSize();
    const longEdge = Math.max(size.width, size.height);
    const resized =
      longEdge > PREVIEW_MAX_LONG_EDGE
        ? size.width >= size.height
          ? img.resize({ width: PREVIEW_MAX_LONG_EDGE })
          : img.resize({ height: PREVIEW_MAX_LONG_EDGE })
        : img;
    const outSize = resized.getSize();
    const jpeg = resized.toJPEG(78);
    if (jpeg.length > 0) {
      return {
        dataUrl: `data:image/jpeg;base64,${jpeg.toString("base64")}`,
        width: outSize.width,
        height: outSize.height,
        sourceWidth: size.width,
        sourceHeight: size.height,
      };
    }
    return {
      dataUrl: `data:${fallbackMime};base64,${base64Data}`,
      width: size.width,
      height: size.height,
      sourceWidth: size.width,
      sourceHeight: size.height,
    };
  } catch {
    return {
      dataUrl: `data:${fallbackMime};base64,${base64Data}`,
      width: 0,
      height: 0,
      sourceWidth: 0,
      sourceHeight: 0,
    };
  }
}
