import { useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Switch from "@radix-ui/react-switch";
import { ArrowRight, Check, CheckCircle2, FolderOpen, Sparkles, UserCheck } from "lucide-react";
import {
  normalizeLoomiAppearance,
  type AppPreferences,
  type AppPreferencesPatch,
  type LoomDomainScope,
  type ProjectRecord,
  type ProviderInfo,
  type ThemePreference,
  type LoomiAppearancePatch,
} from "@veloom/shared";
import type { CoreOptions } from "@veloom/shared/LoomCoreTypes";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { OnboardingEngineStep } from "./OnboardingEngineStep.js";
import { TimePickerPopover } from "./TimePickerPopover.js";
import { LoomiAvatar, LoomiSwatch } from "./LoomiAvatar.js";
import { LOOMI_MOUTH_CATALOG, LOOMI_PALETTE_CATALOG, LOOMI_SPECIES_CATALOG } from "./LoomiCatalog.js";
import { formatAcceleratorLabel } from "./LoomiShortcut.js";

const FEATURED_SPECIES_IDS = ["miu", "puff", "koko", "pip"] as const;

interface OnboardingWizardProps {
  open: boolean;
  initialStep?: 1 | 2 | 3;
  providers: ProviderInfo[];
  activeProject: ProjectRecord | null;
  themePreference?: ThemePreference;
  onChangeThemePreference?: (next: ThemePreference) => void;
  preferences?: AppPreferences;
  onUpdatePreferences?: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onRefreshProviders?: () => Promise<void>;
  onOpenSettingsProviders: () => void;
  onPickProject: () => Promise<void>;
  onComplete: () => Promise<void>;
  onFirstEnableRun?: () => void;
  onOpenLoomi?: () => void;
  onClose: () => void;
}

export function OnboardingWizard({
  open,
  initialStep = 1,
  providers,
  activeProject,
  themePreference = "system",
  onChangeThemePreference,
  preferences,
  onUpdatePreferences,
  onRefreshProviders,
  onOpenSettingsProviders,
  onPickProject,
  onComplete,
  onFirstEnableRun,
  onOpenLoomi,
  onClose,
}: OnboardingWizardProps) {
  const veloom = useVeloomClient();
  const [step, setStep] = useState<1 | 2 | 3>(initialStep);
  const [loaded, setLoaded] = useState<CoreOptions | null>(null);
  const [ownerName, setOwnerName] = useState("");
  const [enableLoom, setEnableLoom] = useState(false);
  const [reminderMode, setReminderMode] = useState<"instant" | "digest">("digest");
  const [digestTime, setDigestTime] = useState("09:00");
  const [includeWorkspaceInLoom, setIncludeWorkspaceInLoom] = useState(false);
  const [workspaceDomain, setWorkspaceDomain] = useState<LoomDomainScope>("work");

  const [localTheme, setLocalTheme] = useState<ThemePreference>(themePreference);
  const [localFontSize, setLocalFontSize] = useState<number>(preferences?.contentFontSize ?? 14);
  const [localEnterMode, setLocalEnterMode] = useState<"enter" | "cmd_enter">(
    preferences?.enterKeyMode ?? "enter"
  );
  const [localAppearance, setLocalAppearance] = useState(() =>
    normalizeLoomiAppearance(preferences?.loomiAppearance)
  );

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const wasOpenRef = useRef(false);
  const workspaceTouchedForProjectRef = useRef<string | null>(null);
  const activeProjectId = activeProject?.id ?? null;
  const activeProjectIdRef = useRef<string | null>(activeProjectId);
  activeProjectIdRef.current = activeProjectId;

  const readyProviders = useMemo(() => providers.filter((p) => !p.hidden && p.ready), [providers]);
  const featuredSpecies = useMemo(
    () =>
      FEATURED_SPECIES_IDS.map((id) => LOOMI_SPECIES_CATALOG.find((s) => s.id === id)).filter(
        (s): s is NonNullable<typeof s> => Boolean(s)
      ),
    []
  );

  const effectiveTheme = onChangeThemePreference ? themePreference : localTheme;
  const effectiveFontSize = preferences ? preferences.contentFontSize : localFontSize;
  const effectiveEnterMode = preferences ? preferences.enterKeyMode : localEnterMode;
  const appearance = preferences ? normalizeLoomiAppearance(preferences.loomiAppearance) : localAppearance;
  const loomiShortcutLabel = formatAcceleratorLabel(preferences?.globalShortcut ?? "Alt+Space");

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      generation.current++;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    const current = ++generation.current;
    workspaceTouchedForProjectRef.current = null;
    setStep(initialStep);
    setLoaded(null);
    setOwnerName("");
    setEnableLoom(false);
    setReminderMode("digest");
    setDigestTime("09:00");
    setIncludeWorkspaceInLoom(false);
    setError("");
    setSaving(false);
    void veloom.loom2.core
      .overview()
      .then(({ options }) => {
        if (current !== generation.current) return;
        const s = options.selection;
        const pid = activeProjectIdRef.current;
        setOwnerName(s.name ?? "");
        setLoaded(options);
        setEnableLoom(Boolean(options.enabled));
        if (s.automation?.digestTime) {
          setReminderMode("digest");
          setDigestTime(s.automation.digestTime);
        } else if (options.enabled) {
          setReminderMode("instant");
        }
        if (workspaceTouchedForProjectRef.current !== pid) {
          setIncludeWorkspaceInLoom(Boolean(options.enabled) && Boolean(pid) && s.projectIds.includes(pid!));
          setWorkspaceDomain(pid && s.personalProjectIds?.includes(pid) ? "personal" : "work");
        }
      })
      .catch((err) => {
        if (current === generation.current) setError(formatIpcError(err, "读取 Loomi 设置失败"));
      });
  }, [open, initialStep, veloom]);

  useEffect(() => {
    if (!open || !loaded) return;
    if (workspaceTouchedForProjectRef.current === activeProjectId) return;
    const s = loaded.selection;
    setIncludeWorkspaceInLoom(
      Boolean(loaded.enabled) && Boolean(activeProjectId) && s.projectIds.includes(activeProjectId!)
    );
    setWorkspaceDomain(
      activeProjectId && s.personalProjectIds?.includes(activeProjectId) ? "personal" : "work"
    );
  }, [open, activeProjectId, loaded]);

  function handlePatchAppearance(patch: LoomiAppearancePatch) {
    setLocalAppearance((prev) => normalizeLoomiAppearance({ ...prev, ...patch }));
    void onUpdatePreferences?.({ loomiAppearance: patch });
  }

  async function handleFinish(opts?: { skip?: boolean; openLoomiAfter?: boolean }) {
    const skip = Boolean(opts?.skip);
    const openLoomiAfter = Boolean(opts?.openLoomiAfter);
    const current = generation.current;
    setSaving(true);
    setError("");
    let triggerFirstRun = false;
    try {
      if (!skip) {
        const wantsLoom = enableLoom || (Boolean(activeProject) && includeWorkspaceInLoom);
        if (wantsLoom) {
          if (!loaded) throw new Error("尚未读取当前选择，可以稍后设置");
          const firstEnable = !loaded.enabled;
          if (!loaded.enabled) {
            await veloom.loom2.core.setEnabled(true);
          }
          const refreshed = await veloom.loom2.core.overview();
          const targetOptions = refreshed.options;
          if (current === generation.current) setLoaded(targetOptions);
          if (targetOptions.scopeIssue) throw new Error("部分来源已变化，请在 Loomi 视野中核对后再调整。");
          const { selection } = targetOptions;
          const includeWorkspace = Boolean(activeProject) && includeWorkspaceInLoom;
          const ids = (previous: string[], include: boolean) =>
            !activeProject
              ? previous
              : [...previous.filter((id) => id !== activeProject.id), ...(include ? [activeProject.id] : [])];
          const { digestTime: _prevDigest, ...baseAutomation } = selection.automation ?? {
            cadence: "manual" as const,
            events: false,
            notifications: false,
            independent: false,
          };
          const nextAutomation =
            reminderMode === "digest" ? { ...baseAutomation, digestTime } : baseAutomation;
          await veloom.loom2.core.configure(
            {
              ...selection,
              name: ownerName.trim(),
              automation: nextAutomation,
              captures: firstEnable ? true : selection.captures,
              autoProjectChats: firstEnable
                ? (selection.autoProjectChats ?? true)
                : selection.autoProjectChats,
              projectIds: ids(selection.projectIds, includeWorkspace),
              officeProjectIds: selection.officeProjectIds?.filter(
                (id) => id !== activeProject?.id || includeWorkspaceInLoom
              ),
              personalProjectIds: ids(
                selection.personalProjectIds ?? [],
                includeWorkspace && workspaceDomain === "personal"
              ),
            },
            targetOptions.revision
          );
          triggerFirstRun =
            firstEnable &&
            !targetOptions.unavailable &&
            !preferences?.loomBackgroundDeferred &&
            readyProviders.length > 0 &&
            (includeWorkspace || selection.projectIds.length > 0);
        } else {
          const trimmedOwner = ownerName.trim();
          if (loaded && trimmedOwner && trimmedOwner !== (loaded.selection.name ?? "").trim()) {
            await veloom.loom2.core.configure({ ...loaded.selection, name: trimmedOwner }, loaded.revision);
          }
          if (loaded?.enabled) {
            await veloom.loom2.core.setEnabled(false);
          }
        }
      }
      if (current === generation.current) {
        await onComplete();
        if (triggerFirstRun) onFirstEnableRun?.();
        if (openLoomiAfter && !skip) onOpenLoomi?.();
      }
    } catch (err) {
      if (current === generation.current) setError(formatIpcError(err, "保存引导设置失败"));
    } finally {
      if (current === generation.current) setSaving(false);
    }
  }

  const domainEnabled = Boolean(activeProject) && includeWorkspaceInLoom;
  const currentSpeciesName = LOOMI_SPECIES_CATALOG.find((s) => s.id === appearance.species)?.name ?? "云猫";
  const currentPaletteLabel =
    LOOMI_PALETTE_CATALOG.find((p) => p.id === appearance.palette)?.label ?? "海雾蓝";

  const panelProps = (id: 1 | 2 | 3) => ({
    className: `vl-onboarding-panel${step === id ? " is-active" : ""}`,
    "aria-hidden": step === id ? undefined : true,
    inert: step === id ? undefined : true,
  });

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && !saving && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-dialog-overlay vl-onboarding-overlay" />
        <Dialog.Content
          className="vl-dialog-content vl-onboarding-modal"
          aria-describedby={undefined}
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
          <div className="vl-onboarding-topbar">
            <div className="vl-onboarding-steps" role="tablist" aria-label="引导步骤">
              {[
                { id: 1 as const, label: "连接引擎" },
                { id: 2 as const, label: "工作区与偏好" },
                { id: 3 as const, label: "Loomi 设置" },
              ].map((item) => {
                const isActive = step === item.id;
                const isDone = step > item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    className={`vl-onboarding-step-pill${isActive ? " is-active" : ""}${isDone ? " is-done" : ""}`}
                    disabled={saving}
                    onClick={() => setStep(item.id)}
                  >
                    <span className="vl-onboarding-step-num" aria-hidden="true">
                      {isDone ? <Check size={10} strokeWidth={2.5} /> : item.id}
                    </span>
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              className="vl-modal-text-btn"
              disabled={saving}
              onClick={() => void handleFinish({ skip: true })}
            >
              跳过
            </button>
          </div>

          <div className="vl-onboarding-stage">
            <section {...panelProps(1)}>
              <OnboardingEngineStep
                active={step === 1}
                providers={providers}
                preferences={preferences}
                onUpdatePreferences={onUpdatePreferences}
                onRefreshProviders={onRefreshProviders}
                onOpenSettingsProviders={onOpenSettingsProviders}
                onSavingChange={setSaving}
                onClose={onClose}
              />
            </section>

            <section {...panelProps(2)}>
              <div className="vl-onboarding-head">
                {step === 2 ? (
                  <>
                    <Dialog.Title className="vl-onboarding-title">工作区与基础偏好</Dialog.Title>
                    <Dialog.Description className="vl-onboarding-desc">
                      选一个本地项目文件夹，顺手定好外观、字号与发送习惯，全部留在本地。
                    </Dialog.Description>
                  </>
                ) : (
                  <>
                    <h2 className="vl-onboarding-title">工作区与基础偏好</h2>
                    <p className="vl-onboarding-desc">
                      选一个本地项目文件夹，顺手定好外观、字号与发送习惯，全部留在本地。
                    </p>
                  </>
                )}
              </div>

              <div className="vl-onboarding-group">
                <div className="vl-onboarding-row is-compact">
                  <span
                    className={`vl-onboarding-icon-badge${activeProject ? " is-ok" : ""}`}
                    aria-hidden="true"
                  >
                    {activeProject ? <CheckCircle2 size={16} /> : <FolderOpen size={16} />}
                  </span>
                  <div className="vl-onboarding-row-copy">
                    <div className="vl-onboarding-row-title">
                      {activeProject ? activeProject.name : "选择本地工作区文件夹"}
                    </div>
                    <p
                      className={`vl-onboarding-row-sub${activeProject ? " is-mono" : ""}`}
                      title={activeProject?.path}
                    >
                      {activeProject ? activeProject.path : "文档、导图与交付物直接存在这里，绝不静默上传"}
                    </p>
                  </div>
                  <button
                    type="button"
                    className={`vl-modal-pill-btn vl-onboarding-row-btn${activeProject ? "" : " is-primary"}`}
                    onClick={() => void onPickProject()}
                  >
                    <FolderOpen size={13} />
                    <span>{activeProject ? "更换" : "选择文件夹…"}</span>
                  </button>
                </div>

                <div className={`vl-onboarding-row is-compact${activeProject ? "" : " is-disabled"}`}>
                  <div className="vl-onboarding-row-copy">
                    <div className="vl-onboarding-row-title">让 Loomi 关注此工作区</div>
                    <p className="vl-onboarding-row-sub">仅按授权梳理进展，工作与个人域严格隔离</p>
                  </div>
                  <div className="vl-onboarding-inline-controls">
                    <div className="vl-onboarding-segmented" role="tablist" aria-label="工作区归属域">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={workspaceDomain === "work"}
                        className="vl-onboarding-seg-tab"
                        disabled={!domainEnabled}
                        onClick={() => setWorkspaceDomain("work")}
                      >
                        工作
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={workspaceDomain === "personal"}
                        className="vl-onboarding-seg-tab"
                        disabled={!domainEnabled}
                        onClick={() => setWorkspaceDomain("personal")}
                      >
                        个人
                      </button>
                    </div>
                    <Switch.Root
                      className="vl-switch"
                      aria-label="将该工作区纳入 Loomi 视野"
                      checked={Boolean(activeProject) && includeWorkspaceInLoom}
                      disabled={saving || !loaded || !activeProject}
                      onCheckedChange={(checked) => {
                        workspaceTouchedForProjectRef.current = activeProjectId;
                        setIncludeWorkspaceInLoom(checked);
                        if (checked) setEnableLoom(true);
                      }}
                    >
                      <Switch.Thumb className="vl-switch-thumb" />
                    </Switch.Root>
                  </div>
                </div>
              </div>

              <div className="vl-onboarding-group">
                <div className="vl-onboarding-row is-compact">
                  <div className="vl-onboarding-row-title">界面外观</div>
                  <div className="vl-onboarding-segmented" role="tablist" aria-label="界面外观">
                    {(
                      [
                        { id: "light", label: "浅色" },
                        { id: "dark", label: "深色" },
                        { id: "system", label: "跟随系统" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        role="tab"
                        aria-selected={effectiveTheme === opt.id}
                        className="vl-onboarding-seg-tab"
                        onClick={() => {
                          setLocalTheme(opt.id);
                          onChangeThemePreference?.(opt.id);
                        }}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="vl-onboarding-row is-compact">
                  <div className="vl-onboarding-row-copy">
                    <div className="vl-onboarding-row-title">正文字号</div>
                    <p className="vl-onboarding-row-sub">对话正文与文档阅读字号</p>
                  </div>
                  <div className="vl-onboarding-segmented" role="tablist" aria-label="正文字号">
                    {[13, 14, 15, 16].map((sz) => (
                      <button
                        key={sz}
                        type="button"
                        role="tab"
                        aria-selected={effectiveFontSize === sz}
                        className="vl-onboarding-seg-tab"
                        onClick={() => {
                          setLocalFontSize(sz);
                          void onUpdatePreferences?.({ contentFontSize: sz });
                        }}
                      >
                        {sz}px
                      </button>
                    ))}
                  </div>
                </div>

                <div className="vl-onboarding-row is-compact">
                  <div className="vl-onboarding-row-copy">
                    <div className="vl-onboarding-row-title">发送消息快捷键</div>
                    <p className="vl-onboarding-row-sub">
                      {effectiveEnterMode === "enter"
                        ? "Enter 发送，Shift + Enter 换行"
                        : "⌘Enter 发送，Enter 换行"}
                    </p>
                  </div>
                  <div className="vl-onboarding-segmented" role="tablist" aria-label="发送消息快捷键">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={effectiveEnterMode === "enter"}
                      className="vl-onboarding-seg-tab"
                      onClick={() => {
                        setLocalEnterMode("enter");
                        void onUpdatePreferences?.({ enterKeyMode: "enter" });
                      }}
                    >
                      Enter
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={effectiveEnterMode === "cmd_enter"}
                      className="vl-onboarding-seg-tab"
                      onClick={() => {
                        setLocalEnterMode("cmd_enter");
                        void onUpdatePreferences?.({ enterKeyMode: "cmd_enter" });
                      }}
                    >
                      ⌘Enter
                    </button>
                  </div>
                </div>
              </div>
            </section>

            <section {...panelProps(3)}>
              <div className="vl-onboarding-head">
                {step === 3 ? (
                  <>
                    <Dialog.Title className="vl-onboarding-title">遇见你的 Loomi</Dialog.Title>
                    <Dialog.Description className="vl-onboarding-desc">
                      挑一个喜欢的灵体伙伴，定好提醒节奏，随时按{" "}
                      <kbd className="vl-onboarding-kbd">{loomiShortcutLabel}</kbd> 呼出小窗。
                    </Dialog.Description>
                  </>
                ) : (
                  <>
                    <h2 className="vl-onboarding-title">遇见你的 Loomi</h2>
                    <p className="vl-onboarding-desc">
                      挑一个喜欢的灵体伙伴，定好提醒节奏，随时按{" "}
                      <kbd className="vl-onboarding-kbd">{loomiShortcutLabel}</kbd> 呼出小窗。
                    </p>
                  </>
                )}
              </div>

              <div className="vl-onboarding-group vl-onboarding-loomi-card">
                <div className="vl-onboarding-loomi-stage">
                  <div className="vl-onboarding-loomi-preview">
                    <LoomiAvatar
                      species={appearance.species}
                      palette={appearance.palette}
                      mouth={appearance.mouth}
                      size={52}
                      showShadow={false}
                    />
                    <span className="vl-onboarding-loomi-caption">
                      {currentSpeciesName} · {currentPaletteLabel}
                    </span>
                  </div>

                  <div className="vl-onboarding-loomi-picker">
                    <div
                      className="vl-onboarding-species-grid"
                      role="radiogroup"
                      aria-label="选择 Loomi 灵体物种"
                    >
                      {featuredSpecies.map((sp) => {
                        const active = appearance.species === sp.id;
                        return (
                          <button
                            key={sp.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            className={`vl-onboarding-species-btn${active ? " is-active" : ""}`}
                            onClick={() => handlePatchAppearance({ species: sp.id })}
                          >
                            <LoomiAvatar
                              species={sp.id}
                              palette={appearance.palette}
                              mouth={appearance.mouth}
                              size={26}
                              showShadow={false}
                              animated={false}
                            />
                            <span>{sp.name}</span>
                          </button>
                        );
                      })}
                    </div>

                    <div className="vl-onboarding-loomi-bar">
                      <div className="vl-onboarding-swatches" role="radiogroup" aria-label="选择 Loomi 配色">
                        {LOOMI_PALETTE_CATALOG.map((pal) => (
                          <button
                            key={pal.id}
                            type="button"
                            role="radio"
                            aria-checked={appearance.palette === pal.id}
                            aria-label={pal.label}
                            title={pal.label}
                            className="vl-onboarding-swatch-btn"
                            onClick={() => handlePatchAppearance({ palette: pal.id })}
                          >
                            <LoomiSwatch palette={pal.id} selected={appearance.palette === pal.id} />
                          </button>
                        ))}
                      </div>

                      <div className="vl-onboarding-segmented" role="tablist" aria-label="选择 Loomi 表情">
                        {LOOMI_MOUTH_CATALOG.map((m) => (
                          <button
                            key={m.id}
                            type="button"
                            role="tab"
                            aria-selected={appearance.mouth === m.id}
                            className="vl-onboarding-seg-tab"
                            onClick={() => handlePatchAppearance({ mouth: m.id })}
                          >
                            {m.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div className="vl-onboarding-group">
                <div className="vl-onboarding-row is-compact">
                  <div className="vl-onboarding-row-copy">
                    <div className="vl-onboarding-row-title">启用 Loomi 主动整理</div>
                    <p className="vl-onboarding-row-sub">
                      {preferences?.loomBackgroundDeferred
                        ? "模型整理已暂停，可稍后在「设置 → Loomi」选择整理模型"
                        : "仅处理授权来源，任何外发消息与邮件均需本人签发"}
                    </p>
                  </div>
                  <Switch.Root
                    className="vl-switch"
                    aria-label="启用 Loomi"
                    checked={enableLoom}
                    disabled={saving || !loaded}
                    onCheckedChange={(checked) => {
                      setEnableLoom(checked);
                      if (!checked) setIncludeWorkspaceInLoom(false);
                    }}
                  >
                    <Switch.Thumb className="vl-switch-thumb" />
                  </Switch.Root>
                </div>

                <div className={`vl-onboarding-row is-compact${enableLoom ? "" : " is-disabled"}`}>
                  <div className="vl-onboarding-row-title">提醒节拍</div>
                  <div className="vl-onboarding-inline-controls">
                    <div className="vl-onboarding-segmented" role="tablist" aria-label="提醒节拍">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={reminderMode === "instant"}
                        className="vl-onboarding-seg-tab"
                        disabled={!enableLoom || saving}
                        onClick={() => setReminderMode("instant")}
                      >
                        及时提醒
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={reminderMode === "digest"}
                        className="vl-onboarding-seg-tab"
                        disabled={!enableLoom || saving}
                        onClick={() => setReminderMode("digest")}
                      >
                        每日汇总
                      </button>
                    </div>
                    {reminderMode === "digest" && (
                      <TimePickerPopover
                        ariaLabel="每日汇总时间"
                        value={digestTime}
                        disabled={!enableLoom || saving}
                        onChange={setDigestTime}
                      />
                    )}
                  </div>
                </div>

                <div className="vl-onboarding-row is-compact">
                  <label htmlFor="vl-onboarding-owner-name" className="vl-onboarding-row-title">
                    怎么称呼你 <span className="vl-onboarding-optional">（可选）</span>
                  </label>
                  <input
                    id="vl-onboarding-owner-name"
                    type="text"
                    className="vl-onboarding-input is-inline"
                    placeholder="留空也可以，随时对话告诉它"
                    value={ownerName}
                    disabled={saving || !loaded}
                    onChange={(e) => setOwnerName(e.target.value)}
                  />
                </div>
              </div>
            </section>
          </div>

          {error && (
            <div role="alert" className="error-banner">
              {error}
            </div>
          )}

          <div className="vl-onboarding-footer">
            {step === 1 ? (
              <span className="vl-onboarding-footer-hint">
                {readyProviders.length > 0 ? "引擎已就绪 · 下一步选工作区与偏好" : "也可暂不配置，先看看界面"}
              </span>
            ) : (
              <button
                type="button"
                className="vl-modal-pill-btn vl-onboarding-nav-btn"
                disabled={saving}
                onClick={() => setStep((s) => (s === 3 ? 2 : 1))}
              >
                上一步
              </button>
            )}

            <div className="vl-onboarding-footer-actions">
              {step === 1 && (
                <button
                  type="button"
                  className="vl-modal-pill-btn is-primary vl-onboarding-nav-btn"
                  disabled={saving}
                  onClick={() => setStep(2)}
                >
                  <span>{readyProviders.length > 0 ? "下一步" : "暂不配置，继续"}</span>
                  <ArrowRight size={14} />
                </button>
              )}
              {step === 2 && (
                <button
                  type="button"
                  className="vl-modal-pill-btn is-primary vl-onboarding-nav-btn"
                  onClick={() => setStep(3)}
                >
                  <span>{activeProject ? "下一步：Loomi 设置" : "稍后选目录，继续"}</span>
                  <ArrowRight size={14} />
                </button>
              )}
              {step === 3 && (
                <>
                  {enableLoom && (
                    <button
                      type="button"
                      className="vl-modal-pill-btn vl-onboarding-nav-btn"
                      disabled={saving}
                      onClick={() => void handleFinish({ openLoomiAfter: false })}
                    >
                      先去对话
                    </button>
                  )}
                  <button
                    type="button"
                    className="vl-modal-pill-btn is-primary vl-onboarding-nav-btn"
                    disabled={saving}
                    onClick={() => void handleFinish({ openLoomiAfter: enableLoom })}
                  >
                    {activeProject ? <UserCheck size={14} /> : <Sparkles size={14} />}
                    <span>{saving ? "正在保存…" : enableLoom ? "和 Loomi 打个招呼" : "完成并开始使用"}</span>
                  </button>
                </>
              )}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
