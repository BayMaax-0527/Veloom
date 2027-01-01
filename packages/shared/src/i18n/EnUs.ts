import type { ZH_CN_MESSAGES } from "./ZhCn.js";
import { EN_COMMON } from "./en/Common.js";
import { EN_ONBOARDING } from "./en/Onboarding.js";
import { EN_CHAT } from "./en/Chat.js";
import { EN_SETTINGS } from "./en/Settings.js";
import { EN_LOOMI } from "./en/Loomi.js";
import { EN_PLUGINS } from "./en/Plugins.js";
import { EN_APP_HOOKS } from "./en/AppHooks.js";
import { EN_CHAT_MESSAGING } from "./en/ChatMessaging.js";
import { EN_CHAT_CONTROLS } from "./en/ChatControls.js";
import { EN_SETTINGS_CORE } from "./en/SettingsCore.js";
import { EN_SETTINGS_PROVIDERS } from "./en/SettingsProviders.js";
import { EN_PLUGINS_CONNECTORS } from "./en/PluginsConnectors.js";
import { EN_LOOMI_CORE } from "./en/LoomiCore.js";
import { EN_LOOMI_TODO } from "./en/LoomiTodo.js";
import { EN_DELIVERY_RIGHT } from "./en/DeliveryRight.js";
import { EN_SPACE } from "./en/Space.js";
import { EN_MARKDOWN_RICH } from "./en/MarkdownRich.js";
import { EN_MINDMAP_SURFACE_CHARTS } from "./en/MindmapSurfaceCharts.js";
import { EN_SCHEDULES } from "./en/Schedules.js";
import { EN_DESKTOP_RUNTIME } from "./en/DesktopRuntime.js";
import { EN_AGENT_WORKFLOW } from "./en/AgentWorkflow.js";
import { EN_AGENT_POWER_TOOLS } from "./en/AgentPowerTools.js";
import { EN_AGENT_COLLAB } from "./en/AgentCollab.js";

type ExtractPlaceholders<S extends string> = S extends `${string}{${infer Param}}${infer Rest}`
  ? Param | ExtractPlaceholders<Rest>
  : never;

type AssertPlaceholderParity<
  Base extends Record<string, string>,
  Target extends Record<keyof Base, string>,
> = {
  [K in keyof Base]: [ExtractPlaceholders<Base[K]>] extends [ExtractPlaceholders<Target[K]>]
    ? [ExtractPlaceholders<Target[K]>] extends [ExtractPlaceholders<Base[K]>]
      ? Target[K]
      : { error: "Extra placeholder in en-US"; key: K }
    : { error: "Missing placeholder in en-US"; key: K };
};

export const EN_US_MESSAGES = {
  ...EN_COMMON,
  ...EN_ONBOARDING,
  ...EN_CHAT,
  ...EN_SETTINGS,
  ...EN_LOOMI,
  ...EN_PLUGINS,
  ...EN_APP_HOOKS,
  ...EN_CHAT_MESSAGING,
  ...EN_CHAT_CONTROLS,
  ...EN_SETTINGS_CORE,
  ...EN_SETTINGS_PROVIDERS,
  ...EN_PLUGINS_CONNECTORS,
  ...EN_LOOMI_CORE,
  ...EN_LOOMI_TODO,
  ...EN_DELIVERY_RIGHT,
  ...EN_SPACE,
  ...EN_MARKDOWN_RICH,
  ...EN_MINDMAP_SURFACE_CHARTS,
  ...EN_SCHEDULES,
  ...EN_DESKTOP_RUNTIME,
  ...EN_AGENT_WORKFLOW,
  ...EN_AGENT_POWER_TOOLS,
  ...EN_AGENT_COLLAB,
  "lc.card.dismissedToast": "Card dismissed",
  "lc.card.routeSimilarToDigest": "Route similar updates to digest",
  "lc.card.routedSimilarToDigest": "Similar updates routed to digest",
  "lc.card.routeSimilarFailed": "Could not route similar updates to digest. Please try again.",
  "lc.card.recommended": "Recommended",
  "lc.prod.cellsUpdate": "{source} row {row} cells updated",
  "lc.prod.rowAppend": "{source} append row {row}",
  "lc.prod.rowUpdatedShort": "Row {row} updated",
  "lc.prod.rowAppendedShort": "Append row {row}",
  "dr.editor.publicEvidenceSource": "Verified public source",
  "dr.work.optionPros": "Pros: {text}",
  "dr.work.optionRisk": "Risk: {text}",
  "dr.work.adviceUnknowns": "Open questions / unknowns",
  "lc.supplement.singleReadHint": "Single-read verification · No memory retained",
  "lc.supplement.approveRead": "Allow single read",
  "lc.supplement.declineRead": "Decline",
  "lc.supplement.declineOffer": "Decline request",
  "lc.supplement.approvedToast": "Single-read verification allowed",
  "lc.supplement.declinedToast": "Verification request declined",
  "lc.supplement.actionFailedToast": "Could not complete verification action. Please try again.",
  "lc.supplement.pendingCount": "{count} file(s) pending verification",
} as const;

type VerifyNoExtraEnUsKeys =
  Exclude<keyof typeof EN_US_MESSAGES, keyof typeof ZH_CN_MESSAGES> extends never ? true : never;
const _verifyEnUsParity: AssertPlaceholderParity<typeof ZH_CN_MESSAGES, typeof EN_US_MESSAGES> =
  EN_US_MESSAGES;
const _verifyNoExtraEnUsKeys: VerifyNoExtraEnUsKeys = true;
void _verifyEnUsParity;
void _verifyNoExtraEnUsKeys;
