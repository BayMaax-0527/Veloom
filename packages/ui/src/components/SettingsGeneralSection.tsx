import * as Switch from "@radix-ui/react-switch";
import {
  resolveLocalePreference,
  setActiveLocale,
  type LocalePreference,
  type VeloomLocale,
} from "@veloom/shared/I18n.js";
import { ChevronRight, Globe, Monitor, Moon, Sparkles, Sun } from "lucide-react";
import {
  getLoomiDisplayName,
  type AppPreferences,
  type AppPreferencesPatch,
  type ThemePreference,
} from "../../../shared/src/Types.js";
import { syncDocumentLocale, useT } from "../app/UseLocale.js";
import { formatAcceleratorLabel } from "./LoomiShortcut.js";

interface SettingsGeneralSectionProps {
  themePreference: ThemePreference;
  onChangeThemePreference: (theme: ThemePreference) => void;
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onReopenOnboarding?: () => void;
}

function buildShortcutCheatsheet(loomiName: string, loomiShortcutLabel: string, locale: VeloomLocale) {
  if (locale === "en-US") {
    return [
      { label: "Global search & commands", keys: "⌘K" },
      { label: "Full-text project file search", keys: "⌘⇧F" },
      { label: "New chat", keys: "⌘N" },
      { label: "Toggle right workbench", keys: "⌘\\" },
      { label: `${loomiName} quick popup`, keys: loomiShortcutLabel },
      { label: "Find in chat / timeline", keys: "⌘F" },
      { label: "Open Settings", keys: "⌘," },
      { label: "Switch primary navigation", keys: "⌘1~5" },
    ];
  }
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
  const { locale, t } = useT();
  const loomiName = getLoomiDisplayName(preferences.loomiAppearance);
  const loomiShortcutLabel = formatAcceleratorLabel(preferences.globalShortcut);
  const shortcutCheatsheet = buildShortcutCheatsheet(loomiName, loomiShortcutLabel, locale);
  const shortcutSummary =
    locale === "en-US"
      ? preferences.globalShortcut
        ? `⌘K Search · ⌘N New Chat · ${loomiShortcutLabel} ${loomiName}`
        : "⌘K Search · ⌘N New Chat · ⌘, Settings"
      : preferences.globalShortcut
        ? `⌘K 搜索 · ⌘N 新对话 · ${loomiShortcutLabel} 呼出 ${loomiName}`
        : "⌘K 搜索 · ⌘N 新对话 · ⌘, 设置";
  const localePreference: LocalePreference = preferences.locale ?? "system";

  function handleChangeLocale(next: LocalePreference) {
    const resolved = resolveLocalePreference(
      next,
      typeof navigator !== "undefined" ? navigator.language : "zh-CN"
    );
    setActiveLocale(resolved);
    syncDocumentLocale(resolved);
    void onUpdatePreferences({ locale: next });
  }

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>{t("settings.section.general")}</h2>
      </header>

      <section className="vl-settings-section">
        <header>
          <h3>{t("settings.general.appearanceGroup")}</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row" data-setting-id="general-locale">
            <div>
              <div className="vl-setting-label">{t("locale.label")}</div>
              <p>{t("locale.description")}</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label={t("locale.label")}>
              <button
                type="button"
                role="tab"
                aria-selected={localePreference === "system"}
                className="vl-segmented-tab"
                onClick={() => handleChangeLocale("system")}
              >
                <Globe size={13} />
                <span>{t("locale.system")}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={localePreference === "zh-CN"}
                className="vl-segmented-tab"
                onClick={() => handleChangeLocale("zh-CN")}
              >
                <span>{t("locale.zhCN")}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={localePreference === "en-US"}
                className="vl-segmented-tab"
                onClick={() => handleChangeLocale("en-US")}
              >
                <span>{t("locale.enUS")}</span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.general.themeLabel")}</div>
            </div>
            <div className="vl-segmented" role="tablist" aria-label={t("settings.general.themeLabel")}>
              <button
                type="button"
                role="tab"
                aria-selected={themePreference === "light"}
                className="vl-segmented-tab"
                onClick={() => onChangeThemePreference("light")}
              >
                <Sun size={13} />
                <span>{t("common.light")}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={themePreference === "dark"}
                className="vl-segmented-tab"
                onClick={() => onChangeThemePreference("dark")}
              >
                <Moon size={13} />
                <span>{t("common.dark")}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={themePreference === "system"}
                className="vl-segmented-tab"
                onClick={() => onChangeThemePreference("system")}
              >
                <Monitor size={13} />
                <span>{t("common.system")}</span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.general.contentFont")}</div>
              <p>{t("settings.general.contentFontDesc")}</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label={t("settings.general.contentFont")}>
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
              <div className="vl-setting-label">{t("settings.general.codeFont")}</div>
              <p>{t("settings.general.codeFontDesc")}</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label={t("settings.general.codeFont")}>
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
          <h3>{t("settings.general.windowGroup")}</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.general.closeBehavior")}</div>
              <p>
                {preferences.closeBehavior === "tray"
                  ? t("settings.general.closeTrayDesc")
                  : t("settings.general.closeQuitDesc", { loomiName })}
              </p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label={t("settings.general.closeBehavior")}>
              <button
                type="button"
                role="tab"
                aria-selected={preferences.closeBehavior === "tray"}
                className="vl-segmented-tab"
                onClick={() => void onUpdatePreferences({ closeBehavior: "tray" })}
              >
                <span>{t("settings.general.closeTray")}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={preferences.closeBehavior === "quit"}
                className="vl-segmented-tab"
                onClick={() => void onUpdatePreferences({ closeBehavior: "quit" })}
              >
                <span>{t("settings.general.closeQuit")}</span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.general.openAtLogin")}</div>
              <p>{t("settings.general.openAtLoginDesc")}</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label={t("settings.general.openAtLogin")}
              checked={preferences.openAtLogin}
              onCheckedChange={(checked) => void onUpdatePreferences({ openAtLogin: checked })}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.general.enterKey")}</div>
              <p>
                {preferences.enterKeyMode === "cmd_enter"
                  ? t("settings.general.enterModeCmd")
                  : t("settings.general.enterModeEnter")}
              </p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label={t("settings.general.enterKey")}>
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
          <h3>{t("settings.general.shortcutsGroup")}</h3>
        </header>
        <div className="vl-settings-list">
          <details className="vl-settings-disclosure">
            <summary>
              <div className="vl-disclosure-summary-copy">
                <span className="vl-setting-label">{t("settings.general.allShortcuts")}</span>
                <span className="vl-disclosure-summary-sub">{shortcutSummary}</span>
              </div>
              <span className="pill-tag">
                {t("settings.general.shortcutsCount", { count: shortcutCheatsheet.length })}
              </span>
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
                <div className="vl-setting-label">{t("settings.general.onboardingTitle")}</div>
                <p>{t("settings.general.onboardingDesc", { loomiName })}</p>
              </div>
              <button type="button" className="vl-modal-pill-btn" onClick={onReopenOnboarding}>
                <Sparkles size={13} />
                <span>{t("settings.general.reopenOnboarding")}</span>
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
