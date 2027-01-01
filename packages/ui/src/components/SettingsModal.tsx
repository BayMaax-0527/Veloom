import type React from "react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  ArrowUpRight,
  Bell,
  Blocks,
  Compass,
  Cpu,
  Database,
  FileText,
  Globe,
  MessageSquare,
  Mic,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import type { CoreState } from "@veloom/shared/LoomCoreTypes.js";
import {
  getLoomiDisplayName,
  type AppPreferences,
  type AppPreferencesPatch,
  type AvailableCommandItem,
  type ProjectRecord,
  type ProviderInfo,
  type ThemePreference,
} from "@veloom/shared";
import { formatLocaleNumber, type I18nKey } from "@veloom/shared/I18n.js";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import {
  getSettingsSearchIndex,
  type SettingsDataTab,
  type SettingsSearchEntry,
  type SettingsSection,
} from "./SettingsSectionMeta.js";
import { SettingsView, type ProvidersSubTab, type SettingsNavigateOptions } from "./SettingsView.js";
import { LoomiNavIcon } from "./LoomiNavIcon.js";

const POPOVER_PORTAL_SELECTOR = '.vl-picker-popover, [data-vl-popover-portal="true"]';

function isPopoverPortalEvent(event: Event): boolean {
  const candidates: EventTarget[] = [];
  if (event.target) candidates.push(event.target);
  const original = (event as CustomEvent<{ originalEvent?: Event }>).detail?.originalEvent;
  if (original?.target) candidates.push(original.target);
  return candidates.some(
    (target) => target instanceof Element && Boolean(target.closest(POPOVER_PORTAL_SELECTOR))
  );
}

interface SettingsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  section: SettingsSection;
  onChangeSection: (section: SettingsSection) => void;
  providersTab?: ProvidersSubTab;
  repairProfileId?: string;
  /** @deprecated Legacy no-op prop retained only until external host callers drop it. */
  dataTab?: SettingsDataTab;
  navSeq?: number;
  loomRequestedDate?: string;
  loomState?: CoreState | null;
  loomRefreshSignal?: number;
  onRefreshLoom?: () => Promise<void>;
  onNavigateSection?: (section: SettingsSection, opts?: SettingsNavigateOptions) => void;
  onOpenLoomiScope?: () => void;
  themePreference: ThemePreference;
  onChangeThemePreference: (next: ThemePreference) => void;
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  project: ProjectRecord | null;
  providers: ProviderInfo[];
  engineCommands?: ReadonlyArray<Pick<AvailableCommandItem, "name">>;
  onRefreshProviders: () => Promise<void>;
  onPickProject?: () => Promise<void>;
  onRebindProject?: (
    projectId: string,
    options?: { folderPath?: string; migrateLegacyFiles?: boolean }
  ) => Promise<ProjectRecord | null | void>;
  onOpenPlugins?: () => void;
  onReopenOnboarding?: () => void;
}

type NavIcon = React.ComponentType<{ size?: number }>;

interface NavItemSpec {
  id: SettingsSection;
  labelKey: I18nKey;
  Icon?: NavIcon;
}

interface NavGroupSpec {
  labelKey: I18nKey;
  isLoomiGroup?: boolean;
  items: ReadonlyArray<NavItemSpec>;
}

const NAV_GROUP_SPECS: ReadonlyArray<NavGroupSpec> = [
  {
    labelKey: "settings.group.preferences",
    items: [
      { id: "general", labelKey: "settings.section.general", Icon: SlidersHorizontal },
      { id: "notifications", labelKey: "settings.section.notifications", Icon: Bell },
      { id: "speech", labelKey: "settings.section.speech", Icon: Mic },
    ],
  },
  {
    labelKey: "settings.group.chatModels",
    items: [
      { id: "providers", labelKey: "settings.section.providers", Icon: Cpu },
      { id: "chat", labelKey: "settings.section.chat", Icon: MessageSquare },
      { id: "templates", labelKey: "settings.section.templates", Icon: FileText },
      { id: "websearch", labelKey: "settings.section.websearch", Icon: Globe },
    ],
  },
  {
    labelKey: "settings.group.loomi",
    isLoomiGroup: true,
    items: [
      { id: "loomi", labelKey: "settings.section.loomiOverview" },
      { id: "loomi_sources", labelKey: "settings.section.loomiSources", Icon: Compass },
      { id: "loomi_models", labelKey: "settings.section.loomiModels", Icon: Sparkles },
    ],
  },
  {
    labelKey: "settings.group.system",
    items: [
      { id: "security", labelKey: "settings.section.security", Icon: ShieldCheck },
      { id: "runtime", labelKey: "settings.section.runtime", Icon: Terminal },
      { id: "data", labelKey: "settings.section.data", Icon: Database },
    ],
  },
];

const ALL_NAV_ITEMS: ReadonlyArray<NavItemSpec> = NAV_GROUP_SPECS.flatMap((g) => g.items);

