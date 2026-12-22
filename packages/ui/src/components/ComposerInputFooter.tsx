import type React from "react";
import { ArrowUp, CornerDownLeft, Square } from "lucide-react";
import type {
  EnterKeyMode,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
} from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { ComposerAddMenu } from "./ComposerMenus.js";
import { EnginePicker } from "./EnginePicker.js";
import { SpeechMicButton, SpeechVoiceCapsule } from "./SpeechVoiceBar.js";
import type { SpeechRecorderController } from "./UseSpeechRecorder.js";
import { LoomiNavIcon } from "./LoomiNavIcon.js";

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
  webSearchSlot?: React.ReactNode;
  onSend: () => void;
  onQueueSend?: () => void;
  onCancel: () => void;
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
            title="停止生成"
            aria-label="停止生成"
            onClick={onCancel}
          >
            <Square size={11} fill="currentColor" />
          </button>
        ) : (
          <button
            type="button"
            className="composer-send-circle vl-quick-bar-send"
            title={enterKeyMode === "cmd_enter" ? "发送 (⌘+Enter)" : "发送 (Enter)"}
            aria-label="发送"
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
    webSearchSlot,
    onSend,
    onQueueSend,
    onCancel,
    isQuickPanel,
    acceptDocumentDrop,
    dragActive,
    loomReferenceEnabled,
    onToggleLoomReference,
  } = props;

  return (
    <>
      <textarea
        ref={textareaRef}
        className="composer-textarea"
        aria-label="对话输入"
        placeholder={
          placeholder ??
          (projectRoot ? "描述任务，@ 引用文件，/ 选择技能…" : "输入你的问题，或直接拖入文件开始对话…")
        }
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
            disabled={isStreaming}
            buttonClassName="composer-tool-btn is-primary-add"
            iconSize={15}
            onPickLocalFiles={onPickLocalFiles}
            onTriggerShortcut={onTriggerShortcut}
          />
          {onToggleLoomReference && (
            <button
              type="button"
              role="switch"
              aria-checked={loomReferenceEnabled}
              aria-label="Loomi"
              className={`lv2-composer-loom-switch${loomReferenceEnabled ? " is-active" : ""}`}
              disabled={!projectRoot || isStreaming}
              title={
                loomReferenceEnabled
                  ? "对话可按需查询本项目获准的 Loomi 记忆与工作进展，结果会提供给当前模型。纳入本对话发言可在 Loomi 视野中调整。"
                  : "开启后，当前模型可以按需查询本项目获准的 Loomi 记忆与工作进展。手动附件不受影响。"
              }
              onClick={onToggleLoomReference}
            >
              <LoomiNavIcon size={14} />
              <span className="lv2-composer-loom-switch-label">Loomi</span>
              <span className="lv2-composer-loom-switch-track" aria-hidden="true">
                <span className="lv2-composer-loom-switch-thumb" />
              </span>
            </button>
          )}
          {webSearchSlot}
          {!acceptDocumentDrop && dragActive && (
            <span className="composer-path">松开鼠标以添加文件或文件夹</span>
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
                  title="排队发送（本轮回复完成后自动发送）"
                  aria-label="排队发送"
                  onClick={onQueueSend}
                >
                  <CornerDownLeft size={14} strokeWidth={2.2} />
                </button>
              )}
              <button
                type="button"
                className="composer-send-circle is-stop"
                title="停止生成"
                aria-label="停止生成"
                onClick={onCancel}
              >
                <Square size={12} fill="currentColor" />
              </button>
            </>
          ) : (
            <button
              type="button"
              className="composer-send-circle"
              title={enterKeyMode === "cmd_enter" ? "发送 (⌘+Enter)" : "发送 (Enter)"}
              aria-label="发送"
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
