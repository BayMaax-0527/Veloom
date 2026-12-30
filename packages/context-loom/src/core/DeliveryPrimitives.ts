import {
  applyHunksPatch as loomerApplyHunksPatch,
  applyPatch as loomerApplyPatch,
  applyTolerantTextHunks as loomerApplyTolerantTextHunks,
  checkDeliveryAccess as loomerCheckDeliveryAccess,
  checkWindow as loomerCheckWindow,
  type FileTarget,
  fileTarget as loomerFileTarget,
  normalizeAndValidateCc as loomerNormalizeAndValidateCc,
  type TextPatchHunk,
  type TolerantTextPatchOptions,
  type WindowSpec,
} from "@loomer/core/delivery";
import type { Authorization } from "./Contracts.js";

export {
  type CalendarWriteTarget,
  calendarEventOutputHash,
  canonicalCalendarTimezone,
  type DeliveryCommand,
  type DeliveryMaterial,
  type DeliveryOutcome,
  type DeliveryResult,
  deliveryBatch,
  deliveryIssue,
  deliverySelection,
  type FileTarget,
  formatTextHunksPreview,
  hiddenDeliveryChars,
  type MailTarget,
  mailbox,
  mailOutput,
  maxWindow,
  type PluginDispatchTarget,
  receiptCutoff,
  type SourceCheck,
  type StandaloneMailTarget,
  safeLine,
  type TextPatchHunk,
  ticketId,
  timeWindow,
  type Verification,
  type WindowSpec,
} from "@loomer/core/delivery";

export function applyTolerantTextHunks(
  text: string,
  hunks: readonly TextPatchHunk[],
  options?: TolerantTextPatchOptions
): string {
  return loomerApplyTolerantTextHunks(text, hunks, { locale: "zh-CN", ...options });
}

export function checkDeliveryAccess(auth: Authorization, sources: string[]): void {
  loomerCheckDeliveryAccess(auth, sources, { locale: "zh-CN" });
}

export function checkWindow(window: WindowSpec, now: number): void {
  loomerCheckWindow(window, now, "zh-CN");
}

export function fileTarget(body: string, allowContentUpdate = false): FileTarget {
  return loomerFileTarget(body, allowContentUpdate, "zh-CN");
}

export function applyPatch(text: string, patch: FileTarget): string {
  return loomerApplyPatch(text, patch, "zh-CN");
}

export function applyHunksPatch(text: string, hunks: readonly TextPatchHunk[]): string {
  return loomerApplyHunksPatch(text, hunks, "zh-CN");
}

export function normalizeAndValidateCc(
  rawCc: readonly string[],
  opts?: { from?: string; to?: readonly string[]; normalize?: (addr: string) => string }
): string[] {
  return loomerNormalizeAndValidateCc(rawCc, { ...opts, locale: "zh-CN" });
}
