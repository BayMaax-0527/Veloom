import type { PromptAttachment } from "@veloom/shared";
import { t } from "@veloom/shared/I18n.js";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { mergePromptAttachments } from "../components/ComposerHelpers.js";
import { pushFloatingToast } from "../components/FloatingToast.js";
import type { SettingsDataTab, SettingsSection } from "../components/SettingsSectionMeta.js";
import type { ProvidersSubTab, SettingsNavigateOptions } from "../components/SettingsView.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";

export function useOverlayModals() {
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteInitialMode, setPaletteInitialMode] = useState<"all" | "content">("all");
  const [paletteInitialQuery, setPaletteInitialQuery] = useState("");
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [onboardingInitialStep, setOnboardingInitialStep] = useState<1 | 2 | 3>(1);
  const [resumeOnboardingAfterSettings, setResumeOnboardingAfterSettings] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  const [settingsProvidersTab, setSettingsProvidersTab] = useState<ProvidersSubTab>("acp");
  const [repairProfileId, setRepairProfileId] = useState<string>();
  useEffect(() => {
    if (!settingsOpen) setRepairProfileId(undefined);
  }, [settingsOpen]);
  const [settingsDataTab, setSettingsDataTab] = useState<SettingsDataTab>("storage");
  const [settingsNavSeq, setSettingsNavSeq] = useState(0);
  const [scopeRequest, requestScope] = useState(0);
  const [settingsLoomDate, setSettingsLoomDate] = useState<string | undefined>(undefined);
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickShowTranscript, setQuickShowTranscript] = useState(false);
  const [quickPinned, setQuickPinned] = useState(false);
  const [previewMessageImage, setPreviewMessageImage] = useState<{ src: string; alt: string } | null>(null);

  const navigateSettings = useCallback((section: SettingsSection, opts?: SettingsNavigateOptions) => {
    setSettingsSection(section);
    setRepairProfileId(opts?.repairProfileId);
    if (opts?.providersTab) setSettingsProvidersTab(opts.providersTab);
    if (opts?.dataTab) setSettingsDataTab(opts.dataTab);
    setSettingsLoomDate(opts?.loomDate);
    setSettingsNavSeq((n) => n + 1);
  }, []);

  const openSettings = useCallback(
    (section: SettingsSection, opts?: SettingsNavigateOptions) => {
      navigateSettings(section, opts);
      setSettingsOpen(true);
    },
    [navigateSettings]
  );

  const openPaletteWith = useCallback((opts?: { mode?: "all" | "content"; query?: string }) => {
    setPaletteInitialMode(opts?.mode ?? "all");
    setPaletteInitialQuery(opts?.query ?? "");
    setPaletteOpen(true);
  }, []);

  const togglePalette = useCallback(() => {
    setPaletteInitialMode("all");
    setPaletteInitialQuery("");
    setPaletteOpen((open) => !open);
  }, []);

  const toggleSettings = useCallback(() => {
    setSettingsOpen((open) => !open);
  }, []);

  return {
    paletteOpen,
    setPaletteOpen,
    paletteInitialMode,
    paletteInitialQuery,
    openPaletteWith,
    togglePalette,
    onboardingOpen,
    setOnboardingOpen,
    onboardingInitialStep,
    setOnboardingInitialStep,
    resumeOnboardingAfterSettings,
    setResumeOnboardingAfterSettings,
    settingsOpen,
    setSettingsOpen,
    settingsSection,
    setSettingsSection,
    settingsProvidersTab,
    repairProfileId,
    settingsDataTab,
    settingsNavSeq,
    scopeRequest,
    requestScope,
    settingsLoomDate,
    setSettingsLoomDate,
    navigateSettings,
    openSettings,
    toggleSettings,
    quickOpen,
    setQuickOpen,
    quickShowTranscript,
    setQuickShowTranscript,
    quickPinned,
    setQuickPinned,
    previewMessageImage,
    setPreviewMessageImage,
  };
}

export function useQuickChatDropHandler(opts: {
  activeProjectPath: string | undefined;
  quickAttachments: PromptAttachment[];
  setQuickAttachments: (next: PromptAttachment[]) => void;
  setQuickOpen: React.Dispatch<React.SetStateAction<boolean>>;
}) {
  const { activeProjectPath, quickAttachments, setQuickAttachments, setQuickOpen } = opts;
  const quickAttachmentsRef = useRef(quickAttachments);
  quickAttachmentsRef.current = quickAttachments;

  return useCallback(
    async (files: FileList | File[], extraPaths: string[] = []) => {
      const arr = Array.from(files ?? []);
      if (arr.length === 0 && extraPaths.length === 0) return;
      setQuickOpen(true);
      const filesApi = tryGetVeloomClient()?.files;
      if (typeof filesApi?.resolveDroppedFiles !== "function") return;
      try {
        const res = await filesApi.resolveDroppedFiles(arr, activeProjectPath, extraPaths);
        const merged = mergePromptAttachments(
          quickAttachmentsRef.current,
          res.attachments ?? [],
          res.warnings ?? []
        );
        quickAttachmentsRef.current = merged.nextAttachments;
        setQuickAttachments(merged.nextAttachments);
        if (merged.added.length > 0) {
          pushFloatingToast(t("ah.quick.attachedFiles", { count: merged.added.length }), { tone: "success" });
        } else if (merged.warning) {
          pushFloatingToast(merged.warning, { tone: "error" });
        }
      } catch (err) {
        pushFloatingToast(err instanceof Error ? err.message : t("ah.quick.attachFailed"), {
          tone: "error",
        });
      }
    },
    [activeProjectPath, setQuickAttachments, setQuickOpen]
  );
}
