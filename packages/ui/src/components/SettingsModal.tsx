import React, { useLayoutEffect, useRef } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  BarChart3,
  Bell,
  Blocks,
  Cpu,
  Database,
  Globe,
  Mic,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import type {
  AppPreferences,
  AppPreferencesPatch,
  ProjectRecord,
  ProviderInfo,
  ThemePreference,
} from "../../../shared/src/Types.js";
import { SettingsView, type SettingsSection } from "./SettingsView.js";

interface SettingsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  section: SettingsSection;
  onChangeSection: (section: SettingsSection) => void;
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

const NAV_ITEMS: ReadonlyArray<{
  id: SettingsSection;
  label: string;
  Icon: typeof SlidersHorizontal;
}> = [
  { id: "general", label: "常规与外观", Icon: SlidersHorizontal },
  { id: "engines", label: "模型与引擎", Icon: Cpu },
  { id: "agent", label: "Agent 与脉络", Icon: Sparkles },
  { id: "speech", label: "语音输入", Icon: Mic },
  { id: "security", label: "权限与安全", Icon: ShieldCheck },
  { id: "notifications", label: "通知与提醒", Icon: Bell },
  { id: "network", label: "网络与环境", Icon: Globe },
  { id: "data", label: "数据与存储", Icon: Database },
  { id: "usage", label: "用量与预算", Icon: BarChart3 },
];

export function SettingsModal({
  open,
  onOpenChange,
  section,
  onChangeSection,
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
  }, [section]);

  const activeNavItem = NAV_ITEMS.find((item) => item.id === section) ?? NAV_ITEMS[0];

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-settings-mask" />
        <Dialog.Content
          ref={panelRef}
          tabIndex={-1}
          className="vl-settings-panel"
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
          <Dialog.Title className="vl-settings-nav-title">设置</Dialog.Title>

          <div className="vl-settings-header">
            <h2 className="vl-settings-active-title">{activeNavItem.label}</h2>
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

          <nav className="vl-settings-nav" aria-label="设置导航">
            <div className="vl-settings-nav-list">
              {NAV_ITEMS.map(({ id, label, Icon }) => {
                const active = section === id;
                return (
                  <button
                    key={id}
                    type="button"
                    className={`vl-settings-nav-cell ${active ? "active" : ""}`}
                    aria-current={active ? "page" : undefined}
                    onClick={() => onChangeSection(id)}
                  >
                    <span className="vl-settings-nav-icon">
                      <Icon size={15} />
                    </span>
                    <span className="vl-settings-nav-label">{label}</span>
                  </button>
                );
              })}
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

          <div className="vl-settings-options" ref={optionsRef}>
            <SettingsView
              inModal
              section={section}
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
