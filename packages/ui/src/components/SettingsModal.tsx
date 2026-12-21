import type React from "react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  ArrowUpRight,
  Bell,
  Blocks,
  Cpu,
  Database,
  MessageSquare,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from "lucide-react";
import type { CoreState } from "../../../shared/src/LoomCoreTypes.js";
import {
  getLoomiDisplayName,
  type AppPreferences,
  type AppPreferencesPatch,
  type ProjectRecord,
  type ProviderInfo,
  type ThemePreference,
} from "../../../shared/src/Types.js";
import {
  SETTINGS_SEARCH_INDEX,
  type SettingsDataTab,
  type SettingsSearchEntry,
  type SettingsSection,
} from "./SettingsSectionMeta.js";
import { SettingsView, type ProvidersSubTab, type SettingsNavigateOptions } from "./SettingsView.js";
import { LoomiNavIcon } from "./LoomiNavIcon.js";

interface SettingsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  section: SettingsSection;
  onChangeSection: (section: SettingsSection) => void;
  providersTab?: ProvidersSubTab;
  repairProfileId?: string;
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
  onRefreshProviders: () => Promise<void>;
  onPickProject?: () => Promise<void>;
  onOpenPlugins?: () => void;
  onReopenOnboarding?: () => void;
}

type NavIcon = React.ComponentType<{ size?: number }>;

interface NavItem {
  id: SettingsSection;
  label: string;
  Icon?: NavIcon;
}

const NAV_GROUPS: ReadonlyArray<{ label: string; items: ReadonlyArray<NavItem> }> = [
  {
    label: "偏好",
    items: [
      { id: "general", label: "常规", Icon: SlidersHorizontal },
      { id: "loomi", label: "Loomi" },
      { id: "chat", label: "对话与输入", Icon: MessageSquare },
    ],
  },
  {
    label: "引擎与边界",
    items: [
      { id: "providers", label: "模型与用量", Icon: Cpu },
      { id: "security", label: "权限与安全", Icon: ShieldCheck },
    ],
  },
  {
    label: "系统",
    items: [
      { id: "notifications", label: "通知与勿扰", Icon: Bell },
      { id: "data", label: "数据与环境", Icon: Database },
    ],
  },
];

const ALL_NAV_ITEMS: ReadonlyArray<NavItem> = NAV_GROUPS.flatMap((g) => g.items);

export function SettingsModal({
  open,
  onOpenChange,
  section,
  onChangeSection,
  providersTab,
  repairProfileId,
  dataTab,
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
  onRefreshProviders,
  onPickProject,
  onOpenPlugins,
  onReopenOnboarding,
}: SettingsModalProps) {
  const optionsRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const loomiName = getLoomiDisplayName(preferences.loomiAppearance);
  const [searchQuery, setSearchQuery] = useState("");

  useLayoutEffect(() => {
    optionsRef.current?.scrollTo({ top: 0 });
  }, [section, loomRequestedDate, providersTab, dataTab, navSeq]);

  useLayoutEffect(() => {
    if (!open) setSearchQuery("");
  }, [open]);

  const activeNavItem = ALL_NAV_ITEMS.find((item) => item.id === section) ?? ALL_NAV_ITEMS[0];
  const trimmedQuery = searchQuery.trim().toLowerCase();

  const searchHits = useMemo<ReadonlyArray<SettingsSearchEntry>>(() => {
    if (!trimmedQuery) return [];
    return SETTINGS_SEARCH_INDEX.filter(
      (entry) =>
        entry.title.toLowerCase().includes(trimmedQuery) ||
        entry.sectionLabel.toLowerCase().includes(trimmedQuery) ||
        entry.keywords.toLowerCase().includes(trimmedQuery)
    );
  }, [trimmedQuery]);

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
        entry.modelsTab === "usage" ? "usage" : entry.modelsTab === "channels" ? "acp" : undefined,
      dataTab: entry.dataTab,
    });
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
            if (
              (e.target as HTMLElement | null)?.closest('.vl-picker-popover, [data-vl-popover-portal="true"]')
            ) {
              e.preventDefault();
            }
          }}
          onInteractOutside={(e) => {
            if (
              (e.target as HTMLElement | null)?.closest('.vl-picker-popover, [data-vl-popover-portal="true"]')
            ) {
              e.preventDefault();
            }
          }}
        >
          <Dialog.Title className="vl-settings-nav-title">设置</Dialog.Title>

          <div className="vl-settings-header">
            <h2 className="vl-settings-active-title">
              {trimmedQuery ? `搜索「${searchQuery.trim()}」` : activeNavItem.label}
            </h2>
            <div className="vl-settings-header-tools">
              <label className="vl-settings-search" aria-label="搜索设置项">
                <Search size={13} className="vl-settings-search-icon" aria-hidden="true" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索设置（如 代理、热键）"
                  autoComplete="off"
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="vl-settings-search-clear"
                    aria-label="清空搜索"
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
                  aria-label="关闭设置"
                  data-tooltip="关闭 (Esc)"
                >
                  <X size={16} />
                </button>
              </Dialog.Close>
            </div>
          </div>

          <nav className="vl-settings-nav" aria-label="设置导航">
            <div className="vl-settings-nav-list">
              {NAV_GROUPS.map((group) => (
                <div className="vl-settings-nav-group" key={group.label}>
                  <div className="vl-settings-nav-group-label">{group.label}</div>
                  {group.items.map(({ id, label, Icon }) => {
                    const active = !trimmedQuery && section === id;
                    const navLabel = id === "loomi" ? loomiName : label;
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
                          <span className="vl-settings-nav-dot" aria-label={`${loomiName} 运行中`} />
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
                  <span className="vl-settings-nav-label">插件与扩展</span>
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
                      <h3>匹配到 {searchHits.length} 项设置</h3>
                    </header>
                    <div className="vl-settings-list">
                      {searchHits.length === 0 ? (
                        <div className="vl-settings-row-empty">
                          未找到与「{searchQuery.trim()}
                          」相关的设置项，试试搜索「模型」「代理」「快捷键」或「Loomi」。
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
                dataTab={dataTab}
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
                onRefreshProviders={onRefreshProviders}
                onPickProject={onPickProject}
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
