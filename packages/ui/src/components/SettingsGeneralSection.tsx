import { useEffect, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import { Keyboard, Monitor, Moon, Sparkles, Sun } from "lucide-react";
import type { AppPreferences, AppPreferencesPatch, ThemePreference } from "../../../shared/src/Types.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { VeloAppearancePicker } from "./VeloAppearancePicker.js";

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
    .replaceAll("+", "");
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
  { label: "全局搜索与命令", keys: "⌘K" },
  { label: "项目文件全文搜索", keys: "⌘⇧F" },
  { label: "新建对话", keys: "⌘N" },
  { label: "切换右侧工作台", keys: "⌘\\" },
  { label: "快速收集独立浮窗", keys: "⌥Space" },
  { label: "对话内搜索", keys: "⌘F" },
  { label: "打开应用设置", keys: "⌘," },
  { label: "主导航快速切换", keys: "⌘1~6" },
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
        <h2>常规</h2>
      </header>

      <section className="vl-settings-section">
        <header>
          <h3>外观与排版</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">界面外观</div>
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
              <p>对话正文、输入框与 Markdown 阅读</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="正文字号">
              {[13, 14, 15, 16].map((sz) => (
                <button
                  key={sz}
                  type="button"
                  role="tab"
                  aria-selected={preferences.contentFontSize === sz}
                  className="vl-segmented-tab is-num"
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
              <p>代码块、终端与源码编辑器</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="代码字号">
              {[11, 12, 13, 14].map((sz) => (
                <button
                  key={sz}
                  type="button"
                  role="tab"
                  aria-selected={preferences.codeFontSize === sz}
                  className="vl-segmented-tab is-num"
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
          <h3>Velo 伙伴形象</h3>
        </header>
        <div className="vl-settings-list">
          <VeloAppearancePicker
            variant="settings"
            value={preferences.veloAppearance}
            onChange={(patch) => onUpdatePreferences({ veloAppearance: patch })}
          />
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>桌面驻留</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">关闭主窗口时</div>
              <p>
                {preferences.closeBehavior === "tray"
                  ? "最小化到菜单栏后，已配置的定时任务和正在进行的脉络更新可继续运行"
                  : "关闭窗口时直接退出 Veloom，后台任务将随之停止"}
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
                <span>托盘常驻</span>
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
              <div className="vl-setting-label">开机自动启动</div>
              <p>登录系统后在后台静默启动，确保定时任务与提醒按时触发</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="开机自动启动"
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
              <div className="vl-setting-label">发送消息</div>
              <p>{preferences.enterKeyMode === "cmd_enter" ? "Enter 换行" : "Shift + Enter 换行"}</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="发送快捷键">
              <button
                type="button"
                role="tab"
                aria-selected={preferences.enterKeyMode === "enter"}
                className="vl-segmented-tab"
                onClick={() => void onUpdatePreferences({ enterKeyMode: "enter" })}
              >
                <span>Enter</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={preferences.enterKeyMode === "cmd_enter"}
                className="vl-segmented-tab"
                onClick={() => void onUpdatePreferences({ enterKeyMode: "cmd_enter" })}
              >
                <span>⌘Enter</span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">快速收集浮窗</div>
              <p>
                当前 {formatAcceleratorLabel(preferences.globalShortcut)} · 全局一键唤起，原件按天留存本机
              </p>
            </div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                flexWrap: "wrap",
                justifyContent: "flex-end",
              }}
            >
              <div className="vl-segmented" role="tablist" aria-label="快速收集独立浮窗快捷键">
                {[
                  { label: "⌥Space", value: "Alt+Space", mono: true },
                  { label: "⌘⇧Space", value: "CommandOrControl+Shift+Space", mono: true },
                  { label: "关闭", value: null, mono: false },
                ].map((opt) => (
                  <button
                    key={opt.label}
                    type="button"
                    role="tab"
                    aria-selected={!recordingShortcut && (preferences.globalShortcut ?? null) === opt.value}
                    className={`vl-segmented-tab${opt.mono ? " is-mono" : ""}`}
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
                className={`vl-modal-pill-btn${recordingShortcut || isCustomShortcut ? " is-active-recording" : ""}`}
                onClick={() => setRecordingShortcut((v) => !v)}
              >
                <Keyboard size={13} />
                <span>
                  {recordingShortcut
                    ? "请按组合键…"
                    : isCustomShortcut
                      ? formatAcceleratorLabel(preferences.globalShortcut)
                      : "录制"}
                </span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row vl-shortcut-row">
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

      <section className="vl-settings-section">
        <header>
          <h3>默认偏好</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">快捷新建待办默认归属域</div>
              <p>影响行内快捷新建、⌘K 即时创建与文档选区转待办时的默认分类。</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="快捷新建待办默认归属域">
              <button
                type="button"
                role="tab"
                aria-selected={(preferences.agent?.defaultTodoDomain ?? "work") === "work"}
                className="vl-segmented-tab"
                onClick={() => void onUpdatePreferences({ agent: { defaultTodoDomain: "work" } })}
              >
                <span>工作事项</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={preferences.agent?.defaultTodoDomain === "personal"}
                className="vl-segmented-tab"
                onClick={() => void onUpdatePreferences({ agent: { defaultTodoDomain: "personal" } })}
              >
                <span>个人事务</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      {onReopenOnboarding && (
        <section className="vl-settings-section">
          <header>
            <h3>快速上手</h3>
          </header>
          <div className="vl-settings-list">
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">首次使用 3 步引导</div>
                <p>重新打开 AI 引擎、本地工作区与个人脉络基础配置向导</p>
              </div>
              <button type="button" className="vl-modal-pill-btn" onClick={onReopenOnboarding}>
                <Sparkles size={13} />
                <span>打开引导</span>
              </button>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
