import { matterSelectionKey } from "../../../shared/src/MatterAttachment.js";
import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { QuickSourceItem } from "../app/AppTypes.js";
import type {
  AvailableCommandItem,
  EnterKeyMode,
  FileEntry,
  LoomDocSummaryCard,
  LoomOverview,
  PromptAttachment,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  ProviderMentionContext,
  SessionRecord,
  SkillInfo,
} from "../../../shared/src/Types.js";
import {
  ChatDropOverlay,
  ComposerAttachmentRail,
  extractDroppedPayload,
  installDocumentDropEvents,
  isOsPathDropTransfer,
} from "./ChatAttachments.js";
import { ChatCorrection } from "./MatterCorrection.js";
import {
  ComposerQuickBarRow,
  ComposerStandardInput,
  type ComposerInputAreaProps,
} from "./ComposerInputFooter.js";
import { useFloatingToast } from "./FloatingToast.js";
import {
  MAX_IMAGE_BYTES,
  attachmentDedupKey,
  buildFileMentionCandidates,
  buildLoomMentionCandidates,
  buildMentionOptions,
  buildProviderMentionCandidates,
  buildSlashOptions,
  computeNextQuickBarExpanded,
  detectAtTrigger,
  getVisionIncompatibleNotice,
  hasChatPayload,
  detectSlashTrigger,
  mergePromptAttachments,
  readFileAsImageAttachment,
  type MentionOption,
  type SlashOption,
} from "./ComposerHelpers.js";
import { ComposerAutocompletePopover, ComposerContextBar } from "./ComposerMenus.js";
import { SelectionQuoteBar } from "./SelectionQuoteBar.js";
import { SpeechInlineOverlays } from "./SpeechVoiceBar.js";
import { useSpeechRecorder } from "./UseSpeechRecorder.js";

interface ComposerProps {
  variant?: "hero" | "docked";
  quickMode?: "bar" | "panel";
  quickSourcesSlot?: React.ReactNode;
  quickOptionsSlot?: React.ReactNode;
  quickCollapseSlot?: React.ReactNode;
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
  loomOverview: LoomOverview | null;
  loomSpaceDir?: string | null;
  loomDocs?: LoomDocSummaryCard[];
  libraryState?: import("../../../shared/src/LoomCoreTypes.js").CoreState | null;
  librarySuggestion?: React.ReactNode;
  loomReferenceEnabled?: boolean;
  onToggleLoomReference?: () => void;
  availableCommands: AvailableCommandItem[];
  skills: SkillInfo[];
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
  onQueueSend?: () => void;
  onCancel: () => void;
}

