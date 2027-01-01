import { useState, useEffect } from "react";
import { t as translate } from "@veloom/shared/I18n.js";
import { Keyboard } from "lucide-react";
import type { AppPreferences, AppPreferencesPatch } from "@veloom/shared/Types";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";

export function isMacPlatform(): boolean {
  if (typeof navigator !== "undefined") {
    const uaData = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
    const platform = navigator.platform || uaData?.platform || "";
    if (platform) return /mac|darwin/i.test(platform);
    const ua = navigator.userAgent || "";
    if (/mac|darwin/i.test(ua)) return true;
    if (/win|linux|x11|cros/i.test(ua)) return false;
  }
  if (typeof process !== "undefined" && typeof process.platform === "string") {
    return process.platform === "darwin";
  }
  return true;
}

export function formatAcceleratorLabel(
  accel: string | null | undefined,
  mac: boolean = isMacPlatform()
): string {
  if (!accel) return translate("loomi.shortcut.off");
  const parts = accel.split("+").filter(Boolean);
  if (mac) {
    return parts
      .map((part) => {
        switch (part) {
          case "CommandOrControl":
          case "CmdOrCtrl":
          case "Command":
          case "Cmd":
          case "Meta":
          case "Super":
            return "⌘";
          case "Control":
          case "Ctrl":
            return "⌃";
          case "Alt":
          case "Option":
            return "⌥";
          case "Shift":
            return "⇧";
          default:
            return part;
        }
      })
      .join("");
  }
  return parts
    .map((part) => {
      switch (part) {
        case "CommandOrControl":
        case "CmdOrCtrl":
        case "Control":
        case "Ctrl":
          return "Ctrl";
        case "Command":
        case "Cmd":
        case "Meta":
        case "Super":
          return "Super";
        case "Alt":
        case "Option":
          return "Alt";
        case "Shift":
          return "Shift";
        default:
          return part;
      }
    })
    .join("+");
}

export function eventToElectronAccelerator(
  event: KeyboardEvent,
  mac: boolean = isMacPlatform()
): string | null {
  const mods: string[] = [];
  if (event.metaKey && event.ctrlKey) {
    mods.push(mac ? "Command" : "Super", "Control");
  } else if (mac ? event.metaKey : event.ctrlKey) {
    mods.push("CommandOrControl");
  } else if (mac ? event.ctrlKey : event.metaKey) {
    mods.push(mac ? "Control" : "Super");
  }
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

export function LoomiShortcut({
  preferences,
  onUpdatePreferences,
  onNotice,
}: {
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onNotice?: (message: string | null) => void;
}) {
  const { t } = useT();
  const mac = isMacPlatform();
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
      const accel = eventToElectronAccelerator(event, mac);
      if (!accel) return;
      setRecordingShortcut(false);
      void onUpdatePreferences({ globalShortcut: accel })
        .then(() => onNotice?.(t("loomi.shortcut.updated", { shortcut: formatAcceleratorLabel(accel, mac) })))
        .catch((err) => onNotice?.(formatIpcError(err, t("loomi.shortcut.registerFailed"))));
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recordingShortcut, onUpdatePreferences, onNotice, t, mac]);

  const shortcutPresets = new Set(["Alt+Space", "CommandOrControl+Shift+Space", null]);
  const isCustomShortcut =
    Boolean(preferences.globalShortcut) && !shortcutPresets.has(preferences.globalShortcut ?? null);

  return (
    <div className="vl-settings-row" data-setting-id="loomi-shortcut">
      <div>
        <div className="vl-setting-label">{t("loomi.shortcut.title")}</div>
        <p>{t("loomi.shortcut.desc")}</p>
      </div>
      <div className="vl-loomi-shortcut-controls">
        <div className="vl-segmented" role="tablist" aria-label={t("loomi.shortcut.aria")}>
          {[
            { label: formatAcceleratorLabel("Alt+Space", mac), value: "Alt+Space", mono: true },
            {
              label: formatAcceleratorLabel("CommandOrControl+Shift+Space", mac),
              value: "CommandOrControl+Shift+Space",
              mono: true,
            },
            { label: t("loomi.shortcut.offShort"), value: null, mono: false },
          ].map((opt) => (
            <button
              key={opt.value ?? "off"}
              type="button"
              role="tab"
              aria-selected={!recordingShortcut && (preferences.globalShortcut ?? null) === opt.value}
              className={`vl-segmented-tab${opt.mono ? " is-mono" : ""}`}
              onClick={() => {
                setRecordingShortcut(false);
                void onUpdatePreferences({ globalShortcut: opt.value })
                  .then(() => onNotice?.(null))
                  .catch((err) => onNotice?.(formatIpcError(err, t("loomi.shortcut.setFailed"))));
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
              ? t("loomi.shortcut.pressKeys")
              : isCustomShortcut
                ? formatAcceleratorLabel(preferences.globalShortcut, mac)
                : t("loomi.shortcut.record")}
          </span>
        </button>
      </div>
    </div>
  );
}
