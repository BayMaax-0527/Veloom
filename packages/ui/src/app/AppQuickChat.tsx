import type React from "react";
import { useState } from "react";
import { CheckSquare, ChevronRight, Expand, FileText, Minimize2, Pin, PinOff, Wand2, X } from "lucide-react";
import type {
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  SessionRecord,
} from "../../../shared/src/Types.js";
import { MindMapBranchLabel } from "../components/mindmap/MindMapBranchSelection.js";
import { extractDroppedPayload } from "../components/ChatAttachments.js";
import { QuickConversationOptions } from "../components/QuickConversationOptions.js";
import { VeloomBrandMark } from "../components/VeloomBrandMark.js";
import type { QuickSourceItem } from "./AppTypes.js";
import { useT } from "./UseLocale.js";

export interface AppQuickChatProps {
  quickRootRef: React.RefObject<HTMLDivElement | null>;
  quickLauncherRef: React.RefObject<HTMLButtonElement | null>;
  quickVisible: boolean;
  quickTranscriptActive: boolean;
  quickDocked: boolean;
  canDock: boolean;
  isStreaming: boolean;
  hasAnyInlineAiRunning: boolean;
  hasTranscript: boolean;
  quickSources: QuickSourceItem[];
  sessions: SessionRecord[];
  activeSession: SessionRecord | null;
  activeSessionId: string | null;
  providers: ProviderInfo[];
  currentProviderId: ProviderId;
  currentProviderConfig: ProviderConfigState | null;
  currentModelId: string | null;
  currentThoughtLevel: string | null;
  loomReferenceEnabled: boolean;
  onRememberQuickFocus: () => void;
  onOpenQuick: () => void;
  onDropFilesToQuick?: (files: FileList | File[], extraPaths?: string[]) => void;
  onCollapseQuick: () => void;
  onShowTranscript: (show: boolean) => void;
  onTogglePinned: () => void;
  onExpandFullChat: () => void;
  onRemoveQuickSource: (source: QuickSourceItem) => void;
  onSelectSession: (id: string) => void;
  onCreateNewSession: () => void;
  onSelectProvider: (id: ProviderId) => void;
  onSelectModel: (modelId: string) => void;
  onSelectThoughtLevel: (level: string) => void;
  onToggleLoomReference: () => void;
  renderComposer: (
    inline: boolean,
    hero?: boolean,
    quickMode?: "bar" | "panel",
    quickSlots?: { sources?: React.ReactNode; options?: React.ReactNode; collapse?: React.ReactNode }
  ) => React.ReactNode;
  renderTimeline: (inline: boolean) => React.ReactNode;
}

