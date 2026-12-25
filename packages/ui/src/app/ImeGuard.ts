import type React from "react";

export type KeyboardLikeEvent =
  | KeyboardEvent
  | React.KeyboardEvent<Element>
  | {
      isComposing?: boolean;
      keyCode?: number;
      which?: number;
      key?: string;
      nativeEvent?: {
        isComposing?: boolean;
        keyCode?: number;
        which?: number;
        key?: string;
      };
    };

/**
 * Detect active CJK / IME composition across Chromium, Electron, WebKit/macOS, and DOM test runners.
 * macOS WebKit/Electron frequently reports keyCode/which === 229 or key === "Process" on the
 * confirming Enter/Escape keydown after nativeEvent.isComposing has already flipped to false.
 */
export function isImeComposing(event: KeyboardLikeEvent | null | undefined): boolean {
  if (!event) return false;
  const native = "nativeEvent" in event ? event.nativeEvent : undefined;
  if (native?.isComposing) return true;
  if ("isComposing" in event && Boolean(event.isComposing)) return true;
  if (native?.keyCode === 229 || native?.which === 229) return true;
  if (event.keyCode === 229 || event.which === 229) return true;
  if (native?.key === "Process" || event.key === "Process") return true;
  return false;
}
