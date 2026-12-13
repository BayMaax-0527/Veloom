import { matterSelectionKey } from "../../../shared/src/MatterAttachment.js";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  CornerDownLeft,
  Square,
} from "lucide-react";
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
import { EnginePicker } from "./EnginePicker.js";
import { useFloatingToast } from "./FloatingToast.js";
import {
  MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGE_BYTES,
  attachmentDedupKey,
  buildFileMentionCandidates,
  buildLoomMentionCandidates,
  buildMentionOptions,
  buildProviderMentionCandidates,
  buildSlashOptions,
  computeNextQuickBarExpanded,
  detectAtTrigger,
  hasChatPayload,
  detectSlashTrigger,
  mergePromptAttachments,
  readFileAsImageAttachment,
  type MentionOption,
  type SlashOption,
} from "./ComposerHelpers.js";
import {
  ComposerAddMenu,
  ComposerAutocompletePopover,
  ComposerContextBar,
} from "./ComposerMenus.js";
import { SpeechInlineOverlays, SpeechMicButton, SpeechVoiceCapsule } from "./SpeechVoiceBar.js";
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
    void window.veloom.files.listProjectFiles(projectRoot).then(list => { if (current) setProjectFiles(list); });
    return () => { current = false; };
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
    () => loomReferenceEnabled ? buildLoomMentionCandidates(loomDocs, loomSpaceDir, loomEnabled, loomOverview, libraryState) : [],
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

  const activePopoverMode: "at" | "slash" | null = atTrigger
    ? "at"
    : slashTrigger
      ? "slash"
      : null;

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

  const canAcceptDrop = Boolean(projectRoot) && !isStreaming && !sending;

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
      }
      if (warning) {
        showToast(warning);
      }
    },
    [onChangeAttachments, showToast]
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
      const shouldSend =
        enterKeyMode === "cmd_enter"
          ? e.metaKey || e.ctrlKey
          : !e.shiftKey && !e.altKey;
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

  const hasPayload = Boolean(projectRoot || quickMode) &&
    hasChatPayload(value, attachments, contextSources);
  const canSend = !sending && !speech.active && hasPayload;
  const canQueue = Boolean(onQueueSend) && isStreaming && !speech.active && hasPayload;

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
          desc={`支持任意本地文件、文件夹（路径）及图片；图片最多 ${MAX_IMAGES_PER_MESSAGE} 张，单张不超过 15 MB`}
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
        {quickMode && loomEnabled && loomReferenceEnabled && contextSources?.map(source =>
          source.kind === "loom" && source.reference?.kind === "loom_note" &&
          !attachments.some(a => a.id === source.reference!.id) &&
          <ChatCorrection key={source.reference.id} item={source.reference} showTitle/>)}

        <ComposerAttachmentRail
          allowCorrection={loomEnabled && loomReferenceEnabled}
          attachments={attachments}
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
          <div className={`vl-quick-bar-row${quickBarExpanded ? " is-expanded" : ""}`}>
            <div className="vl-quick-bar-add">
              <ComposerAddMenu
                open={addOpen}
                onOpenChange={setAddOpen}
                onBeforeOpen={() => {
                  setRefMenuOpen(false);
                  setPopoverDismissed(true);
                }}
                disabled={!projectRoot || isStreaming}
                buttonClassName="composer-tool-btn is-primary-add"
                iconSize={15}
                onPickLocalFiles={() => void handlePickLocalFiles()}
                onTriggerShortcut={triggerShortcutPrefix}
              />
            </div>

            <textarea
              ref={textareaRef}
              rows={1}
              className="composer-textarea vl-quick-bar-input"
              aria-label="快捷对话输入"
              placeholder={placeholder ?? (projectRoot ? "继续提问，或描述你想完成的任务…" : "选择空间后开始对话…")}
              value={value}
              onChange={(e) => {
                setPopoverDismissed(false);
                onChange(e.target.value);
                setCaretPos(e.target.selectionStart ?? e.target.value.length);
              }}
              onSelect={(e) => {
                setCaretPos((e.target as HTMLTextAreaElement).selectionStart ?? 0);
              }}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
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
        ) : (
          <>
            <textarea
              ref={textareaRef}
              className="composer-textarea"
              aria-label="对话输入"
              placeholder={placeholder ?? (projectRoot ? "描述任务，@ 引用文件，/ 选择技能…" : "选择空间后开始对话…")}
              value={value}
              onChange={(e) => {
                setPopoverDismissed(false);
                onChange(e.target.value);
                setCaretPos(e.target.selectionStart ?? e.target.value.length);
              }}
              onSelect={(e) => {
                setCaretPos((e.target as HTMLTextAreaElement).selectionStart ?? 0);
              }}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
            />

            <div className="composer-footer">
              <div className="composer-tools-left">
                <ComposerAddMenu
                  open={addOpen}
                  onOpenChange={setAddOpen}
                  onBeforeOpen={() => {
                    setRefMenuOpen(false);
                    setPopoverDismissed(true);
                  }}
                  disabled={!projectRoot || isStreaming}
                  buttonClassName="composer-tool-btn is-primary-add"
                  iconSize={15}
                  onPickLocalFiles={() => void handlePickLocalFiles()}
                  onTriggerShortcut={triggerShortcutPrefix}
                />
                {onToggleLoomReference && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={loomReferenceEnabled}
                    aria-label="脉络"
                    className={`lv2-composer-loom-switch${loomReferenceEnabled ? " is-active" : ""}`}
                    disabled={!projectRoot || isStreaming}
                    title={
                      loomReferenceEnabled
                        ? "可用 @ 选择资料，也可查看本地匹配的段落。只发送你选中的资料。若还在来源设置中授权了本对话，脉络可读取你的发言。"
                        : "开启后可用 @ 选择脉络资料，查看本地匹配的相关段落。已有手动附件不受影响。"
                    }
                    onClick={onToggleLoomReference}
                  >
                    <span className="lv2-composer-loom-switch-label">脉络</span>
                    <span className="lv2-composer-loom-switch-track" aria-hidden="true">
                      <span className="lv2-composer-loom-switch-thumb" />
                    </span>
                  </button>
                )}
                {!acceptDocumentDrop && dragActive && <span className="composer-path">松开鼠标以添加文件或文件夹</span>}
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
