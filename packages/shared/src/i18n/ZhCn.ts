import { ZH_COMMON } from "./zh/Common.js";
import { ZH_ONBOARDING } from "./zh/Onboarding.js";
import { ZH_CHAT } from "./zh/Chat.js";
import { ZH_SETTINGS } from "./zh/Settings.js";
import { ZH_LOOMI } from "./zh/Loomi.js";
import { ZH_PLUGINS } from "./zh/Plugins.js";
import { ZH_APP_HOOKS } from "./zh/AppHooks.js";
import { ZH_CHAT_MESSAGING } from "./zh/ChatMessaging.js";
import { ZH_CHAT_CONTROLS } from "./zh/ChatControls.js";
import { ZH_SETTINGS_CORE } from "./zh/SettingsCore.js";
import { ZH_SETTINGS_PROVIDERS } from "./zh/SettingsProviders.js";
import { ZH_PLUGINS_CONNECTORS } from "./zh/PluginsConnectors.js";
import { ZH_LOOMI_CORE } from "./zh/LoomiCore.js";
import { ZH_LOOMI_TODO } from "./zh/LoomiTodo.js";
import { ZH_DELIVERY_RIGHT } from "./zh/DeliveryRight.js";
import { ZH_SPACE } from "./zh/Space.js";
import { ZH_MARKDOWN_RICH } from "./zh/MarkdownRich.js";
import { ZH_MINDMAP_SURFACE_CHARTS } from "./zh/MindmapSurfaceCharts.js";
import { ZH_SCHEDULES } from "./zh/Schedules.js";
import { ZH_DESKTOP_RUNTIME } from "./zh/DesktopRuntime.js";
import { ZH_AGENT_WORKFLOW } from "./zh/AgentWorkflow.js";
import { ZH_AGENT_POWER_TOOLS } from "./zh/AgentPowerTools.js";
import { ZH_AGENT_COLLAB } from "./zh/AgentCollab.js";

export const ZH_CN_MESSAGES = {
  ...ZH_COMMON,
  ...ZH_ONBOARDING,
  ...ZH_CHAT,
  ...ZH_SETTINGS,
  ...ZH_LOOMI,
  ...ZH_PLUGINS,
  ...ZH_APP_HOOKS,
  ...ZH_CHAT_MESSAGING,
  ...ZH_CHAT_CONTROLS,
  ...ZH_SETTINGS_CORE,
  ...ZH_SETTINGS_PROVIDERS,
  ...ZH_PLUGINS_CONNECTORS,
  ...ZH_LOOMI_CORE,
  ...ZH_LOOMI_TODO,
  ...ZH_DELIVERY_RIGHT,
  ...ZH_SPACE,
  ...ZH_MARKDOWN_RICH,
  ...ZH_MINDMAP_SURFACE_CHARTS,
  ...ZH_SCHEDULES,
  ...ZH_DESKTOP_RUNTIME,
  ...ZH_AGENT_WORKFLOW,
  ...ZH_AGENT_POWER_TOOLS,
  ...ZH_AGENT_COLLAB,
  "lc.card.dismissedToast": "已忽略当前卡片",
  "lc.card.routeSimilarToDigest": "此类动态改为汇总提醒",
  "lc.card.routedSimilarToDigest": "已将此类动态改为汇总提醒",
  "lc.card.routeSimilarFailed": "未能将此类动态改为汇总提醒，请稍后重试",
  "lc.card.recommended": "推荐",
  "lc.prod.cellsUpdate": "{source} 第 {row} 行单元格更新",
  "lc.prod.rowAppend": "{source} 追加第 {row} 行明细",
  "lc.prod.rowUpdatedShort": "第 {row} 行更新",
  "lc.prod.rowAppendedShort": "追加第 {row} 行",
  "dr.editor.publicEvidenceSource": "公开核实出处",
  "dr.work.optionPros": "优势：{text}",
  "dr.work.optionRisk": "风险：{text}",
  "dr.work.adviceUnknowns": "待核实 / 不确定项",
  "lc.supplement.singleReadHint": "单次只读核实 · 不留记忆",
  "lc.supplement.approveRead": "允许单次读取",
  "lc.supplement.declineRead": "拒绝",
  "lc.supplement.declineOffer": "拒绝本次补查",
  "lc.supplement.approvedToast": "已允许单次只读补查",
  "lc.supplement.declinedToast": "已拒绝该补查申请",
  "lc.supplement.actionFailedToast": "补查操作未能完成，请稍后重试",
  "lc.supplement.pendingCount": "待核实 {count} 份文件",
} as const;
