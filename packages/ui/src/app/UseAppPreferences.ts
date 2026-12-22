import { useCallback, useEffect, useState } from "react";
import {
  isSupportedLocalePreference,
  resolveLocalePreference,
  setActiveLocale,
} from "@veloom/shared/I18n.js";
import {
  normalizeLoomiAppearance,
  type AppPreferences,
  type AppPreferencesPatch,
  type ThemePreference,
} from "../../../shared/src/Types.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { DEFAULT_PREFERENCES } from "./AppTypes.js";
import { syncDocumentLocale } from "./UseLocale.js";

export function useAppPreferences(params: { onTogglePalette: () => void; onToggleSettings: () => void }) {
  const { onTogglePalette, onToggleSettings } = params;
  const veloom = useVeloomClient();

  const [preferences, setPreferences] = useState<AppPreferences>(() => {
    let next = DEFAULT_PREFERENCES;
    try {
      const savedTheme = window.localStorage.getItem("veloom:theme");
      if (savedTheme === "dark" || savedTheme === "light" || savedTheme === "system") {
        next = { ...next, theme: savedTheme };
      }
      const savedLocale = window.localStorage.getItem("veloom:locale");
      if (isSupportedLocalePreference(savedLocale)) {
        next = { ...next, locale: savedLocale };
      }
    } catch {
      // ignore storage errors
    }
    const resolved = resolveLocalePreference(
      next.locale,
      typeof navigator !== "undefined" ? navigator.language : "zh-CN"
    );
    setActiveLocale(resolved);
    syncDocumentLocale(resolved);
    return next;
  });

  const [systemTheme, setSystemTheme] = useState<"light" | "dark">(() =>
    typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light"
  );

  const themePreference: ThemePreference = preferences.theme;
  const theme: "light" | "dark" = themePreference === "system" ? systemTheme : themePreference;

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const onChange = (e: MediaQueryListEvent) => setSystemTheme(e.matches ? "dark" : "light");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    void veloom.settings
      .setThemeSource(themePreference)
      .then((res) => {
        if (themePreference === "system" && res?.resolvedTheme) {
          setSystemTheme(res.resolvedTheme);
        }
      })
      .catch(() => {});
    try {
      window.localStorage.setItem("veloom:theme", themePreference);
    } catch {
      // ignore storage errors
    }
  }, [theme, themePreference, veloom]);

  useEffect(() => {
    const resolved = resolveLocalePreference(
      preferences.locale,
      typeof navigator !== "undefined" ? navigator.language : "zh-CN"
    );
    setActiveLocale(resolved);
    syncDocumentLocale(resolved);
    try {
      if (isSupportedLocalePreference(preferences.locale)) {
        window.localStorage.setItem("veloom:locale", preferences.locale);
      }
    } catch {
      // ignore storage errors
    }
  }, [preferences.locale]);

  useEffect(() => {
    return veloom.settings.onLocaleChanged?.((payload) => {
      if (!payload) return;
      setActiveLocale(payload.resolved);
      syncDocumentLocale(payload.resolved);
      setPreferences((prev) =>
        prev.locale === payload.preference ? prev : { ...prev, locale: payload.preference }
      );
    });
  }, [veloom]);

  useEffect(() => {
    document.documentElement.style.setProperty(
      "--vl-content-font-size",
      `calc(${preferences.contentFontSize}px * var(--vl-font-scale, 1))`
    );
    document.documentElement.style.setProperty(
      "--vl-code-font-size",
      `calc(${preferences.codeFontSize}px * var(--vl-font-scale, 1))`
    );
  }, [preferences.contentFontSize, preferences.codeFontSize]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.defaultPrevented) return;
      const targetEl = e.target instanceof HTMLElement ? e.target : null;
      if (targetEl?.closest(".xterm")) return;
      if (!e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        onTogglePalette();
      } else if (!e.shiftKey && !e.altKey && e.key === ",") {
        e.preventDefault();
        onToggleSettings();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onTogglePalette, onToggleSettings]);

  const handleUpdatePreferences = useCallback(
    async (patch: AppPreferencesPatch) => {
      let prevAppearance: AppPreferences["loomiAppearance"] | undefined;
      if (patch.loomiAppearance) {
        const appearancePatch = patch.loomiAppearance;
        setPreferences((prev) => {
          prevAppearance = prev.loomiAppearance;
          return {
            ...prev,
            loomiAppearance: normalizeLoomiAppearance(
              appearancePatch,
              normalizeLoomiAppearance(prev.loomiAppearance)
            ),
          };
        });
      }
      try {
        const saved = await veloom.settings.setPreferences(patch);
        setPreferences(saved);
        return saved;
      } catch (err) {
        if (patch.loomiAppearance) {
          setPreferences((cur) => ({ ...cur, loomiAppearance: prevAppearance }));
        }
        throw err;
      }
    },
    [veloom]
  );

  const handleChangeThemePreference = useCallback(
    (next: ThemePreference) => {
      let prevTheme: ThemePreference | null = null;
      setPreferences((prev) => {
        prevTheme = prev.theme;
        return { ...prev, theme: next };
      });
      void veloom.settings
        .setPreferences({ theme: next })
        .then(setPreferences)
        .catch(() => {
          if (prevTheme) {
            const rollback = prevTheme;
            setPreferences((cur) => (cur.theme === next ? { ...cur, theme: rollback } : cur));
          }
        });
    },
    [veloom]
  );

  return {
    preferences,
    setPreferences,
    systemTheme,
    setSystemTheme,
    themePreference,
    theme,
    handleUpdatePreferences,
    handleChangeThemePreference,
  };
}
