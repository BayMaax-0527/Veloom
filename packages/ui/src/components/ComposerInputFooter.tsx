import type {
  EnterKeyMode,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  TurnSteerMode,
} from "@veloom/shared";
import { ArrowUp, CircleStop, CornerDownLeft, SendHorizontal, ShieldCheck, Square } from "lucide-react";
import type React from "react";
import { useT } from "../app/UseLocale.js";
import { ComposerAddMenu } from "./ComposerMenus.js";
import { MinimizedQuestionPill, PlanModeChip } from "./ComposerWorkflowControls.js";
import { EnginePicker } from "./EnginePicker.js";
import { LoomiNavIcon } from "./LoomiNavIcon.js";
import { SpeechMicButton, SpeechVoiceCapsule } from "./SpeechVoiceBar.js";
import type { SpeechRecorderController } from "./UseSpeechRecorder.js";

export interface ComposerInputAreaProps {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  value: string;
  placeholder?: string;
  projectRoot: string | null;
  isStreaming: boolean;
  sending: boolean;
  canSend: boolean;
  canQueue: boolean;
  enterKeyMode: EnterKeyMode;
  addOpen: boolean;
  setAddOpen: React.Dispatch<React.SetStateAction<boolean>>;
  onBeforeOpenAdd: () => void;
  onPickLocalFiles: () => void;
  onTriggerShortcut: (prefix: "@" | "/") => void;
  onInputChange: (next: string, caret: number) => void;
  onCaretChange: (caret: number) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  providers: ProviderInfo[];
  providerId: ProviderId;
  config: ProviderConfigState | null;
  selectedModelId: string | null;
  selectedThoughtLevel: string | null;
  selectedModeId: string | null;
  loadingConfig: boolean;
  onSelectProvider: (id: ProviderId) => void;
  onSelectModel: (modelId: string) => void;
  onSelectThoughtLevel: (level: string) => void;
  onSelectMode?: (modeId: string) => void;
  onOpenEngineSettings?: () => void;
  speech: SpeechRecorderController;
  isSpeechCapsuleActive: boolean;
  onSend: () => void;
  onQueueSend?: (modeOverride?: "steer" | "queue") => void;
  onCancel: () => void;
  planMode?: boolean;
  onTogglePlanMode?: () => void;
  onExitPlanMode?: () => void;
  teamMode?: boolean;
  onToggleTeamMode?: () => void;
  privacyProtected?: boolean;
  onTogglePrivacyProtected?: () => void;
  minimizedQuestion?: boolean;
  onReopenQuestion?: () => void;
  busySubmitMode?: "steer" | "queue";
  steerMode?: TurnSteerMode;
}

