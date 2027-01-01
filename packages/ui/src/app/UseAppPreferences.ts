import { type SetStateAction, useCallback, useEffect, useRef, useState } from "react";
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
} from "@veloom/shared";
import { useVeloomClient } from "../services/VeloomClient.js";
import { DEFAULT_PREFERENCES } from "./AppTypes.js";
import { syncDocumentLocale } from "./UseLocale.js";

export function useAppPreferences(params: { onTogglePalette: () => void; onToggleSettings: () => void }) {
  const { onTogglePalette, onToggleSettings } = params;
  const veloom = useVeloomClient();

  const [preferences, setPreferencesState] = useState<AppPreferences>(() => {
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

  const preferencesRef = useRef<AppPreferences>(preferences);
  preferencesRef.current = preferences;
  const latestSavedRef = useRef<AppPreferences | null>(null);
  const updateSeqRef = useRef(0);
  const latestAppliedSeqRef = useRef(0);
  const updateQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const pendingOptimisticRef = useRef<{
    theme?: { seq: number; value: ThemePreference };
    loomiAppearance?: { seq: number; value: AppPreferences["loomiAppearance"] };
  }>({});

  const overlayPendingOptimistic = useCallback((base: AppPreferences): AppPreferences => {
    const pending = pendingOptimisticRef.current;
    if (!pending.theme && !pending.loomiAppearance) return base;
    return {
      ...base,
      ...(pending.theme ? { theme: pending.theme.value } : {}),
      ...(pending.loomiAppearance ? { loomiAppearance: pending.loomiAppearance.value } : {}),
    };
  }, []);

  const setPreferences = useCallback(
    (action: SetStateAction<AppPreferences>) => {
      if (typeof action === "function") {
        setPreferencesState((prev) => {
          const next = action(prev);
          preferencesRef.current = next;
          return next;
        });
      } else {
        latestSavedRef.current = action;
        const merged = overlayPendingOptimistic(action);
        preferencesRef.current = merged;
        setPreferencesState(merged);
      }
    },
    [overlayPendingOptimistic]
  );

  const applySavedPreferences = useCallback(
    (saved: AppPreferences, seq: number) => {
      if (seq < latestAppliedSeqRef.current) return;
      latestAppliedSeqRef.current = seq;
      latestSavedRef.current = saved;
      const pending = pendingOptimisticRef.current;
      if (pending.theme && pending.theme.seq <= seq) delete pending.theme;
      if (pending.loomiAppearance && pending.loomiAppearance.seq <= seq) delete pending.loomiAppearance;
      const merged = overlayPendingOptimistic(saved);
      preferencesRef.current = merged;
      setPreferencesState(merged);
    },
    [overlayPendingOptimistic]
  );

  const enqueueSetPreferences = useCallback(
    (patch: AppPreferencesPatch): Promise<AppPreferences> => {
      const run = updateQueueRef.current.then(
        () => veloom.settings.setPreferences(patch),
        () => veloom.settings.setPreferences(patch)
      );
      updateQueueRef.current = run.catch(() => {});
      return run;
    },
    [veloom]
  );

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
  }, [veloom, setPreferences]);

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
      // Do not mount CommandPalette behind or stack Settings on top of open modal dialogs (e.g. Onboarding).
      const hasOpenModal = Boolean(
        document.querySelector('[role="dialog"][data-state="open"], .vl-onboarding-overlay')
      );
      if (!e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        if (hasOpenModal) return;
        e.preventDefault();
        onTogglePalette();
      } else if (!e.shiftKey && !e.altKey && e.key === ",") {
        if (hasOpenModal) return;
        e.preventDefault();
        onToggleSettings();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onTogglePalette, onToggleSettings]);

  const handleUpdatePreferences = useCallback(
    async (patch: AppPreferencesPatch) => {
      const seq = ++updateSeqRef.current;
      const prevAppearance = preferencesRef.current.loomiAppearance;
      if (patch.loomiAppearance) {
        const nextAppearance = normalizeLoomiAppearance(
          patch.loomiAppearance,
          normalizeLoomiAppearance(prevAppearance)
        );
        pendingOptimisticRef.current.loomiAppearance = { seq, value: nextAppearance };
        setPreferencesState((prev) => {
          const next = { ...prev, loomiAppearance: nextAppearance };
          preferencesRef.current = next;
          return next;
        });
      }
      try {
        const saved = await enqueueSetPreferences(patch);
        applySavedPreferences(saved, seq);
        return saved;
      } catch (err) {
        if (patch.loomiAppearance && pendingOptimisticRef.current.loomiAppearance?.seq === seq) {
          delete pendingOptimisticRef.current.loomiAppearance;
          const rollbackAppearance = latestSavedRef.current
            ? latestSavedRef.current.loomiAppearance
            : prevAppearance;
          setPreferencesState((cur) => {
            const next = { ...cur, loomiAppearance: rollbackAppearance };
            preferencesRef.current = next;
            return next;
          });
        }
        throw err;
      }
    },
    [applySavedPreferences, enqueueSetPreferences]
  );

  const handleChangeThemePreference = useCallback(
    (next: ThemePreference) => {
      const seq = ++updateSeqRef.current;
      const prevTheme = preferencesRef.current.theme;
      pendingOptimisticRef.current.theme = { seq, value: next };
      setPreferencesState((prev) => {
        const updated = { ...prev, theme: next };
        preferencesRef.current = updated;
        return updated;
      });
      void enqueueSetPreferences({ theme: next })
        .then((saved) => applySavedPreferences(saved, seq))
        .catch(() => {
          if (pendingOptimisticRef.current.theme?.seq === seq) {
            delete pendingOptimisticRef.current.theme;
            const rollback = latestSavedRef.current?.theme ?? prevTheme;
            setPreferencesState((cur) => {
              const updated = cur.theme === next ? { ...cur, theme: rollback } : cur;
              preferencesRef.current = updated;
              return updated;
            });
          }
        });
    },
    [applySavedPreferences, enqueueSetPreferences]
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
