import * as Switch from "@radix-ui/react-switch";
import {
  type I18nKey,
  resolveLocalePreference,
  setActiveLocale,
  type LocalePreference,
} from "@veloom/shared/I18n.js";
import { ChevronRight, Globe, Monitor, Moon, Sparkles, Sun } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  getLoomiDisplayName,
  type AppPreferences,
  type AppPreferencesPatch,
  type ThemePreference,
} from "@veloom/shared";
import { formatIpcError } from "../app/ErrorMessages.js";
import { syncDocumentLocale, useT } from "../app/UseLocale.js";
import { formatAcceleratorLabel, isMacPlatform } from "./LoomiShortcut.js";

function isLinuxPlatform(): boolean {
  if (typeof navigator !== "undefined") {
    const uaData = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
    const platform = navigator.platform || uaData?.platform || "";
    if (platform) return /linux|x11/i.test(platform);
    const ua = navigator.userAgent || "";
    if (/linux|x11/i.test(ua)) return true;
    return false;
  }
  return typeof process !== "undefined" && process.platform === "linux";
}

interface SettingsGeneralSectionProps {
  themePreference: ThemePreference;
  onChangeThemePreference: (theme: ThemePreference) => void;
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onReopenOnboarding?: () => void;
}

function buildShortcutCheatsheet(
  loomiName: string,
  loomiShortcutLabel: string,
  mac: boolean,
  t: (key: I18nKey, params?: Record<string, string | number>) => string
) {
  return [
    { label: t("sc.general.scGlobalSearch"), keys: formatAcceleratorLabel("CommandOrControl+K", mac) },
    { label: t("sc.general.scFullText"), keys: formatAcceleratorLabel("CommandOrControl+Shift+F", mac) },
    { label: t("sc.general.scNewChat"), keys: formatAcceleratorLabel("CommandOrControl+N", mac) },
    { label: t("sc.general.scRightPane"), keys: formatAcceleratorLabel("CommandOrControl+\\", mac) },
    { label: t("sc.general.scLoomiPopup", { loomiName }), keys: loomiShortcutLabel },
    { label: t("sc.general.scFindInChat"), keys: formatAcceleratorLabel("CommandOrControl+F", mac) },
    { label: t("sc.general.scOpenSettings"), keys: formatAcceleratorLabel("CommandOrControl+,", mac) },
    { label: t("sc.general.scSwitchNav"), keys: formatAcceleratorLabel("CommandOrControl+1~5", mac) },
  ];
}

export function SettingsGeneralSection({
  themePreference,
  onChangeThemePreference,
  preferences,
  onUpdatePreferences,
  onReopenOnboarding,
}: SettingsGeneralSectionProps) {
  const { t } = useT();
  const mac = isMacPlatform();
  const isLinux = isLinuxPlatform();
  const loomiName = getLoomiDisplayName(preferences.loomiAppearance);
  const loomiShortcutLabel = formatAcceleratorLabel(preferences.globalShortcut, mac);
  const shortcutCheatsheet = buildShortcutCheatsheet(loomiName, loomiShortcutLabel, mac, t);
  const searchShortcut = formatAcceleratorLabel("CommandOrControl+K", mac);
  const newChatShortcut = formatAcceleratorLabel("CommandOrControl+N", mac);
  const settingsShortcut = formatAcceleratorLabel("CommandOrControl+,", mac);
  const cmdEnterLabel = formatAcceleratorLabel("CommandOrControl+Enter", mac);
  const shortcutSummary = preferences.globalShortcut
    ? t("sc.general.scSummaryWithLoomi", {
        search: searchShortcut,
        newChat: newChatShortcut,
        shortcut: loomiShortcutLabel,
        loomiName,
      })
    : t("sc.general.scSummaryDefault", {
        search: searchShortcut,
        newChat: newChatShortcut,
        settings: settingsShortcut,
      });
  const localePreference: LocalePreference = preferences.locale ?? "system";
  const [saveError, setSaveError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const localeSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function applyPreferences(patch: AppPreferencesPatch) {
    setSaveError(null);
    try {
      await onUpdatePreferences(patch);
    } catch (err) {
      if (mountedRef.current) setSaveError(formatIpcError(err, t("error.saveFailed")));
    }
  }

  async function handleChangeLocale(next: LocalePreference) {
    const seq = ++localeSeqRef.current;
    const navLang = typeof navigator !== "undefined" ? navigator.language : "zh-CN";
    const prevResolved = resolveLocalePreference(localePreference, navLang);
    const resolved = resolveLocalePreference(next, navLang);
    setSaveError(null);
    setActiveLocale(resolved);
    syncDocumentLocale(resolved);
    try {
      await onUpdatePreferences({ locale: next });
    } catch (err) {
      if (localeSeqRef.current === seq) {
        setActiveLocale(prevResolved);
        syncDocumentLocale(prevResolved);
        if (mountedRef.current) setSaveError(formatIpcError(err, t("error.saveFailed")));
      }
    }
  }

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>{t("settings.section.general")}</h2>
      </header>
      {saveError && (
        <p className="error-banner" role="alert">
          {saveError}
        </p>
      )}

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
                onClick={() => void handleChangeLocale("system")}
              >
                <Globe size={13} />
                <span>{t("locale.system")}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={localePreference === "zh-CN"}
                className="vl-segmented-tab"
                onClick={() => void handleChangeLocale("zh-CN")}
              >
                <span>{t("locale.zhCN")}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={localePreference === "en-US"}
                className="vl-segmented-tab"
                onClick={() => void handleChangeLocale("en-US")}
              >
                <span>{t("locale.enUS")}</span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row" data-setting-id="general-theme">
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

          <div className="vl-settings-row" data-setting-id="general-font">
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
                  onClick={() => void applyPreferences({ contentFontSize: sz })}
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
                  onClick={() => void applyPreferences({ codeFontSize: sz })}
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
          <div className="vl-settings-row" data-setting-id="general-window">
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
                onClick={() => void applyPreferences({ closeBehavior: "tray" })}
              >
                <span>{t("settings.general.closeTray")}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={preferences.closeBehavior === "quit"}
                className="vl-segmented-tab"
                onClick={() => void applyPreferences({ closeBehavior: "quit" })}
              >
                <span>{t("settings.general.closeQuit")}</span>
              </button>
            </div>
          </div>

          {!isLinux && (
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">{t("settings.general.openAtLogin")}</div>
                <p>{t("settings.general.openAtLoginDesc")}</p>
              </div>
              <Switch.Root
                className="switch-root"
                aria-label={t("settings.general.openAtLogin")}
                checked={preferences.openAtLogin}
                onCheckedChange={(checked) => void applyPreferences({ openAtLogin: checked })}
              >
                <Switch.Thumb className="switch-thumb" />
              </Switch.Root>
            </div>
          )}

          <div className="vl-settings-row" data-setting-id="general-shortcuts">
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
                onClick={() => void applyPreferences({ enterKeyMode: "enter" })}
              >
                <span>Enter</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={preferences.enterKeyMode === "cmd_enter"}
                className="vl-segmented-tab"
                onClick={() => void applyPreferences({ enterKeyMode: "cmd_enter" })}
              >
                <span>{cmdEnterLabel}</span>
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
            <div className="vl-settings-row" data-setting-id="general-onboarding">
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
