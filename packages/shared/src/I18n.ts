import { EN_US_MESSAGES } from "./i18n/EnUs.js";
import { ZH_CN_MESSAGES } from "./i18n/ZhCn.js";
import {
  extractI18nPlaceholders,
  formatLocaleDateTime,
  formatLocaleNumber,
  formatLocalePlural,
  formatSessionTitle,
  getActiveLocale,
  isSupportedLocalePreference,
  isSupportedVeloomLocale,
  type LocalePreference,
  registerI18nMessages,
  resolveLocalePreference,
  setActiveLocale,
  subscribeLocale,
  translateKey,
  type VeloomLocale,
} from "./I18nRuntime.js";

registerI18nMessages("zh-CN", ZH_CN_MESSAGES);
registerI18nMessages("en-US", EN_US_MESSAGES);

export type { LocalePreference, VeloomLocale };
export {
  extractI18nPlaceholders,
  formatLocaleDateTime,
  formatLocaleNumber,
  formatLocalePlural,
  formatSessionTitle,
  getActiveLocale,
  isSupportedLocalePreference,
  isSupportedVeloomLocale,
  resolveLocalePreference,
  setActiveLocale,
  subscribeLocale,
};

export const VELOOM_MESSAGES = {
  "zh-CN": ZH_CN_MESSAGES,
  "en-US": EN_US_MESSAGES,
} as const;

export type I18nKey = keyof typeof ZH_CN_MESSAGES;

export function t(
  key: I18nKey,
  params?: Record<string, string | number>,
  localeOverride?: VeloomLocale
): string {
  return translateKey(key, params, localeOverride);
}
