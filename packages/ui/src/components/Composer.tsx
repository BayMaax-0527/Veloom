import type {
  AvailableCommandItem,
  EnterKeyMode,
  FileEntry,
  LoomDocSummaryCard,
  PromptAttachment,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  ProviderMentionContext,
  SessionRecord,
  SessionReferenceCandidate,
  SkillInfo,
  TurnSteerMode,
} from "@veloom/shared";
import { convertClipboardHtmlToMarkdown } from "@veloom/shared/HtmlToMarkdownPaste.js";
import { matterSelectionKey } from "@veloom/shared/MatterAttachment.js";
import type { PromptTemplateItem } from "@veloom/shared/PromptTemplates.js";
import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { QuickSourceItem } from "../app/AppTypes.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient, tryGetVeloomClient, useOptionalVeloomClient } from "../services/VeloomClient.js";
import {
  ChatDropOverlay,
  ComposerAttachmentRail,
  extractDroppedPayload,
  installDocumentDropEvents,
  isOsPathDropTransfer,
} from "./ChatAttachments.js";
import {
  buildFileMentionCandidates,
  buildLoomMentionCandidates,
  buildProviderMentionCandidates,
  buildSessionReferenceCandidates,
  computeNextQuickBarExpanded,
  getVisionIncompatibleNotice,
  hasChatPayload,
  MAX_IMAGE_BYTES,
  mergePromptAttachments,
  readFileAsImageAttachment,
} from "./ComposerHelpers.js";
import {
  type ComposerInputAreaProps,
  ComposerQuickBarRow,
  ComposerStandardInput,
} from "./ComposerInputFooter.js";
import { ComposerAutocompletePopover, ComposerContextBar } from "./ComposerMenus.js";
import { useFloatingToast } from "./FloatingToast.js";
import { SelectionQuoteBar } from "./SelectionQuoteBar.js";
import { SpeechInlineOverlays } from "./SpeechVoiceBar.js";
import { useComposerAutocomplete } from "./UseComposerAutocomplete.js";
import { useSpeechRecorder } from "./UseSpeechRecorder.js";

