import { useState, useEffect } from "react";
import { t as translate } from "@veloom/shared/I18n.js";
import { Keyboard } from "lucide-react";
import type { AppPreferences, AppPreferencesPatch } from "@veloom/shared/Types";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";

export function formatAcceleratorLabel(accel: string | null | undefined): string {
  if (!accel) return translate("loomi.shortcut.off");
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
  if (event.metaKey && event.ctrlKey) {
    mods.push("Command", "Control");
  } else if (event.metaKey) {
    mods.push("CommandOrControl");
  } else if (event.ctrlKey) {
    mods.push("Control");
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
        .then(() => onNotice?.(t("loomi.shortcut.updated", { shortcut: formatAcceleratorLabel(accel) })))
        .catch((err) => onNotice?.(formatIpcError(err, t("loomi.shortcut.registerFailed"))));
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recordingShortcut, onUpdatePreferences, onNotice, t]);

  const shortcutPresets = new Set(["Alt+Space", "CommandOrControl+Shift+Space", null]);
  const isCustomShortcut =
    Boolean(preferences.globalShortcut) && !shortcutPresets.has(preferences.globalShortcut ?? null);

  return (
    <div className="vl-settings-row">
      <div>
        <div className="vl-setting-label">{t("loomi.shortcut.title")}</div>
        <p>{t("loomi.shortcut.desc")}</p>
      </div>
      <div className="vl-loomi-shortcut-controls">
        <div className="vl-segmented" role="tablist" aria-label={t("loomi.shortcut.aria")}>
          {[
            { label: "⌥Space", value: "Alt+Space", mono: true },
            { label: "⌘⇧Space", value: "CommandOrControl+Shift+Space", mono: true },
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
                ? formatAcceleratorLabel(preferences.globalShortcut)
                : t("loomi.shortcut.record")}
          </span>
        </button>
      </div>
    </div>
  );
}
