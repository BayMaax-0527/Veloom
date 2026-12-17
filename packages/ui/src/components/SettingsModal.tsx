import type React from "react";
import { useLayoutEffect, useRef } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  BarChart3,
  Bell,
  Blocks,
  Cpu,
  Database,
  Globe,
  MessageSquare,
  Mic,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from "lucide-react";
import type { CoreState } from "../../../shared/src/LoomCoreTypes.js";
import type {
  AppPreferences,
  AppPreferencesPatch,
  ProjectRecord,
  ProviderInfo,
  ThemePreference,
} from "../../../shared/src/Types.js";
import {
  SettingsView,
  type LoomSettingsSubTab,
  type ProvidersSubTab,
  type SettingsNavigateOptions,
  type SettingsSection,
} from "./SettingsView.js";

interface SettingsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  section: SettingsSection;
  onChangeSection: (section: SettingsSection) => void;
  providersTab?: ProvidersSubTab;
  loomTab?: LoomSettingsSubTab;
  loomRequestedDate?: string;
  loomState?: CoreState | null;
  loomRefreshSignal?: number;
  loomRunningCycle?: boolean;
  onRefreshLoom?: () => Promise<void>;
  onNavigateSection?: (section: SettingsSection, opts?: SettingsNavigateOptions) => void;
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
  Icon: NavIcon;
}

const NAV_GROUPS: ReadonlyArray<{ label: string; items: ReadonlyArray<NavItem> }> = [
  {
    label: "基础",
    items: [
      { id: "general", label: "常规", Icon: SlidersHorizontal },
      { id: "providers", label: "模型服务", Icon: Cpu },
    ],
  },
  {
    label: "能力",
    items: [
      { id: "chat", label: "对话与 Agent", Icon: MessageSquare },
      { id: "speech", label: "语音输入", Icon: Mic },
    ],
  },
  {
    label: "系统",
    items: [
      { id: "security", label: "权限与安全", Icon: ShieldCheck },
      { id: "notifications", label: "通知与提醒", Icon: Bell },
      { id: "network", label: "网络与环境", Icon: Globe },
      { id: "data", label: "数据与存储", Icon: Database },
      { id: "usage", label: "用量与预算", Icon: BarChart3 },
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
  loomTab,
  loomRequestedDate,
  loomState,
  loomRefreshSignal,
  loomRunningCycle,
  onRefreshLoom,
  onNavigateSection,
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

  useLayoutEffect(() => {
    optionsRef.current?.scrollTo({ top: 0 });
  }, [section, loomTab, providersTab]);

  const velo = section === "loom";
  const activeNavItem = ALL_NAV_ITEMS.find((item) => item.id === section) ?? ALL_NAV_ITEMS[0];

  const handleNavigate = (next: SettingsSection, opts?: SettingsNavigateOptions) => {
    if (onNavigateSection) {
      onNavigateSection(next, opts);
    } else {
      onChangeSection(next);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-settings-mask" />
        <Dialog.Content
          ref={panelRef}
          tabIndex={-1}
          className="vl-settings-panel"
          data-velo={velo || undefined}
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => {
            if (panelRef.current) {
              e.preventDefault();
              panelRef.current.focus({ preventScroll: true });
            }
          }}
          onPointerDownOutside={(e) => {
            if ((e.target as HTMLElement | null)?.closest(".vl-picker-popover")) {
              e.preventDefault();
            }
          }}
          onInteractOutside={(e) => {
            if ((e.target as HTMLElement | null)?.closest(".vl-picker-popover")) {
              e.preventDefault();
            }
          }}
        >
          {!velo && <Dialog.Title className="vl-settings-nav-title">设置</Dialog.Title>}

          <div className="vl-settings-header">
            {velo ? (
              <Dialog.Title className="vl-settings-active-title">Velo 设置</Dialog.Title>
            ) : (
              <h2 className="vl-settings-active-title">{activeNavItem.label}</h2>
            )}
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

          {!velo && (
            <nav className="vl-settings-nav" aria-label="设置导航">
              <div className="vl-settings-nav-list">
                {NAV_GROUPS.map((group) => (
                  <div className="vl-settings-nav-group" key={group.label}>
                    <div className="vl-settings-nav-group-label">{group.label}</div>
                    {group.items.map(({ id, label, Icon }) => {
                      const active = section === id;
                      return (
                        <button
                          key={id}
                          type="button"
                          className={`vl-settings-nav-cell ${active ? "active" : ""}`}
                          aria-current={active ? "page" : undefined}
                          onClick={() => handleNavigate(id)}
                        >
                          <span className="vl-settings-nav-icon">
                            <Icon size={15} />
                          </span>
                          <span className="vl-settings-nav-label">{label}</span>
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
                    <span className="vl-settings-nav-label">插件与技能市场</span>
                  </button>
                </div>
              )}
            </nav>
          )}

          <div className="vl-settings-options" ref={optionsRef}>
            <SettingsView
              inModal
              section={section}
              providersTab={providersTab}
              loomTab={loomTab}
              loomRequestedDate={loomRequestedDate}
              loomState={loomState}
              loomRefreshSignal={loomRefreshSignal}
              loomRunningCycle={loomRunningCycle}
              onRefreshLoom={onRefreshLoom}
              onNavigateSection={handleNavigate}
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
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