export function SettingsModal({
  open,
  onOpenChange,
  section,
  onChangeSection,
  providersTab,
  repairProfileId,
  navSeq,
  loomRequestedDate,
  loomState,
  loomRefreshSignal,
  onRefreshLoom,
  onNavigateSection,
  onOpenLoomiScope,
  themePreference,
  onChangeThemePreference,
  preferences,
  onUpdatePreferences,
  project,
  providers,
  engineCommands,
  onRefreshProviders,
  onPickProject,
  onRebindProject,
  onOpenPlugins,
  onReopenOnboarding,
}: SettingsModalProps) {
  const { locale, t } = useT();
  const optionsRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const loomiName = getLoomiDisplayName(preferences.loomiAppearance);
  const [searchQuery, setSearchQuery] = useState("");

  useLayoutEffect(() => {
    optionsRef.current?.scrollTo({ top: 0 });
  }, [section, loomRequestedDate, providersTab, navSeq]);

  useLayoutEffect(() => {
    if (!open) setSearchQuery("");
  }, [open]);

  const activeNavItem = ALL_NAV_ITEMS.find((item) => item.id === section) ?? ALL_NAV_ITEMS[0];
  const isLoomiSection =
    activeNavItem.id === "loomi" ||
    activeNavItem.id === "loomi_sources" ||
    activeNavItem.id === "loomi_models";
  const activeNavLabel = isLoomiSection
    ? `${loomiName} · ${t(activeNavItem.labelKey)}`
    : t(activeNavItem.labelKey);
  const trimmedQuery = searchQuery.trim().toLowerCase();

  const searchIndex = useMemo(() => getSettingsSearchIndex(locale), [locale]);
  const searchHits = useMemo<ReadonlyArray<SettingsSearchEntry>>(() => {
    if (!trimmedQuery) return [];
    return searchIndex.filter(
      (entry) =>
        entry.title.toLowerCase().includes(trimmedQuery) ||
        entry.sectionLabel.toLowerCase().includes(trimmedQuery) ||
        entry.keywords.toLowerCase().includes(trimmedQuery)
    );
  }, [trimmedQuery, searchIndex]);

  const handleNavigate = (next: SettingsSection, opts?: SettingsNavigateOptions) => {
    setSearchQuery("");
    if (onNavigateSection) {
      onNavigateSection(next, opts);
    } else {
      onChangeSection(next);
    }
  };

  const handleJumpHit = (entry: SettingsSearchEntry) => {
    handleNavigate(entry.section, {
      providersTab:
        entry.modelsTab === "usage"
          ? "usage"
          : entry.modelsTab === "api"
            ? "api"
            : entry.modelsTab === "acp" || entry.modelsTab === "channels"
              ? "acp"
              : undefined,
    });
    const scrollToTarget = (attempt: number) => {
      const target = panelRef.current?.querySelector<HTMLElement>(`[data-setting-id="${entry.id}"]`);
      if (!target) {
        if (attempt < 2) requestAnimationFrame(() => scrollToTarget(attempt + 1));
        return;
      }
      if (target instanceof HTMLDetailsElement) target.open = true;
      let parent: HTMLElement | null = target.parentElement;
      while (parent && parent !== panelRef.current) {
        if (parent instanceof HTMLDetailsElement) parent.open = true;
        parent = parent.parentElement;
      }
      target.scrollIntoView?.({ block: "center" });
    };
    requestAnimationFrame(() => scrollToTarget(0));
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-settings-mask" />
        <Dialog.Content
          ref={panelRef}
          tabIndex={-1}
          className="vl-settings-panel"
          aria-describedby={undefined}
          onEscapeKeyDown={(e) => {
            if (isImeComposing(e)) {
              e.preventDefault();
              return;
            }
            if (document.querySelector(POPOVER_PORTAL_SELECTOR)) {
              e.preventDefault();
              return;
            }
            const target = e.target as HTMLElement | null;
            const activeEl = document.activeElement as HTMLElement | null;
            if (target?.closest?.(".xterm") || activeEl?.closest?.(".xterm")) {
              e.preventDefault();
              return;
            }
            if (searchQuery.trim()) {
              e.preventDefault();
              setSearchQuery("");
            }
          }}
          onOpenAutoFocus={(e) => {
            if (panelRef.current) {
              e.preventDefault();
              panelRef.current.focus({ preventScroll: true });
            }
          }}
          onPointerDownOutside={(e) => {
            if (isPopoverPortalEvent(e)) {
              e.preventDefault();
            }
          }}
          onInteractOutside={(e) => {
            if (isPopoverPortalEvent(e)) {
              e.preventDefault();
            }
          }}
        >
          <Dialog.Title className="vl-settings-nav-title">{t("settings.title")}</Dialog.Title>

          <div className="vl-settings-header">
            <h2 className="vl-settings-active-title">
              {trimmedQuery ? t("settings.searchTitle", { query: searchQuery.trim() }) : activeNavLabel}
            </h2>
            <div className="vl-settings-header-tools">
              <label className="vl-settings-search" aria-label={t("settings.searchAria")}>
                <Search size={13} className="vl-settings-search-icon" aria-hidden="true" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t("settings.searchPlaceholder")}
                  autoComplete="off"
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="vl-settings-search-clear"
                    aria-label={t("settings.searchClear")}
                    onClick={() => setSearchQuery("")}
                  >
                    <X size={12} />
                  </button>
                )}
              </label>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="vl-settings-close"
                  aria-label={t("settings.closeAria")}
                  data-tooltip={t("settings.closeTooltip")}
                >
                  <X size={16} />
                </button>
              </Dialog.Close>
            </div>
          </div>

          <nav className="vl-settings-nav" aria-label={t("settings.navAria")}>
            <div className="vl-settings-nav-list">
              {NAV_GROUP_SPECS.map((group) => (
                <div className="vl-settings-nav-group" key={group.labelKey}>
                  <div className="vl-settings-nav-group-label">
                    {group.isLoomiGroup ? loomiName : t(group.labelKey)}
                  </div>
                  {group.items.map(({ id, labelKey, Icon }) => {
                    const active = !trimmedQuery && section === id;
                    const navLabel = t(labelKey);
                    return (
                      <button
                        key={id}
                        type="button"
                        className={`vl-settings-nav-cell ${active ? "active" : ""}`}
                        aria-current={active ? "page" : undefined}
                        onClick={() => handleNavigate(id)}
                      >
                        <span className="vl-settings-nav-icon">
                          {id === "loomi" ? (
                            <LoomiNavIcon appearance={preferences.loomiAppearance} size={15} />
                          ) : Icon ? (
                            <Icon size={15} />
                          ) : null}
                        </span>
                        <span className="vl-settings-nav-label">{navLabel}</span>
                        {id === "loomi" && loomState?.options.enabled && (
                          <span
                            className="vl-settings-nav-dot"
                            role="img"
                            aria-label={`${loomiName} ${t("common.running")}`}
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
            {onOpenPlugins && (
              <div className="vl-settings-nav-shortcut-wrap">
                <button
                  type="button"
                  className="vl-settings-nav-cell"
                  onClick={() => {
                    onOpenChange(false);
                    onOpenPlugins();
                  }}
                >
                  <span className="vl-settings-nav-icon">
                    <Blocks size={15} />
                  </span>
                  <span className="vl-settings-nav-label">{t("sc.modal.pluginsExtensions")}</span>
                  <ArrowUpRight size={13} className="vl-settings-nav-ext" />
                </button>
              </div>
            )}
          </nav>

          <div className="vl-settings-options" ref={optionsRef}>
            {trimmedQuery ? (
              <div className="vl-settings-page">
                <div className="vl-settings-inner">
                  <section className="vl-settings-section">
                    <header>
                      <h3>
                        {t(
                          searchHits.length === 1 ? "sc.modal.searchCountOne" : "sc.modal.searchCountOther",
                          {
                            count: formatLocaleNumber(searchHits.length, undefined, locale),
                          }
                        )}
                      </h3>
                    </header>
                    <div className="vl-settings-list">
                      {searchHits.length === 0 ? (
                        <div className="vl-settings-row-empty">
                          {t("sc.modal.searchNoMatch", { query: searchQuery.trim() })}
                        </div>
                      ) : (
                        searchHits.map((entry) => (
                          <button
                            key={entry.id}
                            type="button"
                            className="vl-settings-row vl-settings-search-hit"
                            onClick={() => handleJumpHit(entry)}
                          >
                            <span className="vl-setting-label">{entry.title}</span>
                            <span className="pill-tag">{entry.sectionLabel} →</span>
                          </button>
                        ))
                      )}
                    </div>
                  </section>
                </div>
              </div>
            ) : (
              <SettingsView
                inModal
                section={section}
                providersTab={providersTab}
                repairProfileId={repairProfileId}
                onCredentialsSaved={repairProfileId ? () => onOpenChange(false) : undefined}
                navSeq={navSeq}
                loomRequestedDate={loomRequestedDate}
                loomState={loomState}
                loomRefreshSignal={loomRefreshSignal}
                onRefreshLoom={onRefreshLoom}
                onNavigateSection={handleNavigate}
                onOpenLoomiScope={
                  onOpenLoomiScope
                    ? () => {
                        onOpenChange(false);
                        onOpenLoomiScope();
                      }
                    : undefined
                }
                themePreference={themePreference}
                onChangeThemePreference={onChangeThemePreference}
                preferences={preferences}
                onUpdatePreferences={onUpdatePreferences}
                project={project}
                providers={providers}
                engineCommands={engineCommands}
                onRefreshProviders={onRefreshProviders}
                onPickProject={onPickProject}
                onRebindProject={onRebindProject}
                onReopenOnboarding={
                  onReopenOnboarding
                    ? () => {
                        onOpenChange(false);
                        onReopenOnboarding();
                      }
                    : undefined
                }
              />
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
