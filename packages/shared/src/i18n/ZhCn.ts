import { ZH_COMMON } from "./zh/Common.js";
import { ZH_ONBOARDING } from "./zh/Onboarding.js";
import { ZH_CHAT } from "./zh/Chat.js";
import { ZH_SETTINGS } from "./zh/Settings.js";
import { ZH_LOOMI } from "./zh/Loomi.js";
import { ZH_SPACE } from "./zh/Space.js";
import { ZH_SCHEDULES } from "./zh/Schedules.js";
import { ZH_PLUGINS } from "./zh/Plugins.js";

export const ZH_CN_MESSAGES = {
  ...ZH_COMMON,
  ...ZH_ONBOARDING,
  ...ZH_CHAT,
  ...ZH_SETTINGS,
  ...ZH_LOOMI,
  ...ZH_SPACE,
  ...ZH_SCHEDULES,
  ...ZH_PLUGINS,
} as const;
