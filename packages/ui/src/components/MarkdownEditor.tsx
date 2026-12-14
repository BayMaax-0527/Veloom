import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { applyTextReplacement } from "../../../shared/src/TextDrafts.js";
import type { CanvasDraftRecord, SearchLocation } from "../../../shared/src/Types.js";
import { MarkdownView } from "./MarkdownView.js";
import {
  RichMarkdownSurface,
  type RichMarkdownSurfaceHandle,
} from "./markdown/RichMarkdownSurface.js";
import type { MarkdownExportFormat } from "./markdown/Export.js";
import {
  computeManualRevisions,
  replaceRevisionText,
  type ManualRevision,
} from "./markdown/Revisions.js";
import { RevisionReviewLayer } from "./markdown/RevisionReviewLayer.js";
import {
  captureSelectedTextAsTodo,
  captureSelectedTextToLoom,
  estimateReadingMinutes,
  extractHeadings,
  formatPickedAttachmentsAsMarkdown,
  resolveMode,
  type MarkdownEditorMode,
} from "./markdown/MarkdownEditorHelpers.js";
import type { ToolbarActionItem } from "./EditorTools.js";
import { MarkdownEditorHeader } from "./markdown/MarkdownEditorToolbar.js";
import {
  MarkdownDraftRecoveryBanner,
  MarkdownFindReplaceBar,
  MarkdownOutlineSidebar,
  MarkdownRevisionExitModal,
  MarkdownSelectionBar,
  MarkdownStatusBar,
} from "./markdown/MarkdownEditorOverlays.js";
import {
  useMarkdownSourceOps,
  usePreviewReadingPosition,
} from "./markdown/MarkdownEditorSourceOps.js";
import { useDebouncedAutoSave, type AutoSaveScope } from "./AutoSaveRegistry.js";
import type { DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import { useEditorDraft, type DraftEditMode } from "./EditorDrafts.js";
import { useFloatingToast } from "./FloatingToast.js";
import {
  WorkspaceAttachmentPicker,
  type PickedAttachmentItem,
} from "./WorkspaceAttachmentPicker.js";

export type { MarkdownEditorMode };

interface Props {
  value: string;
  documentTitle?: string;
  documentBadge?: string;
  documentFilePath?: string;
  projectRoot?: string;
  isMarkdown?: boolean;
  separateFrontmatter?: boolean;
  compact?: boolean;
  fileActions?: React.ReactNode;
  headerBanner?: React.ReactNode;
  onBack?: () => void;
  backLabel?: string;
  initialMode?: MarkdownEditorMode;
  autoSaveScope?: AutoSaveScope;
  initialLine?: number;
  lineSeq?: number;
  lineLocation?: Extract<SearchLocation, { kind: "line" }>;
  placeholder?: string;
  /** Database documents own their revision, conflict and flush lifecycle. */
  managed?: {
    id: string;
    dirty: boolean;
    saving: boolean;
    change(value: string): void;
    flush(): Promise<boolean>;
    preview(body: string): React.ReactNode;
    actions: ToolbarActionItem[];
    navigation?: React.ReactNode;
    titleInput: React.ReactNode;
    selection?: { offset: number; length: number; key: string };
  };
  onSave?: (nextContent: string) => Promise<void>;
  onContentChange?: (draft: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onSelectionChange?: (selectedText: string) => void;
  onAskAiForSelection?: (selectedText: string, instruction?: string, selectionStart?: number) => void;
  onAskHere?: (selectedText: string) => void;
  onCreateFromDocument?: () => void;
  onRewriteDocument?: () => void;
  rewriteDocumentLabel?: string;
  rewriteDocumentActive?: boolean;
  onOpenLocalFile?: (filePath: string) => void;
  onOpenWebUrl?: (url: string) => void;
  aiDrafts?: CanvasDraftRecord[];
  inlineAiStatus?: DocumentAiStatus | null;
  onOpenInlineAiReply?: () => void;
  onAcceptAiDraft?: (draft: CanvasDraftRecord, nextContent: string) => Promise<void>;
  onRejectAiDraft?: (draftId: string) => Promise<void>;
  onRefineAiDraft?: (draft: CanvasDraftRecord, instruction: string) => void;
}

type EditorProps = Props & ({ managed: NonNullable<Props["managed"]> } | { onSave: NonNullable<Props["onSave"]> });
export function MarkdownEditor(props: EditorProps) {
  return <MarkdownEditorDocument key={props.managed?.id ?? props.documentFilePath ?? props.documentTitle} {...props} />;
}

function MarkdownEditorDocument({
  value,
  documentTitle = "未命名文档",
  documentBadge,
  documentFilePath,
  projectRoot,
  isMarkdown = true,
  separateFrontmatter = false,
  compact = false,
  fileActions,
  headerBanner,
  onBack,
  backLabel = "返回文件列表",
  managed,
  initialMode = "preview",
  autoSaveScope,
  initialLine,
  lineSeq,
  lineLocation,
  placeholder = "开始编写 Markdown 内容…",
  onSave,
  onContentChange,
  onDirtyChange,
  onSelectionChange,
  onAskAiForSelection,
  onAskHere,
  onCreateFromDocument,
  onRewriteDocument,
  rewriteDocumentLabel,
  rewriteDocumentActive = false,
  onOpenLocalFile,
  onOpenWebUrl,
  aiDrafts = [],
  inlineAiStatus = null,
  onOpenInlineAiReply,
  onAcceptAiDraft,
  onRejectAiDraft,
  onRefineAiDraft,
}: Props) {
  const [requestedMode, setMode] = useState<MarkdownEditorMode>(() =>
    resolveMode(managed?.dirty ? "edit" : initialMode, isMarkdown)
  );
  const [draft, setDraft] = useState(value);
  const [past, setPast] = useState<string[]>([]);
  const [future, setFuture] = useState<string[]>([]);
  const [showAttachmentPicker, setShowAttachmentPicker] = useState(false);
  const [copiedAll, setCopiedAll] = useState(false);
  const [selectedText, setSelectedText] = useState("");
  const [browseAiSignal, setBrowseAiSignal] = useState(0);
  const [browsedAi, setBrowsedAi] = useState(false);
  const toast = useFloatingToast();

  const effectiveAiStatus = useMemo<DocumentAiStatus | null>(() => {
    if (inlineAiStatus) return inlineAiStatus;
    if (aiDrafts.length > 0) return { phase: "ready", count: aiDrafts.length };
    return null;
  }, [inlineAiStatus, aiDrafts.length]);

  useEffect(() => {
    if (aiDrafts.length === 0) setBrowsedAi(false);
  }, [aiDrafts.length]);

  const handleBrowseAiChanges = useCallback(() => {
    setBrowsedAi(true);
    setBrowseAiSignal((n) => n + 1);
  }, []);

  const recovery = useEditorDraft(documentFilePath, "md", value);
  const recoverableDraft = recovery.candidate?.content !== draft ? recovery.candidate : undefined;
  const recoveryPending = !!recoverableDraft || (recovery.checking && draft === value);
  const mode = recoveryPending ? "preview" : requestedMode;
  const currentDraft = useRef(value);
  const source = useRef(value);
  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null);

  // Track Changes (Revision Mode) state
  const [revisionBase, setRevisionBase] = useState<string | null>(null);
  const [revisionExitModal, setRevisionExitModal] = useState(false);

  // Utility panels
  const [showOutline, setShowOutline] = useState(false);
  const [showFind, setShowFind] = useState(false);

  // Export menu
  const [exporting, setExporting] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const bodyHostRef = useRef<HTMLDivElement | null>(null);
  const richRef = useRef<RichMarkdownSurfaceHandle | null>(null);
  const fileImageInputRef = useRef<HTMLInputElement | null>(null);
  const lastPushAtRef = useRef<number>(0);

  usePreviewReadingPosition(previewRef, managed?.id ?? documentFilePath, compact, mode);

  const flashToast = useCallback(
    (msg: string, duration = 2600) => {
      toast.show(msg, { durationMs: duration });
    },
    [toast]
  );

  // Keep edits entered while an earlier save is still awaiting the filesystem.
  useLayoutEffect(() => {
    if (value === source.current) return;
    if (managed && value === currentDraft.current) {
      source.current = value;
      return;
    }
    const previouslyClean = managed || currentDraft.current === source.current;
    source.current = value;
    if (!previouslyClean && currentDraft.current !== value) return;
    currentDraft.current = value;
    setDraft(value);
    setPast([]);
    setFuture([]);
    setSelectedText("");
  }, [value]);

  useEffect(() => {
    if (!managed) setMode(resolveMode(initialMode, isMarkdown));
  }, [initialMode, isMarkdown]);

  const dirty = managed?.dirty ?? (draft !== value);
  const setLocalDraft = useCallback(
    (next: string, editMode?: DraftEditMode) => {
      const previous = currentDraft.current;
      currentDraft.current = next;
      if (managed) managed.change(next);
      else if (next !== source.current) {
        recovery.record(next, editMode ?? (mode === "preview" ? "edit" : mode));
      } else {
        recovery.forget(previous);
      }
      setDraft(next);
    },
    [managed, recovery.record, recovery.forget, mode]
  );

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, value, onDirtyChange]);

  useEffect(() => {
    onContentChange?.(draft);
  }, [draft, onContentChange]);

  // Slice the original file header verbatim, including custom YAML, comments, BOM and CRLFs.
  const header =
    separateFrontmatter && isMarkdown
      ? /^(?:\uFEFF)?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(draft)?.[0] ?? ""
      : "";
  const body = draft.slice(header.length);
  const headings = useMemo(
    () =>
      isMarkdown
        ? extractHeadings(body).map((h) => ({
            ...h,
            offset: h.offset + header.length,
            line: h.line + (header.match(/\n/g)?.length ?? 0),
          }))
        : [],
    [body, header, isMarkdown]
  );
  const minHeadingLevel = useMemo(
    () => (headings.length > 0 ? Math.min(...headings.map((h) => h.level)) : 1),
    [headings]
  );

  const manualRevisions = useMemo(
    () => (revisionBase !== null ? computeManualRevisions(revisionBase, draft) : []),
    [revisionBase, draft]
  );

  const updateSelection = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      setSelectedText(trimmed);
      onSelectionChange?.(trimmed);
    },
    [onSelectionChange]
  );

  const commitChange = useCallback(
    (next: string, forceHistory = false, editMode?: DraftEditMode) => {
      if (next === draft) return;
      const now = Date.now();
      if (forceHistory || now - lastPushAtRef.current > 700) {
        setPast((p) => [...p.slice(-59), draft]);
        lastPushAtRef.current = now;
      }
      setFuture([]);
      setLocalDraft(next, editMode);
    },
    [draft, setLocalDraft]
  );

  const handleUndo = useCallback(() => {
    if (past.length === 0) return;
    const prev = past[past.length - 1];
    setPast((p) => p.slice(0, -1));
    setFuture((f) => [draft, ...f.slice(0, 59)]);
    setLocalDraft(prev);
  }, [past, draft, setLocalDraft]);

  const handleRedo = useCallback(() => {
    if (future.length === 0) return;
    const next = future[0];
    setFuture((f) => f.slice(1));
    setPast((p) => [...p.slice(-59), draft]);
    setLocalDraft(next);
  }, [future, draft, setLocalDraft]);

  const persistDraft = useCallback(async () => {
    const contentToSave = currentDraft.current;
    if (contentToSave === source.current) return;
    if (!onSave) return;
    await onSave(contentToSave);
    source.current = contentToSave;
    recovery.forget(contentToSave);
  }, [onSave, recovery.forget]);

  const localSave = useDebouncedAutoSave({
    dirty,
    enabled: !managed && !recoveryPending,
    changeKey: draft,
    delayMs: 650,
    scope: autoSaveScope,
    onSave: persistDraft,
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : String(error));
    },
  });
  const saving = managed?.saving ?? localSave.saving;
  const handleSave = managed?.flush ?? localSave.flushNow;

  const handleCopyMarkdown = useCallback(() => {
    void navigator.clipboard?.writeText(draft).then(() => {
      setCopiedAll(true);
      flashToast("已复制全文 Markdown", 1800);
      setTimeout(() => setCopiedAll(false), 1600);
    });
  }, [draft, flashToast]);

  const handleCopyBlockLink = useCallback(
    (anchor: string) => {
      const target = documentFilePath ? `file://${encodeURI(documentFilePath)}#${anchor}` : `#${anchor}`;
      void navigator.clipboard?.writeText(target).then(() => {
        flashToast("已复制段落链接", 2000);
      });
    },
    [documentFilePath, flashToast]
  );

  // Track Changes (Revision Mode) controls
  const toggleRevisionMode = useCallback(() => {
    if (revisionBase === null) {
      if (mode === "preview") setMode(isMarkdown ? "rich" : "edit");
      setRevisionBase(draft);
      flashToast("已开启修订模式，后续修改将高亮追踪");
      return;
    }
    if (manualRevisions.length > 0) {
      setRevisionExitModal(true);
    } else {
      setRevisionBase(null);
    }
  }, [revisionBase, mode, isMarkdown, draft, manualRevisions.length, flashToast]);

  const resolveSingleRevision = useCallback(
    (change: ManualRevision, accept: boolean) => {
      if (revisionBase === null) return;
      if (accept) {
        if (revisionBase.slice(change.offset, change.offset + change.original.length) !== change.original) {
          flashToast("修订基准已变化，请核对最新修改");
          return;
        }
        setRevisionBase(
          replaceRevisionText(revisionBase, change.offset, change.original, change.replacement)
        );
      } else {
        if (draft.slice(change.draftOffset, change.draftOffset + change.replacement.length) !== change.replacement) {
          flashToast("正文已变化，请核对最新修改");
          return;
        }
        const restored = replaceRevisionText(
          draft,
          change.draftOffset,
          change.replacement,
          change.original
        );
        commitChange(restored, true);
      }
    },
    [revisionBase, draft, commitChange, flashToast]
  );

  const acceptAllRevisions = useCallback(() => {
    if (revisionBase === null) return;
    setRevisionBase(draft);
    flashToast("已接受全部修订");
  }, [revisionBase, draft, flashToast]);

  const rejectAllRevisions = useCallback(() => {
    if (revisionBase === null) return;
    commitChange(revisionBase, true);
    flashToast("已还原全部修订为起点内容");
  }, [revisionBase, commitChange, flashToast]);

  const handleExport = useCallback(
    async (format: MarkdownExportFormat) => {
      if (exporting) return;
      setExporting(true);
      try {
        const { exportMarkdownToFile } = await import("./markdown/Export.js");
        const res = await exportMarkdownToFile(documentTitle, format === "markdown" ? draft : body, format, {
          documentFilePath,
          projectRoot,
        });
        if (res.canceled) return;
        if (res.ok) {
          const labelMap: Record<MarkdownExportFormat, string> = {
            html: "HTML",
            docx: "Word (.docx)",
            pdf: "PDF",
            markdown: "Markdown",
            print: "打印",
          };
          flashToast(format === "print" ? "已打开打印窗口" : `已导出 ${labelMap[format]}`);
        } else if (res.error) {
          flashToast(`导出失败：${res.error}`, 4000);
        }
      } catch (error) {
        flashToast(`导出失败：${error instanceof Error ? error.message : String(error)}`, 4000);
      } finally {
        setExporting(false);
      }
    },
    [documentTitle, draft, body, exporting, documentFilePath, projectRoot, flashToast]
  );

  const sourceOps = useMarkdownSourceOps({
    draft,
    headerLength: header.length,
    mode,
    isMarkdown,
    projectRoot,
    documentFilePath,
    textareaRef,
    previewRef,
    richRef,
    setMode,
    setShowFind,
    commitChange,
    handleSave,
    handleUndo,
    handleRedo,
    updateSelection,
    flashToast,
  });

  const selectedKey = useRef("");
  useEffect(() => {
    const range = managed?.selection;
    if (mode === "preview") { selectedKey.current = ""; return; }
    if (!range || managed?.dirty || range.key === selectedKey.current) return;
    selectedKey.current = range.key;
    if (mode === "rich") setMode("edit");
    sourceOps.jumpToOffset(range.offset, range.length);
  }, [managed, mode, sourceOps]);

  const handledLineKey = useRef<string | null>(null);
  useEffect(() => {
    const effective =
      lineLocation ??
      (initialLine && initialLine >= 1 ? { kind: "line" as const, line: initialLine, column: 1, length: 0 } : undefined);
    if (!effective || recoveryPending) return;
    const key = `${effective.line}:${effective.column}:${effective.length ?? 0}:${lineSeq ?? 0}`;
    if (handledLineKey.current === key) return;
    handledLineKey.current = key;
    const text = currentDraft.current;
    let start = 0;
    for (let line = 1; line < effective.line; line++) {
      const newline = text.indexOf("\n", start);
      if (newline < 0) return;
      start = newline + 1;
    }
    start += Math.max(0, effective.column - 1);
    if (mode === "rich") setMode("edit");
    sourceOps.jumpToOffset(start, effective.length);
  }, [lineLocation, initialLine, lineSeq, draft, mode, recoveryPending, sourceOps]);

  function handleInsertPickedAttachments(items: PickedAttachmentItem[]) {
    if (items.length === 0) return;
    const snippet = formatPickedAttachmentsAsMarkdown(items, documentFilePath, projectRoot);
    if (mode === "rich" && richRef.current) {
      richRef.current.insertMarkdown(snippet);
    } else {
      sourceOps.insertSnippet(snippet);
    }
    flashToast(
      items.length === 1 ? `已插入附件：${items[0].label}` : `已插入 ${items.length} 份附件`
    );
  }

  const lineCount = useMemo(() => (body ? body.split("\n").length : 0), [body]);
  const readingMinutes = useMemo(() => estimateReadingMinutes(body), [body]);
  const isSourceEditing = mode === "edit" || mode === "split";
  const isRichMode = isMarkdown && mode === "rich";
  const revisionActive = revisionBase !== null;

  return (
    <div
      className={`mde-root ${compact ? "compact" : ""}`}
      onKeyDownCapture={(event) => {
        if (
          !event.nativeEvent.isComposing &&
          event.currentTarget.getClientRects().length &&
          (event.metaKey || event.ctrlKey) &&
          event.key.toLowerCase() === "s"
        ) {
          event.preventDefault();
          event.stopPropagation();
          void handleSave();
        }
      }}
    >
      <MarkdownEditorHeader
        mode={mode}
        embeddedActions={managed?.actions}
        headerStart={managed && (mode === "preview" ? managed.navigation : managed.titleInput)}
        isMarkdown={isMarkdown}
        isRichMode={isRichMode}
        isSourceEditing={isSourceEditing}
        documentTitle={documentTitle}
        documentBadge={documentBadge}
        dirty={dirty}
        saving={saving}
        savedTip={false}
        copiedAll={copiedAll}
        exporting={exporting}
        recoveryPending={recoveryPending}
        showOutline={showOutline}
        showFind={showFind}
        revisionActive={revisionActive}
        canUndo={past.length > 0}
        canRedo={future.length > 0}
        backLabel={backLabel}
        fileActions={fileActions}
        effectiveAiStatus={effectiveAiStatus}
        browsedAi={browsedAi}
        setToolbarHost={setToolbarHost}
        onBack={
          onBack
            ? async () => {
                if (await handleSave()) onBack();
              }
            : undefined
        }
        onSetMode={async (nextMode) => {
          if (nextMode === "preview" && dirty && !(await handleSave())) return;
          setMode(nextMode);
        }}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onApplyWrap={sourceOps.applyWrap}
        onApplyLinePrefix={sourceOps.applyLinePrefix}
        onInsertSnippet={sourceOps.insertSnippet}
        onOpenAttachmentPicker={managed ? undefined : () => setShowAttachmentPicker(true)}
        onOpenImageUpload={managed ? undefined : () => fileImageInputRef.current?.click()}
        onBrowseAiChanges={handleBrowseAiChanges}
        onOpenInlineAiReply={onOpenInlineAiReply}
        onTriggerCreateFromDocument={
          onCreateFromDocument
            ? () => {
                void (async () => {
                  if (dirty && !(await handleSave())) return;
                  onCreateFromDocument();
                })();
              }
            : undefined
        }
        onTriggerRewriteDocument={onRewriteDocument}
        rewriteDocumentLabel={rewriteDocumentLabel}
        rewriteDocumentActive={rewriteDocumentActive}
        onTriggerAskHere={
          onAskHere
            ? () =>
                onAskHere(
                  mode === "preview"
                    ? sourceOps.currentPreviewSelection(selectedText)
                    : selectedText
                )
            : undefined
        }
        onToggleOutline={() => setShowOutline(!showOutline)}
        onToggleFind={() => {
          if (mode === "preview") setMode(isMarkdown ? "rich" : "edit");
          setShowFind(!showFind);
        }}
        onToggleRevisionMode={toggleRevisionMode}
        onCopyMarkdown={handleCopyMarkdown}
        onExport={(format) => void handleExport(format)}
        onSave={() => void handleSave()}
      />
      <input
        ref={fileImageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,image/bmp"
        style={{ display: "none" }}
        onChange={sourceOps.handleSourceImageUpload}
      />
      {headerBanner}
      {recovery.error && (
        <div role="alert" className="disk-conflict-banner">
          本地草稿空间不足，请保存文件以保留修改。
        </div>
      )}

      {recoverableDraft && (
        <MarkdownDraftRecoveryBanner
          savedAt={recoverableDraft.savedAt}
          onRestore={() => {
            const restoredMode = isMarkdown ? recoverableDraft.mode ?? "edit" : "edit";
            commitChange(recoverableDraft.content, true, restoredMode);
            setMode(restoredMode);
            flashToast("已恢复未保存草稿");
          }}
          onIgnore={() => {
            recovery.forget(recoverableDraft.content);
          }}
        />
      )}



      {(revisionActive || aiDrafts.length > 0) && (
        <RevisionReviewLayer
          hostRef={bodyHostRef}
          body={draft}
          viewMode={mode}
          revisionActive={revisionActive}
          revisions={manualRevisions}
          onResolve={resolveSingleRevision}
          onAcceptAll={acceptAllRevisions}
          onRejectAll={rejectAllRevisions}
          onExitRevision={toggleRevisionMode}
          aiDrafts={aiDrafts}
          browseAiSignal={browseAiSignal}
          hideAiBanner={Boolean(effectiveAiStatus)}
          onAcceptAiDraft={async (aiDraft) => {
            try {
              const latestText = currentDraft.current;
              const nextContent = applyTextReplacement(latestText, aiDraft.originalText, aiDraft.replacement);
              if (onAcceptAiDraft) await onAcceptAiDraft(aiDraft, nextContent);
              source.current = nextContent;
              currentDraft.current = nextContent;
              recovery.forget(nextContent);
              setPast((p) => [...p.slice(-59), latestText]);
              setFuture([]);
              setDraft(nextContent);
              flashToast("已采纳 AI 修订并写回文件");
            } catch (error) {
              flashToast(error instanceof Error ? error.message : String(error));
              throw error;
            }
          }}
          onRejectAiDraft={async (draftId) => {
            try {
              if (onRejectAiDraft) await onRejectAiDraft(draftId);
              flashToast("已拒绝该条 AI 修订");
            } catch (error) {
              flashToast(error instanceof Error ? error.message : String(error));
            }
          }}
          onRefineAiDraft={onRefineAiDraft}
        />
      )}

      {showFind && !isRichMode && (
        <MarkdownFindReplaceBar
          findQuery={sourceOps.findQuery}
          replaceQuery={sourceOps.replaceQuery}
          matchCount={sourceOps.matchOffsets.length}
          activeMatchIdx={sourceOps.activeMatchIdx}
          onFindQueryChange={sourceOps.setFindQuery}
          onReplaceQueryChange={sourceOps.setReplaceQuery}
          onJumpMatch={sourceOps.jumpMatch}
          onReplaceCurrent={sourceOps.handleReplaceCurrent}
          onReplaceAll={sourceOps.handleReplaceAll}
          onClose={() => setShowFind(false)}
        />
      )}

      <div
        ref={bodyHostRef}
        className={`mde-body mode-${mode} ${showOutline ? "with-outline" : ""} ${revisionActive ? "in-revision" : ""}`}
      >
        {showOutline && (
          <MarkdownOutlineSidebar
            headings={headings}
            minHeadingLevel={minHeadingLevel}
            onJumpToHeading={sourceOps.jumpToHeading}
          />
        )}

        {isRichMode && (
          <RichMarkdownSurface
            ref={richRef}
            value={body}
            isolateResources={!!managed}
            documentTitle={documentTitle}
            toolbarHost={toolbarHost}
            onAskHere={onAskHere}
            inlineAiStatus={effectiveAiStatus}
            onBrowseAiChanges={handleBrowseAiChanges}
            onOpenInlineAiReply={onOpenInlineAiReply}
            documentFilePath={documentFilePath}
            projectRoot={projectRoot}
            compact={compact}
            placeholder={placeholder}
            showFind={showFind}
            onCloseFind={() => setShowFind(false)}
            onChange={(next) => {
              const separator =
                header && next && !header.endsWith("\n")
                  ? header.includes("\r\n")
                    ? "\r\n"
                    : "\n"
                  : "";
              commitChange(header + separator + next, false);
            }}
            onSaveShortcut={() => void handleSave()}
            onOpenFindShortcut={() => setShowFind(true)}
            onSelectionChange={updateSelection}
            onAskAiForSelection={onAskAiForSelection}
            onCopyBlockLink={managed ? undefined : handleCopyBlockLink}
            onOpenAttachmentPicker={managed ? undefined : () => setShowAttachmentPicker(true)}
            onOpenLocalFile={onOpenLocalFile}
            onOpenWebUrl={onOpenWebUrl}
          />
        )}

        {(mode === "edit" || mode === "split") && (
          <textarea
            ref={textareaRef}
            className="mde-textarea"
            aria-label={managed ? "文档正文" : undefined}
            value={draft}
            placeholder={placeholder}
            spellCheck={false}
            onChange={(e) => sourceOps.changeSource(e.target.value)}
            onKeyDown={sourceOps.handleEditorKeyDown}
            onSelect={sourceOps.handleEditorSelect}
            onMouseUp={sourceOps.handleEditorSelect}
          />
        )}

        {(mode === "preview" || mode === "split") && (
          <div
            ref={previewRef}
            className="mde-preview"
            tabIndex={0}
            onMouseUp={sourceOps.syncPreviewSelection}
            onKeyUp={sourceOps.syncPreviewSelection}
          >
            {managed ? managed.preview(body) : isMarkdown ? (
              <MarkdownView
                trackSourcePositions={Boolean(onAskAiForSelection)}
                content={body || "（空文档）"}
                documentFilePath={documentFilePath}
                projectRoot={projectRoot}
                onOpenLocalFile={onOpenLocalFile}
                onOpenWebUrl={onOpenWebUrl}
              />
            ) : (
              <pre className="space-code-view">{draft}</pre>
            )}
          </div>
        )}
      </div>

      {selectedText && !isRichMode && !managed && (
        <MarkdownSelectionBar
          selectedLength={selectedText.length}
          onSaveAsTodo={() => {
            const text =
              mode === "preview"
                ? sourceOps.currentPreviewSelection(selectedText)
                : selectedText;
            void captureSelectedTextAsTodo(text, documentTitle);
          }}
          onSendToLoom={() => {
            const text =
              mode === "preview"
                ? sourceOps.currentPreviewSelection(selectedText)
                : selectedText;
            void captureSelectedTextToLoom(text, documentTitle);
          }}
          onAskHere={
            onAskHere
              ? () =>
                  onAskHere(
                    mode === "preview"
                      ? sourceOps.currentPreviewSelection(selectedText)
                      : selectedText
                  )
              : undefined
          }
          onAskAiForSelection={
            onAskAiForSelection ? () => onAskAiForSelection(selectedText, undefined, sourceOps.selectedSourceStart(selectedText)) : undefined
          }
        />
      )}

      <MarkdownStatusBar
        lineCount={lineCount}
        charCount={body.length}
        isMarkdown={isMarkdown}
        readingMinutes={readingMinutes}
        revisionActive={revisionActive}
        pendingRevisionCount={manualRevisions.length}
        readOnly={mode === "preview"}
        dirty={dirty}
        saving={saving}
      />

      <WorkspaceAttachmentPicker
        open={showAttachmentPicker}
        mode="insert"
        title="插入附件 / 参考文件"
        subtitle="项目内可按分类挑选或搜索；项目外点击右侧直接弹出系统文件浏览器"
        projectRoot={projectRoot}
        excludeFilePath={documentFilePath}
        onClose={() => setShowAttachmentPicker(false)}
        onPickItems={handleInsertPickedAttachments}
      />

      {revisionExitModal && (
        <MarkdownRevisionExitModal
          pendingCount={manualRevisions.length}
          onCancel={() => setRevisionExitModal(false)}
          onConfirm={() => {
            setRevisionBase(null);
            setRevisionExitModal(false);
          }}
        />
      )}
    </div>
  );
}
