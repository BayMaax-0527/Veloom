import * as Switch from "@radix-ui/react-switch";
import { ChevronRight, Monitor, Moon, Sparkles, Sun } from "lucide-react";
import {
  getLoomiDisplayName,
  type AppPreferences,
  type AppPreferencesPatch,
  type ThemePreference,
} from "../../../shared/src/Types.js";
import { formatAcceleratorLabel } from "./LoomiShortcut.js";

interface SettingsGeneralSectionProps {
  themePreference: ThemePreference;
  onChangeThemePreference: (theme: ThemePreference) => void;
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onReopenOnboarding?: () => void;
}

function buildShortcutCheatsheet(loomiName: string, loomiShortcutLabel: string) {
  return [
    { label: "全局搜索与命令", keys: "⌘K" },
    { label: "项目文件全文搜索", keys: "⌘⇧F" },
    { label: "新建对话", keys: "⌘N" },
    { label: "切换右侧工作台", keys: "⌘\\" },
    { label: `${loomiName} 对话小窗`, keys: loomiShortcutLabel },
    { label: "对话内搜索", keys: "⌘F" },
    { label: "打开应用设置", keys: "⌘," },
    { label: "主导航快速切换", keys: "⌘1~5" },
  ];
}

export function SettingsGeneralSection({
  themePreference,
  onChangeThemePreference,
  preferences,
  onUpdatePreferences,
  onReopenOnboarding,
}: SettingsGeneralSectionProps) {
  const loomiName = getLoomiDisplayName(preferences.loomiAppearance);
  const loomiShortcutLabel = formatAcceleratorLabel(preferences.globalShortcut);
  const shortcutCheatsheet = buildShortcutCheatsheet(loomiName, loomiShortcutLabel);
  const shortcutSummary = preferences.globalShortcut
    ? `⌘K 搜索 · ⌘N 新对话 · ${loomiShortcutLabel} 呼出 ${loomiName}`
    : "⌘K 搜索 · ⌘N 新对话 · ⌘, 设置";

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
          <h3>窗口与交互</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">关闭主窗口时</div>
              <p>
                {preferences.closeBehavior === "tray"
                  ? "最小化到菜单栏后，定时任务和进行中的更新可继续运行"
                  : `关闭主窗口时直接退出 Veloom（${loomiName} 独立后台可在「${loomiName}」页单独控制）`}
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
              <p>登录系统后在后台静默就绪，确保定时任务与提醒按时触发</p>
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

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">发送消息快捷键</div>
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
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>快捷键与上手</h3>
        </header>
        <div className="vl-settings-list">
          <details className="vl-settings-disclosure">
            <summary>
              <div className="vl-disclosure-summary-copy">
                <span className="vl-setting-label">全部键盘快捷键</span>
                <span className="vl-disclosure-summary-sub">{shortcutSummary}</span>
              </div>
              <span className="pill-tag">{shortcutCheatsheet.length} 项</span>
              <ChevronRight size={14} />
            </summary>
            <div className="vl-shortcut-grid">
              {shortcutCheatsheet.map((item) => (
                <div className="vl-shortcut-item" key={item.label}>
                  <span>{item.label}</span>
                  <kbd>{item.keys}</kbd>
                </div>
              ))}
            </div>
          </details>

          {onReopenOnboarding && (
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">欢迎引导向导</div>
                <p>重新体验引擎接入、工作区偏好与 {loomiName} 形象挑选</p>
              </div>
              <button type="button" className="vl-modal-pill-btn" onClick={onReopenOnboarding}>
                <Sparkles size={13} />
                <span>打开引导</span>
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