export function ComposerQuickBarRow(
  props: ComposerInputAreaProps & {
    quickBarExpanded: boolean;
    quickOptionsSlot?: React.ReactNode;
    quickCollapseSlot?: React.ReactNode;
  }
) {
  const {
    textareaRef,
    value,
    placeholder,
    projectRoot,
    isStreaming,
    sending,
    canSend,
    enterKeyMode,
    addOpen,
    setAddOpen,
    onBeforeOpenAdd,
    onPickLocalFiles,
    onTriggerShortcut,
    onInputChange,
    onCaretChange,
    onKeyDown,
    onPaste,
    providers,
    providerId,
    config,
    selectedModelId,
    selectedThoughtLevel,
    selectedModeId,
    loadingConfig,
    onSelectProvider,
    onSelectModel,
    onSelectThoughtLevel,
    onSelectMode,
    onOpenEngineSettings,
    speech,
    isSpeechCapsuleActive,
    onSend,
    onCancel,
    quickBarExpanded,
    quickOptionsSlot,
    quickCollapseSlot,
  } = props;
  const { t } = useT();

  return (
    <div className={`vl-quick-bar-row${quickBarExpanded ? " is-expanded" : ""}`}>
      <div className="vl-quick-bar-add">
        <ComposerAddMenu
          open={addOpen}
          onOpenChange={setAddOpen}
          onBeforeOpen={onBeforeOpenAdd}
          disabled={isStreaming}
          buttonClassName="composer-tool-btn is-primary-add"
          iconSize={15}
          onPickLocalFiles={onPickLocalFiles}
          onTriggerShortcut={onTriggerShortcut}
        />
      </div>

      <textarea
        ref={textareaRef}
        rows={1}
        className="composer-textarea vl-quick-bar-input"
        aria-label={t("composer.quickInputAria")}
        placeholder={
          placeholder ?? (projectRoot ? t("composer.placeholderProject") : t("composer.placeholderEmpty"))
        }
        value={value}
        onChange={(e) => onInputChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
        onSelect={(e) => onCaretChange((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
      />

      <div className={`vl-quick-bar-actions${isSpeechCapsuleActive ? " is-speech-active" : ""}`}>
        {!isSpeechCapsuleActive && (
          <>
            <EnginePicker
              providers={providers}
              providerId={providerId}
              config={config}
              selectedModelId={selectedModelId}
              selectedThoughtLevel={selectedThoughtLevel}
              selectedModeId={selectedModeId}
              loadingConfig={loadingConfig}
              disabled={isStreaming}
              compact
              onSelectProvider={onSelectProvider}
              onSelectModel={onSelectModel}
              onSelectThoughtLevel={onSelectThoughtLevel}
              onSelectMode={onSelectMode}
              onOpenEngineSettings={onOpenEngineSettings}
            />
            {quickOptionsSlot}
          </>
        )}
        {isSpeechCapsuleActive ? (
          <SpeechVoiceCapsule speech={speech} size="bar" />
        ) : (
          <SpeechMicButton speech={speech} compact disabled={sending} />
        )}
        {isStreaming ? (
          <button
            type="button"
            className="composer-send-circle vl-quick-bar-send is-stop"
            title={t("composer.stopAria")}
            aria-label={t("composer.stopAria")}
            onClick={onCancel}
          >
            <Square size={11} fill="currentColor" />
          </button>
        ) : (
          <button
            type="button"
            className="composer-send-circle vl-quick-bar-send"
            title={enterKeyMode === "cmd_enter" ? t("composer.sendCmdEnter") : t("composer.sendEnter")}
            aria-label={t("common.send")}
            disabled={!canSend}
            onClick={onSend}
          >
            <ArrowUp size={15} strokeWidth={2.2} />
          </button>
        )}
        {quickCollapseSlot}
      </div>
    </div>
  );
}

export function ComposerStandardInput(
  props: ComposerInputAreaProps & {
    isQuickPanel: boolean;
    acceptDocumentDrop: boolean;
    dragActive: boolean;
    loomEnabled?: boolean;
    loomReferenceEnabled: boolean;
    onToggleLoomReference?: () => void;
  }
) {
  const {
    textareaRef,
    value,
    placeholder,
    projectRoot,
    isStreaming,
    sending,
    canSend,
    canQueue,
    enterKeyMode,
    addOpen,
    setAddOpen,
    onBeforeOpenAdd,
    onPickLocalFiles,
    onTriggerShortcut,
    onInputChange,
    onCaretChange,
    onKeyDown,
    onPaste,
    providers,
    providerId,
    config,
    selectedModelId,
    selectedThoughtLevel,
    selectedModeId,
    loadingConfig,
    onSelectProvider,
    onSelectModel,
    onSelectThoughtLevel,
    onSelectMode,
    onOpenEngineSettings,
    speech,
    isSpeechCapsuleActive,
    onSend,
    onQueueSend,
    onCancel,
    planMode = false,
    onTogglePlanMode,
    onExitPlanMode,
    teamMode = false,
    onToggleTeamMode,
    privacyProtected = false,
    onTogglePrivacyProtected,
    minimizedQuestion = false,
    onReopenQuestion,
    busySubmitMode,
    steerMode = "inject",
    isQuickPanel,
    acceptDocumentDrop,
    dragActive,
    loomEnabled = true,
    loomReferenceEnabled,
    onToggleLoomReference,
  } = props;
  const { t } = useT();

  const resolvedPlaceholder =
    placeholder ??
    (isStreaming && busySubmitMode === "queue"
      ? enterKeyMode === "cmd_enter"
        ? t("aw.busy.queuePlaceholderCmdEnter")
        : t("aw.busy.queuePlaceholderEnter")
      : projectRoot
        ? t("composer.standardPlaceholderProject")
        : t("composer.placeholderEmpty"));

  return (
    <>
      <textarea
        ref={textareaRef}
        className="composer-textarea"
        aria-label={t("composer.inputAria")}
        placeholder={resolvedPlaceholder}
        value={value}
        onChange={(e) => onInputChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
        onSelect={(e) => onCaretChange((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
      />

      <div className="composer-footer">
        <div className="composer-tools-left">
          <ComposerAddMenu
            open={addOpen}
            onOpenChange={setAddOpen}
            onBeforeOpen={onBeforeOpenAdd}
            disabled={isStreaming && !onQueueSend && !onTogglePlanMode && !onToggleTeamMode}
            attachDisabled={isStreaming && !onQueueSend}
            buttonClassName="composer-tool-btn is-primary-add"
            iconSize={15}
            onPickLocalFiles={onPickLocalFiles}
            onTriggerShortcut={onTriggerShortcut}
            planMode={planMode}
            onTogglePlanMode={onTogglePlanMode}
            teamMode={teamMode}
            onToggleTeamMode={onToggleTeamMode}
          />
          {planMode && onExitPlanMode && <PlanModeChip active={planMode} onExit={onExitPlanMode} />}
          {minimizedQuestion && onReopenQuestion && (
            <MinimizedQuestionPill visible={minimizedQuestion} onReopen={onReopenQuestion} />
          )}
          {onToggleLoomReference && (
            <button
              type="button"
              role="switch"
              aria-checked={loomReferenceEnabled}
              aria-label="Loomi"
              className={`lv2-composer-loom-switch${loomReferenceEnabled ? " is-active" : ""}`}
              disabled={!loomEnabled || !projectRoot || isStreaming}
              title={loomReferenceEnabled ? t("composer.loomTooltipOn") : t("composer.loomTooltipOff")}
              onClick={onToggleLoomReference}
            >
              <LoomiNavIcon size={14} />
              <span className="lv2-composer-loom-switch-label">Loomi</span>
              <span className="lv2-composer-loom-switch-track" aria-hidden="true">
                <span className="lv2-composer-loom-switch-thumb" />
              </span>
            </button>
          )}
          {onTogglePrivacyProtected && (
            <button
              type="button"
              role="switch"
              aria-checked={privacyProtected}
              aria-label={t("composer.privacyAria")}
              className={`lv2-composer-loom-switch${privacyProtected ? " is-active" : ""}`}
              disabled={isStreaming}
              title={privacyProtected ? t("composer.privacyTooltipOn") : t("composer.privacyTooltipOff")}
              onClick={onTogglePrivacyProtected}
            >
              <ShieldCheck size={14} />
              <span className="lv2-composer-loom-switch-label">{t("composer.privacyLabel")}</span>
              <span className="lv2-composer-loom-switch-track" aria-hidden="true">
                <span className="lv2-composer-loom-switch-thumb" />
              </span>
            </button>
          )}
          {!acceptDocumentDrop && dragActive && (
            <span className="composer-path">{t("composer.dropFilesHint")}</span>
          )}
        </div>

        <div className={`composer-controls-right${isSpeechCapsuleActive ? " is-speech-active" : ""}`}>
          <EnginePicker
            providers={providers}
            providerId={providerId}
            config={config}
            selectedModelId={selectedModelId}
            selectedThoughtLevel={selectedThoughtLevel}
            selectedModeId={selectedModeId}
            loadingConfig={loadingConfig}
            disabled={isStreaming}
            compact={isQuickPanel}
            onSelectProvider={onSelectProvider}
            onSelectModel={onSelectModel}
            onSelectThoughtLevel={onSelectThoughtLevel}
            onSelectMode={onSelectMode}
            onOpenEngineSettings={onOpenEngineSettings}
          />

          {isSpeechCapsuleActive ? (
            <SpeechVoiceCapsule speech={speech} size={isQuickPanel ? "panel" : "default"} />
          ) : (
            <SpeechMicButton speech={speech} disabled={sending} />
          )}

          {isStreaming ? (
            <>
              {canQueue && (
                <button
                  type="button"
                  className="composer-send-circle is-queue"
                  title={
                    busySubmitMode === "steer"
                      ? steerMode === "interrupt_restart"
                        ? t("aw.busy.interruptTooltip")
                        : t("aw.busy.steerTooltip")
                      : busySubmitMode === "queue"
                        ? t("aw.busy.queueTooltip")
                        : t("composer.queueTooltip")
                  }
                  aria-label={
                    busySubmitMode === "steer"
                      ? steerMode === "interrupt_restart"
                        ? t("aw.busy.interruptAria")
                        : t("aw.busy.steerAria")
                      : busySubmitMode === "queue"
                        ? t("aw.busy.queueAria")
                        : t("composer.queueAria")
                  }
                  onClick={() => onQueueSend?.()}
                >
                  {busySubmitMode === "steer" ? (
                    steerMode === "interrupt_restart" ? (
                      <CircleStop size={14} strokeWidth={2.1} />
                    ) : (
                      <SendHorizontal size={14} strokeWidth={2.1} />
                    )
                  ) : (
                    <CornerDownLeft size={14} strokeWidth={2.2} />
                  )}
                </button>
              )}
              <button
                type="button"
                className="composer-send-circle is-stop"
                title={t("composer.stopAria")}
                aria-label={t("composer.stopAria")}
                onClick={onCancel}
              >
                <Square size={12} fill="currentColor" />
              </button>
            </>
          ) : (
            <button
              type="button"
              className="composer-send-circle"
              title={enterKeyMode === "cmd_enter" ? t("composer.sendCmdEnter") : t("composer.sendEnter")}
              aria-label={t("common.send")}
              disabled={!canSend}
              onClick={onSend}
            >
              <ArrowUp size={16} strokeWidth={2.2} />
            </button>
          )}
        </div>
      </div>
    </>
  );
}
