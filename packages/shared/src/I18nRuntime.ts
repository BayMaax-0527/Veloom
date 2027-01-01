import { EN_COMMON } from "./i18n/en/Common.js";
import { EN_DESKTOP_RUNTIME } from "./i18n/en/DesktopRuntime.js";
import { ZH_COMMON } from "./i18n/zh/Common.js";
import { ZH_DESKTOP_RUNTIME } from "./i18n/zh/DesktopRuntime.js";

export type VeloomLocale = "zh-CN" | "en-US";
export type LocalePreference = "system" | VeloomLocale;

const ZH_RUNTIME_MESSAGES = {
  ...ZH_COMMON,
  ...ZH_DESKTOP_RUNTIME,
} as const;

const EN_RUNTIME_MESSAGES = {
  ...EN_COMMON,
  ...EN_DESKTOP_RUNTIME,
} as const;

export type RuntimeI18nKey = keyof typeof ZH_RUNTIME_MESSAGES;

const dynamicCatalogs: Record<VeloomLocale, Record<string, string>> = {
  "zh-CN": { ...ZH_RUNTIME_MESSAGES },
  "en-US": { ...EN_RUNTIME_MESSAGES },
};

export function registerI18nMessages(locale: VeloomLocale, messages: Record<string, string>): void {
  Object.assign(dynamicCatalogs[locale], messages);
}

type LocaleListener = (locale: VeloomLocale) => void;

let activeLocale: VeloomLocale = "zh-CN";
const localeListeners = new Set<LocaleListener>();

export function isSupportedVeloomLocale(raw: unknown): raw is VeloomLocale {
  return raw === "zh-CN" || raw === "en-US";
}

export function isSupportedLocalePreference(raw: unknown): raw is LocalePreference {
  return raw === "system" || isSupportedVeloomLocale(raw);
}

/**
 * Resolves a stored locale preference against the host OS/browser locale.
 * - Explicit "zh-CN" or "en-US" always wins.
 * - Legacy configs that predate the `locale` field keep existing Chinese display ("zh-CN").
 * - Fresh installs default to "system", mapping `zh*` to "zh-CN" and other locales to "en-US".
 */
export function resolveLocalePreference(
  preference: LocalePreference | undefined | null,
  systemLocale: string | undefined | null,
  isLegacyConfig = false
): VeloomLocale {
  if (preference === "zh-CN" || preference === "en-US") return preference;
  if (!preference && isLegacyConfig) return "zh-CN";
  const normalized = (systemLocale ?? "").trim().toLowerCase();
  if (!normalized || normalized === "zh" || normalized.startsWith("zh-") || normalized.startsWith("zh_")) {
    return "zh-CN";
  }
  return "en-US";
}

export function getActiveLocale(): VeloomLocale {
  return activeLocale;
}

export function setActiveLocale(next: VeloomLocale): void {
  if (!isSupportedVeloomLocale(next) || next === activeLocale) return;
  activeLocale = next;
  for (const listener of localeListeners) {
    listener(activeLocale);
  }
}

export function subscribeLocale(listener: LocaleListener): () => void {
  localeListeners.add(listener);
  return () => {
    localeListeners.delete(listener);
  };
}

export function extractI18nPlaceholders(template: string): string[] {
  const found = new Set<string>();
  const pattern = /\{([a-zA-Z0-9_]+)\}/g;
  let match: RegExpExecArray | null = pattern.exec(template);
  while (match !== null) {
    if (match[1]) found.add(match[1]);
    match = pattern.exec(template);
  }
  return [...found].sort();
}

export function translateKey(
  key: string,
  params?: Record<string, string | number>,
  localeOverride?: VeloomLocale
): string {
  const locale = localeOverride ?? activeLocale;
  const table = dynamicCatalogs[locale] ?? dynamicCatalogs["zh-CN"];
  const template: string = table[key] ?? dynamicCatalogs["zh-CN"][key] ?? key;
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, paramKey: string) =>
    Object.hasOwn(params, paramKey) ? String(params[paramKey]) : match
  );
}

export function t(
  key: RuntimeI18nKey,
  params?: Record<string, string | number>,
  localeOverride?: VeloomLocale
): string {
  return translateKey(key, params, localeOverride);
}

export function formatLocaleDateTime(
  value: Date | number,
  options?: Intl.DateTimeFormatOptions,
  localeOverride?: VeloomLocale
): string {
  const locale = localeOverride ?? activeLocale;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(locale, options).format(date);
  } catch {
    return date.toISOString();
  }
}

export function formatLocaleNumber(
  value: number,
  options?: Intl.NumberFormatOptions,
  localeOverride?: VeloomLocale
): string {
  const locale = localeOverride ?? activeLocale;
  if (!Number.isFinite(value)) return String(value);
  try {
    return new Intl.NumberFormat(locale, options).format(value);
  } catch {
    return String(value);
  }
}

export function formatLocalePlural(
  count: number,
  forms: { zh: string; one: string; other: string },
  localeOverride?: VeloomLocale
): string {
  const locale = localeOverride ?? activeLocale;
  const formattedCount = formatLocaleNumber(count, undefined, locale);
  const template = locale === "zh-CN" ? forms.zh : count === 1 ? forms.one : forms.other;
  return template.replaceAll("{count}", formattedCount);
}

/**
 * Formats a persisted session title for display, localizing the legacy stored
 * default title ("新对话") into the active locale without mutating SQLite rows.
 */
export function formatSessionTitle(title: string | null | undefined, localeOverride?: VeloomLocale): string {
  const trimmed = (title ?? "").trim();
  if (!trimmed || trimmed === "新对话") {
    return t("titlebar.newChat", undefined, localeOverride);
  }
  return trimmed;
}
