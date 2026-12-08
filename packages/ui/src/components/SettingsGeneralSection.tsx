import React, { useEffect, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import { Keyboard, Monitor, Moon, Sparkles, Sun } from "lucide-react";
import type {
  AppPreferences,
  AppPreferencesPatch,
  ThemePreference,
} from "../../../shared/src/Types.js";
import { formatIpcError } from "../app/ErrorMessages.js";

function formatAcceleratorLabel(accel: string | null | undefined): string {
  if (!accel) return "已关闭";
  return accel
    .replaceAll("CommandOrControl", "⌘")
    .replaceAll("Command", "⌘")
    .replaceAll("Control", "⌃")
    .replaceAll("Alt", "⌥")
    .replaceAll("Option", "⌥")
    .replaceAll("Shift", "⇧")
    .replaceAll("Space", "Space")
    .replaceAll("+", " ");
}

function eventToElectronAccelerator(event: KeyboardEvent): string | null {
  const mods: string[] = [];
  if (event.metaKey) mods.push("CommandOrControl");
  else if (event.ctrlKey) mods.push("Control");
  if (event.altKey) mods.push("Alt");
  if (event.shiftKey) mods.push("Shift");
  if (mods.length === 0) return null;

  const code = event.code;
  const ignored = new Set([
    "MetaLeft",
    "MetaRight",
    "ControlLeft",
    "ControlRight",
    "AltLeft",
    "AltRight",
    "ShiftLeft",
    "ShiftRight",
  ]);
  if (ignored.has(code)) return null;

  let mainKey = "";
  if (code === "Space") mainKey = "Space";
  else if (/^Key([A-Z])$/.test(code)) mainKey = code.slice(3);
  else if (/^Digit([0-9])$/.test(code)) mainKey = code.slice(5);
  else if (/^F([1-9]|1[0-2])$/.test(code)) mainKey = code;
  else if (
    [
      "Minus",
      "Equal",
      "BracketLeft",
      "BracketRight",
      "Backslash",
      "Semicolon",
      "Quote",
      "Comma",
      "Period",
      "Slash",
      "Backquote",
    ].includes(code)
  ) {
    const map: Record<string, string> = {
      Minus: "-",
      Equal: "=",
      BracketLeft: "[",
      BracketRight: "]",
      Backslash: "\\",
      Semicolon: ";",
      Quote: "'",
      Comma: ",",
      Period: ".",
      Slash: "/",
      Backquote: "`",
    };
    mainKey = map[code] ?? "";
  }
  if (!mainKey) return null;
  return [...mods, mainKey].join("+");
}

interface SettingsGeneralSectionProps {
  themePreference: ThemePreference;
  onChangeThemePreference: (theme: ThemePreference) => void;
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onReopenOnboarding?: () => void;
  onNotice?: (message: string | null) => void;
}

const SHORTCUT_CHEATSHEET = [
  { label: "快速收集独立浮窗", keys: "⌥ Space" },
  { label: "全局搜索与命令", keys: "⌘ K" },
  { label: "对话内搜索", keys: "⌘ F" },
  { label: "新建对话", keys: "⌘ N" },
  { label: "切换右侧工作台", keys: "⌘ \\" },
  { label: "打开应用设置", keys: "⌘ ," },
  { label: "主导航快速切换", keys: "⌘ 1 ~ 6" },
];

export function SettingsGeneralSection({
  themePreference,
  onChangeThemePreference,
  preferences,
  onUpdatePreferences,
  onReopenOnboarding,
  onNotice,
}: SettingsGeneralSectionProps) {
  const [recordingShortcut, setRecordingShortcut] = useState(false);

  useEffect(() => {
    if (!recordingShortcut) return;
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setRecordingShortcut(false);
        return;
      }
      const accel = eventToElectronAccelerator(event);
      if (!accel) return;
      setRecordingShortcut(false);
      void onUpdatePreferences({ globalShortcut: accel })
        .then(() => onNotice?.(`已将快速收集快捷键更新为 ${formatAcceleratorLabel(accel)}`))
        .catch((err) => onNotice?.(formatIpcError(err, "快捷键注册失败，可能已被其他应用占用")));
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recordingShortcut, onUpdatePreferences, onNotice]);

  const shortcutPresets = new Set(["Alt+Space", "CommandOrControl+Shift+Space", null]);
  const isCustomShortcut =
    Boolean(preferences.globalShortcut) && !shortcutPresets.has(preferences.globalShortcut ?? null);

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>常规与外观</h2>
        <p>设置界面主题、阅读字号、桌面窗口驻留以及全局快捷键。</p>
      </header>

      <section className="vl-settings-section">
        <header>
          <h3>外观与排版</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">外观主题</div>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="界面外观">
              <button
                type="button"
                role="tab"
                aria-selected={themePreference === "light"}
                className="vl-segmented-tab"
                onClick={() => onChangeThemePreference("light")}
              >
                <Sun size={13} />
                <span>浅色</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={themePreference === "dark"}
                className="vl-segmented-tab"
                onClick={() => onChangeThemePreference("dark")}
              >
                <Moon size={13} />
                <span>深色</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={themePreference === "system"}
                className="vl-segmented-tab"
                onClick={() => onChangeThemePreference("system")}
              >
                <Monitor size={13} />
                <span>跟随系统</span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">正文字号</div>
              <p>用于对话、输入框和 Markdown 正文。</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="正文字号">
              {[13, 14, 15, 16].map((sz) => (
                <button
                  key={sz}
                  type="button"
                  role="tab"
                  aria-selected={preferences.contentFontSize === sz}
                  className="vl-segmented-tab"
                  onClick={() => void onUpdatePreferences({ contentFontSize: sz })}
                >
                  <span>{sz}px</span>
                </button>
              ))}
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">代码字号</div>
              <p>用于代码块、日志和 Markdown 源码。</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="代码字号">
              {[11, 12, 13, 14].map((sz) => (
                <button
                  key={sz}
                  type="button"
                  role="tab"
                  aria-selected={preferences.codeFontSize === sz}
                  className="vl-segmented-tab"
                  onClick={() => void onUpdatePreferences({ codeFontSize: sz })}
                >
                  <span>{sz}px</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>桌面生命周期与开机自启</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">关闭主窗口时</div>
              <p>
                {preferences.closeBehavior === "tray"
                  ? "当前：最小化到菜单栏托盘常驻，保持后台定时任务与脉络同步持续运行。"
                  : "当前：点击窗口关闭按钮时直接退出 Veloom（后台定时任务将随之停止）。"}
              </p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="窗口关闭行为">
              <button
                type="button"
                role="tab"
                aria-selected={preferences.closeBehavior === "tray"}
                className="vl-segmented-tab"
                onClick={() => void onUpdatePreferences({ closeBehavior: "tray" })}
              >
                <span>最小化到托盘</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={preferences.closeBehavior === "quit"}
                className="vl-segmented-tab"
                onClick={() => void onUpdatePreferences({ closeBehavior: "quit" })}
              >
                <span>直接退出</span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">登录系统时自动启动</div>
              <p>开机登录后自动在后台启动 Veloom（打包安装版生效，方便定时任务与提醒按期触发）。</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="登录系统时自动启动"
              checked={preferences.openAtLogin}
              onCheckedChange={(checked) => void onUpdatePreferences({ openAtLogin: checked })}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>输入与快捷键</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">发送消息快捷键</div>
              <p>{preferences.enterKeyMode === "cmd_enter" ? "按 Enter 换行。" : "按 Shift+Enter 换行。"}</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="发送快捷键">
              <button
                type="button"
                role="tab"
                aria-selected={preferences.enterKeyMode === "enter"}
                className="vl-segmented-tab"
                onClick={() => void onUpdatePreferences({ enterKeyMode: "enter" })}
              >
                <span>Enter 发送</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={preferences.enterKeyMode === "cmd_enter"}
                className="vl-segmented-tab"
                onClick={() => void onUpdatePreferences({ enterKeyMode: "cmd_enter" })}
              >
                <span>⌘+Enter 发送</span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">快速收集独立浮窗快捷键</div>
              <p>
                当前：{formatAcceleratorLabel(preferences.globalShortcut)} · 任意应用前台按下即可唤起浮窗，原件按天留在本机。
              </p>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
              <div className="vl-segmented" role="tablist" aria-label="快速收集独立浮窗快捷键">
                {[
                  { label: "⌥Space", value: "Alt+Space" },
                  { label: "⌘⇧Space", value: "CommandOrControl+Shift+Space" },
                  { label: "关闭", value: null },
                ].map((opt) => (
                  <button
                    key={opt.label}
                    type="button"
                    role="tab"
                    aria-selected={!recordingShortcut && (preferences.globalShortcut ?? null) === opt.value}
                    className="vl-segmented-tab"
                    onClick={() => {
                      setRecordingShortcut(false);
                      void onUpdatePreferences({ globalShortcut: opt.value })
                        .then(() => onNotice?.(null))
                        .catch((err) => onNotice?.(formatIpcError(err, "快捷键设置失败")));
                    }}
                  >
                    <span>{opt.label}</span>
                  </button>
                ))}
              </div>
              <button
                type="button"
                className={`btn-ghost btn-sm${recordingShortcut || isCustomShortcut ? " is-active-recording" : ""}`}
                onClick={() => setRecordingShortcut((v) => !v)}
              >
                <Keyboard size={12} />
                <span>
                  {recordingShortcut
                    ? "请按下组合键… (Esc 取消)"
                    : isCustomShortcut
                      ? `自定义 · ${formatAcceleratorLabel(preferences.globalShortcut)}`
                      : "自定义录制"}
                </span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
            <div className="vl-setting-label">桌面快捷键速查</div>
            <div className="vl-shortcut-grid">
              {SHORTCUT_CHEATSHEET.map((item) => (
                <div className="vl-shortcut-item" key={item.label}>
                  <span>{item.label}</span>
                  <kbd>
                    {item.label === "快速收集独立浮窗"
                      ? formatAcceleratorLabel(preferences.globalShortcut)
                      : item.keys}
                  </kbd>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {onReopenOnboarding && (
        <section className="vl-settings-section">
          <header>
            <h3>快速上手引导</h3>
          </header>
          <div className="vl-settings-list">
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">首次使用 3 步快速引导</div>
                <p>重新打开 AI 引擎、本地工作空间与个人脉络身份卡配置向导。</p>
              </div>
              <button type="button" className="btn-ghost btn-sm" onClick={onReopenOnboarding}>
                <Sparkles size={12} />
                <span>打开引导</span>
              </button>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