interface ComposerProps {
  variant?: "hero" | "docked";
  quickMode?: "bar" | "panel";
  quickSourcesSlot?: React.ReactNode;
  quickOptionsSlot?: React.ReactNode;
  quickCollapseSlot?: React.ReactNode;
  dockSlot?: React.ReactNode;
  followUpQueueSlot?: React.ReactNode;
  autoFocus?: boolean;
  placeholder?: string;
  showContextBar?: boolean;
  acceptDocumentDrop?: boolean;
  value: string;
  onChange: (value: string) => void;
  draftScopeKey?: string;
  readScopedDraft?: (scopeKey: string) => string;
  onChangeScopedDraft?: (scopeKey: string, value: string) => void;
  attachments: PromptAttachment[];
  onChangeAttachments: (next: PromptAttachment[]) => void;
  projectRoot: string | null;
  projectName: string | null;
  onPickProject?: () => void;
  loomEnabled: boolean;
  loomSpaceDir?: string | null;
  loomDocs?: LoomDocSummaryCard[];
  libraryState?: import("../../../shared/src/LoomCoreTypes.js").CoreState | null;
  librarySuggestion?: React.ReactNode;
  loomReferenceEnabled?: boolean;
  onToggleLoomReference?: () => void;
  availableCommands: AvailableCommandItem[];
  skills: SkillInfo[];
  promptTemplates?: readonly PromptTemplateItem[];
  sessions?: SessionRecord[];
  activeSessionId?: string | null;
  providers: ProviderInfo[];
  providerId: ProviderId;
  config: ProviderConfigState | null;
  selectedModelId: string | null;
  selectedThoughtLevel: string | null;
  selectedModeId?: string | null;
  loadingConfig: boolean;
  isStreaming: boolean;
  sending?: boolean;
  contextSources?: readonly QuickSourceItem[];
  enterKeyMode?: EnterKeyMode;
  onSelectProvider: (id: ProviderId) => void;
  onSelectModel: (modelId: string) => void;
  onSelectThoughtLevel: (level: string) => void;
  onSelectMode?: (modeId: string) => void;
  onOpenEngineSettings?: () => void;
  onOpenSpeechSettings?: () => void;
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

export function Composer({
  variant = "docked",
  quickMode,
  quickSourcesSlot,
  quickOptionsSlot,
  quickCollapseSlot,
  dockSlot,
  followUpQueueSlot,
  autoFocus = false,
  placeholder,
  showContextBar = false,
  acceptDocumentDrop = true,
  value,
  onChange,
  draftScopeKey,
  readScopedDraft,
  onChangeScopedDraft,
  attachments,
  onChangeAttachments,
  projectRoot,
  projectName,
  onPickProject,
  loomEnabled,
  loomSpaceDir = null,
  loomDocs = [],
  libraryState,
  librarySuggestion,
  loomReferenceEnabled = false,
  onToggleLoomReference,
  availableCommands,
  skills,
  promptTemplates = [],
  sessions = [],
  activeSessionId = null,
  providers,
  providerId,
  config,
  selectedModelId,
  selectedThoughtLevel,
  selectedModeId = null,
  loadingConfig,
  isStreaming,
  sending = false,
  contextSources,
  enterKeyMode = "enter",
  onSelectProvider,
  onSelectModel,
  onSelectThoughtLevel,
  onSelectMode,
  onOpenEngineSettings,
  onOpenSpeechSettings,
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
  steerMode,
}: ComposerProps) {
  const { t } = useT();
  const client = useOptionalVeloomClient();
  const floatingToast = useFloatingToast();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const isQuickBar = quickMode === "bar";
  const isQuickPanel = quickMode === "panel";
  const [quickBarExpanded, setQuickBarExpanded] = useState(false);
  const quickBarCollapsedWidthRef = useRef<number>(0);
  const measureCanvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (!autoFocus) return;
    const id = window.requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(id);
  }, [autoFocus]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!isQuickBar) {
      if (quickBarExpanded) setQuickBarExpanded(false);
      if (el) el.style.height = "";
      return;
    }
    if (!el) return;
    const cs = window.getComputedStyle(el);
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    if (!quickBarExpanded) {
      const usable = Math.max(0, el.clientWidth - padX);
      if (usable > 40) quickBarCollapsedWidthRef.current = usable;
    }

    if (!value) {
      if (quickBarExpanded) {
        setQuickBarExpanded(false);
        return;
      }
      // Keep the empty single-row pill locked to 28px so long wrapped placeholders
      // (e.g. "以此创作") never inflate or vertically misalign the textarea.
      el.style.height = "28px";
      return;
    }

    el.style.height = "auto";
    const scrollH = el.scrollHeight;

    let measuredTextWidth: number | null = null;
    if (quickBarExpanded && !value.includes("\n")) {
      if (!measureCanvasRef.current) {
        measureCanvasRef.current = document.createElement("canvas");
      }
      const ctx = measureCanvasRef.current.getContext("2d");
      if (ctx) {
        ctx.font = cs.font || `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
        measuredTextWidth = ctx.measureText(value).width;
      }
    }

    const effectiveCollapsedWidth = quickBarExpanded
      ? Math.min(quickBarCollapsedWidthRef.current, Math.max(100, el.clientWidth - 280))
      : quickBarCollapsedWidthRef.current;

    const nextExpanded = computeNextQuickBarExpanded({
      currentlyExpanded: quickBarExpanded,
      value,
      scrollHeight: scrollH,
      measuredTextWidth,
      collapsedInnerWidth: effectiveCollapsedWidth,
    });

    if (nextExpanded !== quickBarExpanded) {
      setQuickBarExpanded(nextExpanded);
      return;
    }

    const minH = nextExpanded ? 36 : 28;
    el.style.height = `${Math.min(180, Math.max(minH, scrollH))}px`;
  }, [value, isQuickBar, quickBarExpanded]);
  const [projectFiles, setProjectFiles] = useState<FileEntry[]>([]);
  const [mentionContext, setMentionContext] = useState<ProviderMentionContext | null>(null);
  const [sessionRefCandidates, setSessionRefCandidates] = useState<SessionReferenceCandidate[]>([]);
  const sessionRefSeqRef = useRef(0);
  const [dragActive, setDragActive] = useState(false);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const [addOpen, setAddOpen] = useState(false);
  const [refMenuOpen, setRefMenuOpen] = useState(false);

  const speech = useSpeechRecorder({
    value,
    onChange,
    scopeKey: draftScopeKey,
    readScopedValue: readScopedDraft,
    onChangeScopedValue: onChangeScopedDraft,
    textareaRef,
    disabled: sending,
    onNotice: (msg) => floatingToast.info(msg),
  });
  const isSpeechCapsuleActive = speech.phase === "recording" || speech.phase === "finalizing";

  // Refresh project file index whenever project changes, @ opens, or ReferencePicker opens
  useEffect(() => {
    if (!projectRoot) {
      setProjectFiles([]);
      return;
    }
    let cancelled = false;
    void getVeloomClient()
      .files.listProjectFiles(projectRoot)
      .then((list) => {
        if (!cancelled) setProjectFiles(list);
      });
    return () => {
      cancelled = true;
    };
  }, [projectRoot]);

  useEffect(() => {
    const providersApi = tryGetVeloomClient()?.providers;
    if (typeof providersApi?.listMentionContext !== "function") return;
    let cancelled = false;
    void providersApi
      .listMentionContext(providerId, projectRoot)
      .then((ctx) => {
        if (!cancelled) setMentionContext(ctx);
      })
      .catch(() => {
        if (!cancelled) setMentionContext({ providerId, rules: [], plugins: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [providerId, projectRoot]);

  const allLoomCandidates = useMemo(
    () =>
      loomReferenceEnabled
        ? buildLoomMentionCandidates(loomDocs, loomSpaceDir, loomEnabled, libraryState, t)
        : [],
    [loomDocs, loomSpaceDir, loomEnabled, loomReferenceEnabled, libraryState, t]
  );

  const allFileCandidates = useMemo(
    () => buildFileMentionCandidates(projectFiles, projectRoot),
    [projectFiles, projectRoot]
  );

  const scopedMentionContext = mentionContext?.providerId === providerId ? mentionContext : null;

  const {
    rules: allRuleCandidates,
    plugins: allPluginCandidates,
    conversations: allConversationCandidates,
    pluginSkillNames: providerPluginSkillNames,
  } = useMemo(
    () => buildProviderMentionCandidates(scopedMentionContext, sessions, activeSessionId, t),
    [scopedMentionContext, sessions, activeSessionId, t]
  );

  const allSessionRefCandidates = useMemo(() => {
    const primary = buildSessionReferenceCandidates(sessionRefCandidates, t);
    const seen = new Set(primary.map((item) => item.sessionId).filter(Boolean));
    const fallback: typeof primary = [];
    for (const conv of allConversationCandidates) {
      if (!conv.sessionId || seen.has(conv.sessionId)) continue;
      seen.add(conv.sessionId);
      fallback.push({
        ...conv,
        id: `session_ref:${conv.sessionId}`,
        kind: "session_ref",
      });
    }
    return [...primary, ...fallback];
  }, [sessionRefCandidates, allConversationCandidates, t]);

  const mentionCandidates = useMemo(
    () => ({
      loom: allLoomCandidates,
      rules: allRuleCandidates,
      plugins: allPluginCandidates,
      sessionRefs: allSessionRefCandidates,
      conversations: [],
      files: allFileCandidates,
    }),
    [allLoomCandidates, allRuleCandidates, allPluginCandidates, allSessionRefCandidates, allFileCandidates]
  );

  const hasPayload = hasChatPayload(value, attachments, contextSources);
  const canSend = !sending && !speech.active && hasPayload;
  const canQueue = Boolean(onQueueSend) && isStreaming && !speech.active && hasPayload;

  const autocomplete = useComposerAutocomplete({
    value,
    onChange,
    draftScopeKey,
    textareaRef,
    attachments,
    onChangeAttachments,
    projectName,
    mentionCandidates,
    providerPluginSkillNames,
    availableCommands,
    skills,
    promptTemplates,
    enterKeyMode,
    isStreaming,
    canSend,
    canQueue,
    busySubmitMode,
    isSpeechRecording: speech.phase === "recording",
    onCancelSpeech: () => {
      void speech.cancel();
    },
    onSend,
    onQueueSend,
  });

  const atQuery = autocomplete.atTrigger?.query;
  const atTriggerOpen = autocomplete.atTrigger !== null;

  useEffect(() => {
    if ((!atTriggerOpen && !refMenuOpen) || !projectRoot) return;
    let current = true;
    void getVeloomClient()
      .files.listProjectFiles(projectRoot)
      .then((list) => {
        if (current) setProjectFiles(list);
      });
    return () => {
      current = false;
    };
  }, [atTriggerOpen, refMenuOpen, projectRoot]);

  useEffect(() => {
    const seq = ++sessionRefSeqRef.current;
    if (!atTriggerOpen) {
      setSessionRefCandidates([]);
      return;
    }
    const listFn = client?.agent?.listSessionCandidates;
    if (typeof listFn !== "function") {
      setSessionRefCandidates([]);
      return;
    }
    let cancelled = false;
    void listFn(atQuery ?? "", activeSessionId ?? undefined)
      .then((list) => {
        if (!cancelled && sessionRefSeqRef.current === seq) {
          setSessionRefCandidates(Array.isArray(list) ? list : []);
        }
      })
      .catch(() => {
        if (!cancelled && sessionRefSeqRef.current === seq) {
          setSessionRefCandidates([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [atTriggerOpen, atQuery, activeSessionId, client]);

  const showToast = useCallback(
    (text: string) => {
      const clean = text.trim();
      if (!clean) return;
      floatingToast.error(clean);
    },
    [floatingToast]
  );

  const canAcceptDrop = (!isStreaming || Boolean(onQueueSend)) && !sending;

  const activeEffectiveModelId = selectedModelId || config?.currentModelId || null;

  useEffect(() => {
    const notice = getVisionIncompatibleNotice(providerId, activeEffectiveModelId, attachmentsRef.current);
    if (notice) showToast(notice);
  }, [activeEffectiveModelId, providerId, showToast]);

  const mergeIncomingAttachments = useCallback(
    (incoming: PromptAttachment[], warnings: string[] = []) => {
      const { added, nextAttachments, warning } = mergePromptAttachments(
        attachmentsRef.current,
        incoming,
        warnings
      );
      if (added.length > 0) {
        onChangeAttachments(nextAttachments);
        requestAnimationFrame(() => textareaRef.current?.focus());
        const notice = getVisionIncompatibleNotice(providerId, activeEffectiveModelId, added);
        if (notice) showToast(notice);
      }
      if (warning) {
        showToast(warning);
      }
    },
    [activeEffectiveModelId, onChangeAttachments, providerId, showToast]
  );

  const intakeFiles = useCallback(
    async (files: FileList | File[], extraPaths: string[] = []) => {
      const arr = Array.from(files ?? []);
      if (arr.length === 0 && extraPaths.length === 0) return;
      if (!canAcceptDrop) {
        showToast(t("cc.composer.cannotAttachNow"));
        return;
      }

      const resolveDroppedFiles = tryGetVeloomClient()?.files?.resolveDroppedFiles;
      if (typeof resolveDroppedFiles === "function") {
        try {
          const res = await resolveDroppedFiles(arr, projectRoot, extraPaths);
          mergeIncomingAttachments(res.attachments ?? [], res.warnings ?? []);
          return;
        } catch (err) {
          showToast(err instanceof Error ? err.message : t("cc.composer.attachFailed"));
          return;
        }
      }

      // Fallback when running outside Electron preload
      const added: PromptAttachment[] = [];
      const warnings: string[] = [];
      for (const file of arr) {
        if (file.type.startsWith("image/")) {
          if (file.size > MAX_IMAGE_BYTES) {
            warnings.push(t("cc.composer.imageTooLarge", { name: file.name }));
            continue;
          }
          const att = await readFileAsImageAttachment(file);
          if (att) added.push(att);
        } else {
          warnings.push(
            t("cc.composer.missingLocalPath", { name: file.name || t("cc.composer.genericFile") })
          );
        }
      }
      mergeIncomingAttachments(added, warnings);
    },
    [canAcceptDrop, mergeIncomingAttachments, projectRoot, showToast, t]
  );

  const handlePickLocalFiles = useCallback(async () => {
    if (!canAcceptDrop) {
      showToast(t("cc.composer.cannotAttachNow"));
      return;
    }
    const pickLocalAttachments = tryGetVeloomClient()?.files?.pickLocalAttachments;
    if (typeof pickLocalAttachments === "function") {
      try {
        const res = await pickLocalAttachments(projectRoot);
        if (res && (res.attachments.length > 0 || res.warnings.length > 0)) {
          mergeIncomingAttachments(res.attachments, res.warnings);
        }
        return;
      } catch (err) {
        showToast(err instanceof Error ? err.message : t("cc.composer.pickFilesFailed"));
        return;
      }
    }
    fileInputRef.current?.click();
  }, [canAcceptDrop, mergeIncomingAttachments, projectRoot, showToast, t]);

  useEffect(() => {
    return installDocumentDropEvents({
      enabled: acceptDocumentDrop,
      canAcceptDrop,
      onDropFiles: (files, extraPaths) => {
        void intakeFiles(files, extraPaths);
      },
      setDragActive,
    });
  }, [acceptDocumentDrop, canAcceptDrop, intakeFiles]);

  function handlePaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const items = e.clipboardData?.items;
    const files: File[] = [];
    if (items && items.length > 0) {
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    } else if (e.clipboardData?.files && e.clipboardData.files.length > 0) {
      files.push(...Array.from(e.clipboardData.files));
    }
    if (files.length > 0) {
      e.preventDefault();
      void intakeFiles(files);
      return;
    }
    const plainText = e.clipboardData?.getData("text/plain") ?? "";
    const htmlText = e.clipboardData?.getData("text/html") ?? "";
    const richMarkdown = htmlText ? convertClipboardHtmlToMarkdown(htmlText) : null;
    const useRichMarkdown = Boolean(
      richMarkdown &&
        richMarkdown !== plainText.trim() &&
        /(?:^|\n)(?:#{1,6} |\|.+\||- |\d+\. |> |```)|\[.+\]\((?:https?:\/\/|mailto:)/i.test(richMarkdown)
    );
    const pastedText = useRichMarkdown && richMarkdown ? richMarkdown : plainText;
    const lineCount = pastedText ? pastedText.split(/\r?\n/).length : 0;
    if (pastedText.length >= 1800 || lineCount >= 35) {
      e.preventDefault();
      const firstLine =
        pastedText
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find(Boolean)
          ?.slice(0, 28) || t("cc.composer.pastedLongText");
      const nextAtt: PromptAttachment = {
        id: `paste-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: "pasted_text",
        name: firstLine,
        size: pastedText.length,
        previewText: pastedText,
      };
      onChangeAttachments([...attachmentsRef.current, nextAtt]);
      floatingToast.info(t("cc.composer.foldedLongText", { count: pastedText.length }));
    } else if (useRichMarkdown && richMarkdown) {
      e.preventDefault();
      const el = textareaRef.current;
      const start = el?.selectionStart ?? value.length;
      const end = el?.selectionEnd ?? value.length;
      const nextValue = `${value.slice(0, start)}${richMarkdown}${value.slice(end)}`;
      onChange(nextValue);
      const nextCaret = start + richMarkdown.length;
      autocomplete.setCaretPos(nextCaret);
      requestAnimationFrame(() => {
        textareaRef.current?.setSelectionRange(nextCaret, nextCaret);
      });
    }
  }

  function handleBoxDrop(e: React.DragEvent<HTMLDivElement>) {
    if (acceptDocumentDrop) return;
    if (!isOsPathDropTransfer(e.dataTransfer)) return;
    e.preventDefault();
    setDragActive(false);
    const { files, extraPaths } = extractDroppedPayload(e.dataTransfer);
    if (files.length > 0 || extraPaths.length > 0) {
      void intakeFiles(files, extraPaths);
    }
  }

  const sharedInputProps: ComposerInputAreaProps = {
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
    onBeforeOpenAdd: () => {
      setRefMenuOpen(false);
      autocomplete.setPopoverDismissed(true);
    },
    onPickLocalFiles: () => void handlePickLocalFiles(),
    onTriggerShortcut: autocomplete.triggerShortcutPrefix,
    onInputChange: (next, caret) => {
      autocomplete.setPopoverDismissed(false);
      onChange(next);
      autocomplete.setCaretPos(caret);
    },
    onCaretChange: autocomplete.setCaretPos,
    onKeyDown: autocomplete.handleKeyDown,
    onPaste: handlePaste,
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
    planMode,
    onTogglePlanMode,
    onExitPlanMode,
    teamMode,
    onToggleTeamMode,
    privacyProtected,
    onTogglePrivacyProtected,
    minimizedQuestion,
    onReopenQuestion,
    busySubmitMode,
    steerMode,
  };

  return (
    <div className={`composer-wrap ${variant === "hero" ? "is-hero" : ""}`}>
      {showContextBar && (
        <ComposerContextBar
          variant={variant}
          projectRoot={projectRoot}
          projectName={projectName}
          onPickProject={onPickProject}
          isStreaming={isStreaming}
          attachments={attachments}
          onChangeAttachments={onChangeAttachments}
          allLoomCandidates={allLoomCandidates}
          allFileCandidates={allFileCandidates}
          open={refMenuOpen}
          onOpenChange={setRefMenuOpen}
          onBeforeOpen={() => setAddOpen(false)}
        />
      )}

      {dragActive && acceptDocumentDrop && (
        <ChatDropOverlay
          disabled={!canAcceptDrop}
          title={canAcceptDrop ? t("cc.composer.dropTitle") : t("cc.composer.cannotAttachNow")}
          desc={t("cc.composer.dropDesc")}
        />
      )}

      {dockSlot}
      {followUpQueueSlot}

      <div
        className={`composer-box${isQuickBar ? " is-quick-bar" : ""}${isQuickBar && quickBarExpanded ? " is-expanded" : ""}${isQuickPanel ? " is-quick-panel" : ""}${!acceptDocumentDrop && dragActive ? " drag-active" : ""}`}
        onDragOver={(e) => {
          if (acceptDocumentDrop) return;
          if (!isOsPathDropTransfer(e.dataTransfer)) return;
          e.preventDefault();
          if (!dragActive) setDragActive(true);
        }}
        onDragLeave={(e) => {
          if (acceptDocumentDrop) return;
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setDragActive(false);
        }}
        onDrop={handleBoxDrop}
      >
        {autocomplete.activePopoverMode && (
          <ComposerAutocompletePopover
            mode={autocomplete.activePopoverMode}
            mentionOptions={autocomplete.mentionOptions}
            slashOptions={autocomplete.slashOptions}
            highlightIdx={autocomplete.highlightIdx}
            onHighlightChange={autocomplete.setHighlightIdx}
            onSelectMention={autocomplete.handleSelectMention}
            onSelectSlash={autocomplete.handleSelectSlash}
          />
        )}

        {quickSourcesSlot}

        <SelectionQuoteBar
          items={attachments.flatMap((a) =>
            a.kind === "quote" && a.quote ? [{ id: a.id, quote: a.quote }] : []
          )}
          disabled={sending}
          onRemove={(id) => onChangeAttachments(attachments.filter((a) => a.id !== id))}
        />

        <ComposerAttachmentRail
          allowCorrection={loomEnabled && loomReferenceEnabled}
          attachments={attachments.filter((a) => a.kind !== "quote")}
          onRemove={(id) => onChangeAttachments(attachments.filter((a) => matterSelectionKey(a) !== id))}
          onUpdateAttachment={(id, next) =>
            onChangeAttachments(attachments.map((a) => (a.id === id ? next : a)))
          }
          onExpandPastedText={(att) => {
            onChangeAttachments(attachments.filter((a) => a.id !== att.id));
            const extra = att.previewText ?? "";
            onChange(value ? `${value}\n\n${extra}` : extra);
            requestAnimationFrame(() => textareaRef.current?.focus());
          }}
        />

        <SpeechInlineOverlays speech={speech} onOpenSettings={onOpenSpeechSettings} />

        {isQuickBar ? (
          <ComposerQuickBarRow
            {...sharedInputProps}
            quickBarExpanded={quickBarExpanded}
            quickOptionsSlot={quickOptionsSlot}
            quickCollapseSlot={quickCollapseSlot}
          />
        ) : (
          <ComposerStandardInput
            {...sharedInputProps}
            isQuickPanel={isQuickPanel}
            acceptDocumentDrop={acceptDocumentDrop}
            dragActive={dragActive}
            loomReferenceEnabled={loomReferenceEnabled}
            onToggleLoomReference={onToggleLoomReference}
          />
        )}

        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0) {
              void intakeFiles(e.target.files);
            }
            e.target.value = "";
          }}
        />
      </div>
    </div>
  );
}
