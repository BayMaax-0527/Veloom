import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowUp,
  Square,
  X,
} from "lucide-react";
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
  SkillInfo,
} from "../../../shared/src/Types.js";
import {
  ChatDropOverlay,
  ComposerAttachmentRail,
  extractDroppedPayload,
  installDocumentDropEvents,
  isOsPathDropTransfer,
} from "./ChatAttachments.js";
import { EnginePicker } from "./EnginePicker.js";
import {
  MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGE_BYTES,
  buildMentionOptions,
  buildSlashOptions,
  detectAtTrigger,
  detectSlashTrigger,
  formatLoomRoleLabel,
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

interface ComposerProps {
  variant?: "hero" | "docked";
  quickMode?: "bar" | "panel";
  quickSourcesSlot?: React.ReactNode;
  quickOptionsSlot?: React.ReactNode;
  quickCollapseSlot?: React.ReactNode;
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
  loomReferenceEnabled?: boolean;
  onToggleLoomReference?: () => void;
  availableCommands: AvailableCommandItem[];
  skills: SkillInfo[];
  providers: ProviderInfo[];
  providerId: ProviderId;
  config: ProviderConfigState | null;
  selectedModelId: string | null;
  selectedThoughtLevel: string | null;
  selectedModeId?: string | null;
  loadingConfig: boolean;
  isStreaming: boolean;
  sending?: boolean;
  hasContext?: boolean;
  enterKeyMode?: EnterKeyMode;
  onSelectProvider: (id: ProviderId) => void;
  onSelectModel: (modelId: string) => void;
  onSelectThoughtLevel: (level: string) => void;
  onSelectMode?: (modeId: string) => void;
  onOpenEngineSettings?: () => void;
  onSend: () => void;
  onCancel: () => void;
}

export function Composer({
  variant = "docked",
  quickMode,
  quickSourcesSlot,
  quickOptionsSlot,
  quickCollapseSlot,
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
  loomReferenceEnabled = false,
  onToggleLoomReference,
  availableCommands,
  skills,
  providers,
  providerId,
  config,
  selectedModelId,
  selectedThoughtLevel,
  selectedModeId = null,
  loadingConfig,
  isStreaming,
  sending = false,
  hasContext = false,
  enterKeyMode = "enter",
  onSelectProvider,
  onSelectModel,
  onSelectThoughtLevel,
  onSelectMode,
  onOpenEngineSettings,
  onSend,
  onCancel,
}: ComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const isQuickBar = quickMode === "bar";
  const isQuickPanel = quickMode === "panel";

  useEffect(() => {
    if (!autoFocus) return;
    const id = window.requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(id);
  }, [autoFocus]);

  useEffect(() => {
    if (!isQuickBar) return;
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(112, Math.max(28, el.scrollHeight))}px`;
  }, [value, isQuickBar]);
  const [caretPos, setCaretPos] = useState(0);
  const [projectFiles, setProjectFiles] = useState<FileEntry[]>([]);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [popoverDismissed, setPopoverDismissed] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [toast, setToast] = useState<{ seq: number; text: string } | null>(null);
  const toastSeqRef = useRef(0);
  const toastTimerRef = useRef<number | null>(null);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const [addOpen, setAddOpen] = useState(false);
  const [refMenuOpen, setRefMenuOpen] = useState(false);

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

  const allLoomCandidates = useMemo<MentionOption[]>(() => {
    if (loomDocs.length > 0 && loomSpaceDir) {
      return loomDocs.map((doc) => {
        const rel = `docs/${doc.slug}.md`;
        return {
          id: `loom2:${doc.docId}`,
          kind: "loom_note" as const,
          name: doc.title,
          subtitle: formatLoomRoleLabel(doc.role),
          path: `${loomSpaceDir}/${rel}`,
          relativePath: rel,
        };
      });
    }
    if (loomEnabled && loomOverview) {
      return [
        {
          id: "loom:SUMMARY.md",
          kind: "loom_note" as const,
          name: "SUMMARY.md（核心摘要）",
          subtitle: `脉络 · ${loomOverview.loomName || "默认脉络"}`,
          path: loomOverview.summary.path,
          relativePath: "SUMMARY.md",
        },
        ...loomOverview.notes.map((n) => ({
          id: `loom:${n.relativePath}`,
          kind: "loom_note" as const,
          name: n.title,
          subtitle: `脉络 · ${n.relativePath}`,
          path: n.path,
          relativePath: n.relativePath,
        })),
      ];
    }
    return [];
  }, [loomDocs, loomSpaceDir, loomEnabled, loomOverview]);

  const allFileCandidates = useMemo<MentionOption[]>(() => {
    const dirMap = new Map<string, MentionOption>();
    const files: MentionOption[] = [];
    const rootTrimmed = projectRoot ? projectRoot.replace(/[\\/]+$/, "") : "";
    for (const f of projectFiles) {
      if (f.isDirectory) {
        const rel = f.relativePath.replaceAll("\\", "/");
        if (!dirMap.has(rel)) {
          dirMap.set(rel, {
            id: `dir:${f.path}`,
            kind: "file" as const,
            name: f.name,
            subtitle: rel,
            path: f.path,
            relativePath: rel,
            isDirectory: true,
          });
        }
        continue;
      }
      const normalizedRel = f.relativePath.replaceAll("\\", "/");
      // Also surface parent workspace folders so users can @-mention directories directly
      if (rootTrimmed && normalizedRel.includes("/")) {
        const parts = normalizedRel.split("/");
        let acc = "";
        for (let i = 0; i < parts.length - 1; i += 1) {
          acc = acc ? `${acc}/${parts[i]}` : parts[i];
          if (!dirMap.has(acc)) {
            const absDir = `${rootTrimmed}/${acc}`;
            dirMap.set(acc, {
              id: `dir:${absDir}`,
              kind: "file" as const,
              name: parts[i],
              subtitle: acc,
              path: absDir,
              relativePath: acc,
              isDirectory: true,
            });
          }
        }
      }
      files.push({
        id: `file:${f.path}`,
        kind: "file" as const,
        name: f.name,
        subtitle: normalizedRel,
        path: f.path,
        relativePath: normalizedRel,
        isDirectory: false,
      });
    }
    return [...Array.from(dirMap.values()), ...files];
  }, [projectFiles, projectRoot]);

  const mentionOptions = useMemo<MentionOption[]>(
    () => (atTrigger ? buildMentionOptions(atTrigger.query, allLoomCandidates, allFileCandidates) : []),
    [atTrigger, allLoomCandidates, allFileCandidates]
  );

  const slashOptions = useMemo<SlashOption[]>(
    () => (slashTrigger ? buildSlashOptions(slashTrigger.query, availableCommands, skills) : []),
    [slashTrigger, availableCommands, skills]
  );

  const activePopoverMode: "at" | "slash" | null = atTrigger
    ? "at"
    : slashTrigger
      ? "slash"
      : null;

  useEffect(() => {
    setHighlightIdx(0);
  }, [activePopoverMode, atTrigger?.query, slashTrigger?.query]);

  const showToast = useCallback((text: string) => {
    const clean = text.trim();
    if (!clean) return;
    toastSeqRef.current += 1;
    setToast({ seq: toastSeqRef.current, text: clean });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 4200);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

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

    const exists = attachments.some((a) => a.kind === opt.kind && a.path === opt.path);
    if (!exists) {
      onChangeAttachments([
        ...attachments,
        {
          id: opt.id,
          kind: opt.kind,
          name: opt.name,
          path: opt.path,
          relativePath: opt.relativePath,
          isDirectory: opt.isDirectory,
        },
      ]);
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
        if (!sending && !isStreaming && (value.trim() || attachments.length > 0 || hasContext)) {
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

  const canSend = !sending && Boolean(projectRoot) && (Boolean(value.trim()) || attachments.length > 0 || hasContext);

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

      {toast && (
        <div className="vl-composer-toast" role="alert" key={toast.seq}>
          <AlertCircle size={14} />
          <span>{toast.text}</span>
          <button
            type="button"
            className="vl-composer-toast-close"
            title="关闭提示"
            aria-label="关闭提示"
            onClick={() => setToast(null)}
          >
            <X size={12} />
          </button>
        </div>
      )}

      <div
        className={`composer-box${isQuickBar ? " is-quick-bar" : ""}${isQuickPanel ? " is-quick-panel" : ""}${!acceptDocumentDrop && dragActive ? " drag-active" : ""}`}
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

        <ComposerAttachmentRail
          attachments={attachments}
          onRemove={(id) => onChangeAttachments(attachments.filter((a) => a.id !== id))}
        />

        {isQuickBar ? (
          <div className="vl-quick-bar-row">
            <ComposerAddMenu
              open={addOpen}
              onOpenChange={setAddOpen}
              onBeforeOpen={() => {
                setRefMenuOpen(false);
                setPopoverDismissed(true);
              }}
              disabled={!projectRoot || isStreaming}
              buttonClassName="vl-quick-bar-icon-btn"
              iconSize={18}
              onPickLocalFiles={() => void handlePickLocalFiles()}
              onTriggerShortcut={triggerShortcutPrefix}
            />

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

            <div className="vl-quick-bar-actions">
              {quickOptionsSlot}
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
                        ? "已开启「脉络」：本对话按需查阅个人脉络，结束后自动沉淀新增要点与衍生品摘要"
                        : "已关闭「脉络」：当前为纯临时对话，不查阅脉络也不自动沉淀"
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

              <div className="composer-controls-right">
                <EnginePicker
                  providers={providers}
                  providerId={providerId}
                  config={config}
                  selectedModelId={selectedModelId}
                  selectedThoughtLevel={selectedThoughtLevel}
                  selectedModeId={selectedModeId}
                  loadingConfig={loadingConfig}
                  disabled={isStreaming}
                  onSelectProvider={onSelectProvider}
                  onSelectModel={onSelectModel}
                  onSelectThoughtLevel={onSelectThoughtLevel}
                  onSelectMode={onSelectMode}
                  onOpenEngineSettings={onOpenEngineSettings}
                />

                {isStreaming ? (
                  <button
                    type="button"
                    className="composer-send-circle is-stop"
                    title="停止生成"
                    aria-label="停止生成"
                    onClick={onCancel}
                  >
                    <Square size={12} fill="currentColor" />
                  </button>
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
