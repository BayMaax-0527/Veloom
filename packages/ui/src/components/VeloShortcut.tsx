import { useState, useEffect } from "react";
import { Keyboard } from "lucide-react";
import type { AppPreferences, AppPreferencesPatch } from "@veloom/shared/Types";
import { formatIpcError } from "../app/ErrorMessages.js";

export function formatAcceleratorLabel(accel: string | null | undefined): string {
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

export function VeloShortcut({
  preferences,
  onUpdatePreferences,
  onNotice,
}: {
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onNotice: (message: string | null) => void;
}) {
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
        .then(() => onNotice?.(`已将 Velo 对话快捷键更新为 ${formatAcceleratorLabel(accel)}`))
        .catch((err) => onNotice?.(formatIpcError(err, "快捷键注册失败，可能已被其他应用占用")));
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recordingShortcut, onUpdatePreferences, onNotice]);

  const shortcutPresets = new Set(["Alt+Space", "CommandOrControl+Shift+Space", null]);
  const isCustomShortcut =
    Boolean(preferences.globalShortcut) && !shortcutPresets.has(preferences.globalShortcut ?? null);

  return (
    <div className="vl-settings-row">
      <div>
        <div className="vl-setting-label">Velo 对话小窗</div>
        <p>
          当前 {formatAcceleratorLabel(preferences.globalShortcut)} · 随时与 Velo 对话或记一条，保留当前页面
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
        <div className="vl-segmented" role="tablist" aria-label="Velo 对话小窗快捷键">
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
  );
}