export function Composer({
  variant = "docked",
  quickMode,
  quickSourcesSlot,
  quickOptionsSlot,
  quickCollapseSlot,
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
  loomOverview,
  loomSpaceDir = null,
  loomDocs = [],
  libraryState,
  librarySuggestion,
  loomReferenceEnabled = false,
  onToggleLoomReference,
  availableCommands,
  skills,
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
}: ComposerProps) {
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
    if (!isQuickBar) {
      if (quickBarExpanded) setQuickBarExpanded(false);
      return;
    }
    const el = textareaRef.current;
    if (!el) return;
    const cs = window.getComputedStyle(el);
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    if (!quickBarExpanded) {
      const usable = Math.max(0, el.clientWidth - padX);
      if (usable > 40) quickBarCollapsedWidthRef.current = usable;
    }

    el.style.height = "auto";
    const scrollH = el.scrollHeight;

    let measuredTextWidth: number | null = null;
    if (quickBarExpanded && value && !value.includes("\n")) {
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
  const [caretPos, setCaretPos] = useState(0);
  const [projectFiles, setProjectFiles] = useState<FileEntry[]>([]);
  const [mentionContext, setMentionContext] = useState<ProviderMentionContext | null>(null);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [popoverDismissed, setPopoverDismissed] = useState(false);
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

  const atTrigger = useMemo(
    () => (popoverDismissed ? null : detectAtTrigger(value, caretPos)),
    [value, caretPos, popoverDismissed]
  );
  const slashTrigger = useMemo(
    () => (popoverDismissed || atTrigger ? null : detectSlashTrigger(value, caretPos)),
    [value, caretPos, popoverDismissed, atTrigger]
  );

  // Refresh project file index whenever project changes, @ opens, or ReferencePicker opens
  useEffect(() => {
    if (!projectRoot) {
      setProjectFiles([]);
      return;
    }
    let cancelled = false;
    void window.veloom.files.listProjectFiles(projectRoot).then((list) => {
      if (!cancelled) setProjectFiles(list);
    });
    return () => {
      cancelled = true;
    };
  }, [projectRoot]);

  useEffect(() => {
    if ((!atTrigger && !refMenuOpen) || !projectRoot) return;
    let current = true;
    void window.veloom.files.listProjectFiles(projectRoot).then((list) => {
      if (current) setProjectFiles(list);
    });
    return () => {
      current = false;
    };
  }, [Boolean(atTrigger), refMenuOpen, projectRoot]);

  useEffect(() => {
    if (typeof window.veloom?.providers?.listMentionContext !== "function") return;
    let cancelled = false;
    void window.veloom.providers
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
        ? buildLoomMentionCandidates(loomDocs, loomSpaceDir, loomEnabled, loomOverview, libraryState)
        : [],
    [loomDocs, loomSpaceDir, loomEnabled, loomOverview, loomReferenceEnabled, libraryState]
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
    () => buildProviderMentionCandidates(scopedMentionContext, sessions, activeSessionId),
    [scopedMentionContext, sessions, activeSessionId]
  );

  const mentionOptions = useMemo<MentionOption[]>(
    () =>
      atTrigger
        ? buildMentionOptions(atTrigger.query, {
            loom: allLoomCandidates,
            rules: allRuleCandidates,
            plugins: allPluginCandidates,
            conversations: allConversationCandidates,
            files: allFileCandidates,
          })
        : [],
    [
      atTrigger,
      allLoomCandidates,
      allRuleCandidates,
      allPluginCandidates,
      allConversationCandidates,
      allFileCandidates,
    ]
  );

  const slashOptions = useMemo<SlashOption[]>(
    () =>
      slashTrigger
        ? buildSlashOptions(slashTrigger.query, availableCommands, skills, providerPluginSkillNames)
        : [],
    [slashTrigger, availableCommands, skills, providerPluginSkillNames]
  );

  const activePopoverMode: "at" | "slash" | null = atTrigger ? "at" : slashTrigger ? "slash" : null;

  useEffect(() => {
    setHighlightIdx(0);
  }, [activePopoverMode, atTrigger?.query, slashTrigger?.query]);

  const showToast = useCallback(
    (text: string) => {
      const clean = text.trim();
      if (!clean) return;
      floatingToast.error(clean);
    },
    [floatingToast]
  );

  const canAcceptDrop = !isStreaming && !sending;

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
        showToast("当前无法添加文件或文件夹");
        return;
      }

      if (typeof window.veloom?.files?.resolveDroppedFiles === "function") {
        try {
          const res = await window.veloom.files.resolveDroppedFiles(arr, projectRoot, extraPaths);
          mergeIncomingAttachments(res.attachments ?? [], res.warnings ?? []);
          return;
        } catch (err) {
          showToast(err instanceof Error ? err.message : "添加文件或文件夹失败，请重试");
          return;
        }
      }

      // Fallback when running outside Electron preload
      const added: PromptAttachment[] = [];
      const warnings: string[] = [];
      for (const file of arr) {
        if (file.type.startsWith("image/")) {
          if (file.size > MAX_IMAGE_BYTES) {
            warnings.push(`图片 ${file.name} 超过 15 MB`);
            continue;
          }
          const att = await readFileAsImageAttachment(file);
          if (att) added.push(att);
        } else {
          warnings.push(`无法获取「${file.name || "文件"}」的本地路径`);
        }
      }
      mergeIncomingAttachments(added, warnings);
    },
    [canAcceptDrop, mergeIncomingAttachments, projectRoot, showToast]
  );

  const handlePickLocalFiles = useCallback(async () => {
    if (!canAcceptDrop) {
      showToast("当前无法添加文件或文件夹");
      return;
    }
    if (typeof window.veloom?.files?.pickLocalAttachments === "function") {
      try {
        const res = await window.veloom.files.pickLocalAttachments(projectRoot);
        if (res && (res.attachments.length > 0 || res.warnings.length > 0)) {
          mergeIncomingAttachments(res.attachments, res.warnings);
        }
        return;
      } catch (err) {
        showToast(err instanceof Error ? err.message : "选择本地文件或文件夹失败");
        return;
      }
    }
    fileInputRef.current?.click();
  }, [canAcceptDrop, mergeIncomingAttachments, projectRoot, showToast]);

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

  function handleSelectMention(opt: MentionOption) {
    if (!atTrigger) return;
    const before = value.slice(0, atTrigger.start);
    const after = value.slice(caretPos);
    const nextText = `${before}${after}`;
    onChange(nextText);

    const nextAttachment: PromptAttachment = {
      id: opt.id,
      kind: opt.kind,
      name: opt.name,
      path: opt.path,
      relativePath: opt.relativePath,
      sessionId: opt.sessionId,
      pluginId: opt.pluginId,
      sourceLabel: opt.sourceLabel,
      library: opt.library,
      previewText: opt.previewText,
      isDirectory: opt.isDirectory,
    };
    const nextKey = attachmentDedupKey(nextAttachment);
    const exists = attachments.some((a) => attachmentDedupKey(a) === nextKey);
    if (!exists) {
      onChangeAttachments([...attachments, nextAttachment]);
    }
    setCaretPos(before.length);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(before.length, before.length);
    });
  }

  function handleSelectSlash(opt: SlashOption) {
    const nextText = `/${opt.name} `;
    onChange(nextText);
    setCaretPos(nextText.length);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(nextText.length, nextText.length);
    });
  }

  function triggerShortcutPrefix(prefix: "@" | "/") {
    setPopoverDismissed(false);
    const el = textareaRef.current;
    if (prefix === "/") {
      const next = value.startsWith("/") ? value : `/${value}`;
      onChange(next);
      setCaretPos(1);
      requestAnimationFrame(() => {
        el?.focus();
        el?.setSelectionRange(1, 1);
      });
      return;
    }
    const pos = el?.selectionStart ?? value.length;
    const needsSpace = pos > 0 && !/\s/.test(value[pos - 1]);
    const insert = needsSpace ? " @" : "@";
    const next = `${value.slice(0, pos)}${insert}${value.slice(pos)}`;
    const nextCaret = pos + insert.length;
    onChange(next);
    setCaretPos(nextCaret);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(nextCaret, nextCaret);
    });
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return;

    if (e.key === "Escape" && speech.phase === "recording") {
      e.preventDefault();
      void speech.cancel();
      return;
    }

    if (activePopoverMode) {
      const listLen = activePopoverMode === "at" ? mentionOptions.length : slashOptions.length;
      if (listLen > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setHighlightIdx((i) => (i + 1) % listLen);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setHighlightIdx((i) => (i - 1 + listLen) % listLen);
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          if (activePopoverMode === "at") {
            const picked = mentionOptions[highlightIdx];
            if (picked) handleSelectMention(picked);
          } else {
            const picked = slashOptions[highlightIdx];
            if (picked) handleSelectSlash(picked);
          }
          return;
        }
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setPopoverDismissed(true);
        return;
      }
    }

    if (e.key === "Enter") {
      const shouldSend = enterKeyMode === "cmd_enter" ? e.metaKey || e.ctrlKey : !e.shiftKey && !e.altKey;
      if (shouldSend) {
        e.preventDefault();
        if (isStreaming) {
          if (canQueue) onQueueSend?.();
        } else if (canSend) {
          onSend();
        }
      }
    }
  }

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
    const pastedText = e.clipboardData?.getData("text/plain") ?? "";
    const lineCount = pastedText ? pastedText.split(/\r?\n/).length : 0;
    if (pastedText.length >= 1800 || lineCount >= 35) {
      e.preventDefault();
      const firstLine =
        pastedText
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find(Boolean)
          ?.slice(0, 28) || "粘贴长文本";
      const nextAtt: PromptAttachment = {
        id: `paste-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: "pasted_text",
        name: firstLine,
        size: pastedText.length,
        previewText: pastedText,
      };
      onChangeAttachments([...attachmentsRef.current, nextAtt]);
      floatingToast.info(`已折叠长文本为附件胶囊（${pastedText.length} 字 · 点击可预览或展开）`);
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

  const hasPayload = hasChatPayload(value, attachments, contextSources);
  const canSend = !sending && !speech.active && hasPayload;
  const canQueue = Boolean(onQueueSend) && isStreaming && !speech.active && hasPayload;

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
      setPopoverDismissed(true);
    },
    onPickLocalFiles: () => void handlePickLocalFiles(),
    onTriggerShortcut: triggerShortcutPrefix,
    onInputChange: (next, caret) => {
      setPopoverDismissed(false);
      onChange(next);
      setCaretPos(caret);
    },
    onCaretChange: setCaretPos,
    onKeyDown: handleKeyDown,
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
          title={canAcceptDrop ? "文件、图片或文件夹拖动到此处即可添加" : "当前无法添加文件或文件夹"}
          desc="可添加本地文件、文件夹路径及图片"
        />
      )}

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
        {activePopoverMode && (
          <ComposerAutocompletePopover
            mode={activePopoverMode}
            mentionOptions={mentionOptions}
            slashOptions={slashOptions}
            highlightIdx={highlightIdx}
            onHighlightChange={setHighlightIdx}
            onSelectMention={handleSelectMention}
            onSelectSlash={handleSelectSlash}
          />
        )}

        {quickSourcesSlot}
        {!activePopoverMode && loomEnabled && loomReferenceEnabled && librarySuggestion}
        {quickMode &&
          loomEnabled &&
          loomReferenceEnabled &&
          contextSources?.map(
            (source) =>
              source.kind === "loom" &&
              source.reference?.kind === "loom_note" &&
              !attachments.some((a) => a.id === source.reference!.id) && (
                <ChatCorrection key={source.reference.id} item={source.reference} showTitle />
              )
          )}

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
