import React, { useLayoutEffect, useRef } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { BarChart3, Blocks, Cpu, ShieldCheck, SlidersHorizontal, X } from "lucide-react";
import type {
  AppPreferences,
  AppPreferencesPatch,
  PluginManifest,
  ProjectRecord,
  ProviderInfo,
  ThemePreference,
} from "../../../shared/src/types.js";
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
  onPluginsChanged?: (plugins: PluginManifest[]) => void;
  onOpenLoom?: () => void;
  onJumpToSchedules?: () => void;
  onOpenUsage?: () => void;
}

const NAV_ITEMS: ReadonlyArray<{
  id: SettingsSection;
  label: string;
  Icon: typeof SlidersHorizontal;
}> = [
  { id: "general", label: "通用与外观", Icon: SlidersHorizontal },
  { id: "engines", label: "模型与引擎", Icon: Cpu },
  { id: "plugins", label: "插件", Icon: Blocks },
  { id: "background", label: "后台与权限", Icon: ShieldCheck },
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
  onPluginsChanged,
  onOpenLoom,
  onJumpToSchedules,
  onOpenUsage,
}: SettingsModalProps) {
  const optionsRef = useRef<HTMLDivElement>(null);
  const activeNavRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    optionsRef.current?.scrollTo({ top: 0 });
  }, [section]);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-settings-mask" />
        <Dialog.Content
          className="vl-settings-panel"
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => {
            if (activeNavRef.current) {
              e.preventDefault();
              activeNavRef.current.focus({ preventScroll: true });
            }
          }}
        >
          <Dialog.Title className="vl-settings-nav-title">设置</Dialog.Title>

          <div className="vl-settings-header">
            <Dialog.Close asChild>
              <button
                type="button"
                className="vl-settings-close"
                aria-label="关闭设置"
                title="关闭 (Esc)"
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
                    ref={active ? activeNavRef : undefined}
                    type="button"
                    className={`vl-settings-nav-cell ${active ? "active" : ""}`}
                    aria-current={active ? "page" : undefined}
                    onClick={() => onChangeSection(id)}
                  >
                    <span className="vl-settings-nav-icon">
                      <Icon size={16} />
                    </span>
                    <span className="vl-settings-nav-label">{label}</span>
                  </button>
                );
              })}
            </div>
            {onOpenUsage && (
              <button
                type="button"
                className="vl-settings-nav-cell vl-settings-nav-shortcut"
                onClick={() => {
                  onOpenChange(false);
                  onOpenUsage();
                }}
              >
                <span className="vl-settings-nav-icon">
                  <BarChart3 size={15} />
                </span>
                <span className="vl-settings-nav-label">用量与统计</span>
              </button>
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
              onPluginsChanged={onPluginsChanged}
              onOpenLoom={() => {
                onOpenChange(false);
                onOpenLoom?.();
              }}
              onJumpToSchedules={() => {
                onOpenChange(false);
                onJumpToSchedules?.();
              }}
            />
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
