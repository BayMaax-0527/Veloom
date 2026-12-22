import {
  getActiveLocale,
  type I18nKey,
  subscribeLocale,
  t as translate,
  type VeloomLocale,
} from "@veloom/shared/I18n.js";
import { useCallback, useSyncExternalStore } from "react";

export function syncDocumentLocale(locale: VeloomLocale): void {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = locale;
  }
}

export function useLocale(): VeloomLocale {
  return useSyncExternalStore(subscribeLocale, getActiveLocale, getActiveLocale);
}

export function useT(): {
  locale: VeloomLocale;
  t: (key: I18nKey, params?: Record<string, string | number>) => string;
} {
  const locale = useLocale();
  const t = useCallback(
    (key: I18nKey, params?: Record<string, string | number>) => translate(key, params, locale),
    [locale]
  );
  return { locale, t };
}