export function AppQuickChat(props: AppQuickChatProps) {
  const { t } = useT();
  const {
    quickRootRef,
    quickLauncherRef,
    quickVisible,
    quickTranscriptActive,
    quickDocked,
    canDock,
    isStreaming,
    hasAnyInlineAiRunning,
    hasTranscript,
    quickSources,
    sessions,
    activeSession,
    activeSessionId,
    providers,
    currentProviderId,
    currentProviderConfig,
    currentModelId,
    currentThoughtLevel,
    loomReferenceEnabled,
    onRememberQuickFocus,
    onOpenQuick,
    onDropFilesToQuick,
    onCollapseQuick,
    onShowTranscript,
    onTogglePinned,
    onExpandFullChat,
    onRemoveQuickSource,
    onSelectSession,
    onCreateNewSession,
    onSelectProvider,
    onSelectModel,
    onSelectThoughtLevel,
    onToggleLoomReference,
    renderComposer,
    renderTimeline,
  } = props;

  const [launcherDragOver, setLauncherDragOver] = useState(false);

  const renderQuickSources = (compactBar = false) => {
    if (!quickSources.length) return null;
    return (
      <div
        className={`vl-quick-sources${compactBar ? " is-bar" : ""}`}
        role="group"
        aria-label={t("ah.quick.sourcesAria")}
      >
        {quickSources.map((source) => {
          const isCreate = source.reference?.promptIntent === "create" && !source.text;
          const isTodo = source.kind === "todo";
          return (
            <div
              className={`vl-quick-source${isCreate ? " is-create" : ""}${isTodo ? " is-todo" : ""}`}
              key={source.actionId || source.reference?.path || source.label}
            >
              {isCreate ? (
                <div className="vl-quick-create-body">
                  <div
                    className="vl-quick-create-head"
                    title={source.reference?.nodeIds ? source.reference.name : source.label}
                  >
                    <Wand2 size={13} />
                    <span className="vl-quick-create-title">
                      {source.reference?.nodeIds ? source.reference.name : source.label}
                    </span>
                    <span className="vl-quick-create-tag">{t("ah.quick.createMaterialTag")}</span>
                  </div>
                  <div className="vl-quick-create-hint">
                    {source.reference?.nodeIds ? (
                      <MindMapBranchLabel
                        reference={source.reference}
                        label={t("ah.quick.branchSelectedHint", {
                          count: source.reference.nodeIds.length,
                        })}
                      />
                    ) : (
                      t("ah.quick.createHint")
                    )}
                  </div>
                </div>
              ) : (
                <details>
                  <summary title={source.label}>
                    {isTodo ? <CheckSquare size={13} /> : <FileText size={13} />}
                    <span>{source.label}</span>
                    {isTodo && <span className="vl-quick-create-tag">{t("ah.quick.todoContextTag")}</span>}
                  </summary>
                  <p>{source.text}</p>
                </details>
              )}
              <button
                type="button"
                className="vl-quick-source-remove"
                title={t("ah.quick.removeSource", { label: source.label })}
                aria-label={t("ah.quick.removeSource", { label: source.label })}
                onClick={() => onRemoveQuickSource(source)}
              >
                <X size={12} />
              </button>
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <div
      ref={quickRootRef}
      className="vl-quick-chat"
      data-expanded={quickVisible || undefined}
      data-transcript={quickTranscriptActive || undefined}
      data-pinned={quickDocked || undefined}
      onPointerDownCapture={onRememberQuickFocus}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.defaultPrevented || !quickVisible) return;
        e.stopPropagation();
        onCollapseQuick();
      }}
    >
      {!quickVisible ? (
        <button
          ref={quickLauncherRef}
          type="button"
          className={`vl-quick-launcher${isStreaming || hasAnyInlineAiRunning ? " is-busy" : ""}${launcherDragOver ? " is-drop-active" : ""}`}
          aria-label={t("ah.quick.expandAria")}
          aria-controls="vl-quick-conversation"
          aria-expanded={false}
          title={t("ah.quick.launcherTitle")}
          onDragEnter={(e) => {
            if (!onDropFilesToQuick) return;
            e.preventDefault();
            e.stopPropagation();
            setLauncherDragOver(true);
          }}
          onDragOver={(e) => {
            if (!onDropFilesToQuick) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = "copy";
            if (!launcherDragOver) setLauncherDragOver(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setLauncherDragOver(false);
            }
          }}
          onDrop={(e) => {
            if (!onDropFilesToQuick) return;
            e.preventDefault();
            e.stopPropagation();
            setLauncherDragOver(false);
            const { files, extraPaths } = extractDroppedPayload(e.dataTransfer);
            if (files.length > 0 || extraPaths.length > 0) {
              onRememberQuickFocus();
              onDropFilesToQuick(files, extraPaths);
            }
          }}
          onClick={() => {
            onRememberQuickFocus();
            onOpenQuick();
          }}
        >
          <VeloomBrandMark size={24} className="vl-quick-launcher-mark" />
        </button>
      ) : !quickTranscriptActive ? (
        <section id="vl-quick-conversation" className="vl-quick-bar-shell" aria-label={t("ah.quick.title")}>
          {renderComposer(true, false, "bar", {
            sources: renderQuickSources(true),
            options: (
              <QuickConversationOptions
                sessions={sessions}
                activeSessionId={activeSessionId}
                providers={providers}
                providerId={currentProviderId}
                config={currentProviderConfig}
                selectedModelId={currentModelId}
                selectedThoughtLevel={currentThoughtLevel}
                loomReferenceEnabled={loomReferenceEnabled}
                hasTranscript={hasTranscript}
                disabled={isStreaming}
                onSelectSession={onSelectSession}
                onCreateNewSession={onCreateNewSession}
                onSelectProvider={onSelectProvider}
                onSelectModel={onSelectModel}
                onSelectThoughtLevel={onSelectThoughtLevel}
                onToggleLoomReference={onToggleLoomReference}
                onOpenTranscript={() => onShowTranscript(true)}
                onOpenFullChat={onExpandFullChat}
              />
            ),
            collapse: (
              <button
                type="button"
                className="vl-quick-bar-icon-btn"
                data-tooltip={t("ah.quick.collapseTooltip")}
                data-tooltip-pos="top"
                data-tooltip-align="end"
                aria-label={t("ah.quick.collapseAria")}
                onClick={onCollapseQuick}
              >
                <ChevronRight size={15} />
              </button>
            ),
          })}
        </section>
      ) : (
        <aside
          id="vl-quick-conversation"
          className={quickDocked ? "vl-quick-panel is-pinned" : "vl-quick-panel"}
          aria-label={t("ah.quick.title")}
        >
          <header className="vl-quick-header">
            <span className="vl-quick-title">
              <VeloomBrandMark size={15} />
              <strong>{t("ah.quick.title")}</strong>
            </span>
            {(() => {
              const rawSubtitle = quickSources[0]?.label || activeSession?.title || "";
              const isDefaultTitle =
                !rawSubtitle ||
                // i18n-allow-cjk: legacy-default-title
                rawSubtitle === "新对话" ||
                rawSubtitle === t("titlebar.newChat");
              const headerSubtitle = isDefaultTitle ? "" : rawSubtitle;
              if (!headerSubtitle) return null;
              return (
                <>
                  <span className="vl-quick-header-dot" aria-hidden="true">
                    ·
                  </span>
                  <span className="vl-quick-source-name" title={headerSubtitle}>
                    {headerSubtitle}
                  </span>
                </>
              );
            })()}
            <div className="vl-quick-header-actions">
              {!quickDocked && (
                <button
                  type="button"
                  className="vl-icon-button"
                  data-tooltip={t("ah.quick.backToBar")}
                  data-tooltip-align="end"
                  aria-label={t("ah.quick.backToBar")}
                  onClick={() => onShowTranscript(false)}
                >
                  <Minimize2 size={14} />
                </button>
              )}
              {canDock && (
                <button
                  type="button"
                  className={`vl-icon-button${quickDocked ? " is-active" : ""}`}
                  data-tooltip={quickDocked ? t("ah.quick.unpinRight") : t("ah.quick.pinRight")}
                  data-tooltip-align="end"
                  aria-label={quickDocked ? t("ah.quick.unpinRight") : t("ah.quick.pinRight")}
                  aria-pressed={quickDocked}
                  onClick={onTogglePinned}
                >
                  {quickDocked ? <PinOff size={14} /> : <Pin size={14} />}
                </button>
              )}
              <button
                type="button"
                className="vl-icon-button"
                data-tooltip={t("ah.quick.openFullChat")}
                data-tooltip-align="end"
                aria-label={t("ah.quick.openFullChat")}
                onClick={onExpandFullChat}
              >
                <Expand size={14} />
              </button>
              <span className="vl-quick-header-sep" aria-hidden="true" />
              <button
                type="button"
                className="vl-icon-button"
                data-tooltip={t("ah.quick.collapseTooltip")}
                data-tooltip-align="end"
                aria-label={t("ah.quick.collapseAria")}
                onClick={onCollapseQuick}
              >
                <X size={14} />
              </button>
            </div>
          </header>
          {renderTimeline(true)}
          {renderQuickSources(false)}
          <div className="vl-quick-composer-seat">{renderComposer(true, false, "panel")}</div>
        </aside>
      )}
    </div>
  );
}
