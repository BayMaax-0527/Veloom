import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { pathToFileUrl } from "@veloom/shared/WorkspacePath.js";
import { splitLeadingDocMetaPrefix } from "../../../shared/src/DocDictationHelpers.js";
import { applyTextReplacement } from "../../../shared/src/TextDrafts.js";
import type { CanvasDraftRecord, SearchLocation } from "../../../shared/src/Types.js";
import { DocumentMarkdown } from "./markdown/DocumentMarkdown.js";
import { RichMarkdownSurface, type RichMarkdownSurfaceHandle } from "./markdown/RichMarkdownSurface.js";
import {
  MarkdownDocAudioOverlay,
  type MarkdownDocAudioBarHandle,
  type MarkdownDocAudioPlayerState,
} from "./markdown/MarkdownDocAudioBar.js";
import { useMarkdownEditorDictation } from "./markdown/UseMarkdownEditorDictation.js";
import type { MarkdownExportFormat } from "./markdown/Export.js";
import { computeManualRevisions, replaceRevisionText, type ManualRevision } from "./markdown/Revisions.js";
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
import { useMarkdownSourceOps, usePreviewReadingPosition } from "./markdown/MarkdownEditorSourceOps.js";
import { useDebouncedAutoSave, type AutoSaveScope } from "./AutoSaveRegistry.js";
import { useT } from "../app/UseLocale.js";
import type { DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import { useEditorDraft, type DraftEditMode } from "./EditorDrafts.js";
import { useFloatingToast } from "./FloatingToast.js";
import {
  getWindowSelectionAnchor,
  rectToFloatingAnchor,
  type FloatingSelectionAnchor,
} from "./FloatingSelectionBar.js";
import { WorkspaceAttachmentPicker, type PickedAttachmentItem } from "./WorkspaceAttachmentPicker.js";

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
    manualSave?: boolean;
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
  onRewriteDocument?: () => void;
  rewriteDocumentLabel?: string;
  rewriteDocumentActive?: boolean;
  onOpenLocalFile?: (filePath: string, line?: number, location?: SearchLocation) => void;
  onOpenWebUrl?: (url: string) => void;
  aiDrafts?: CanvasDraftRecord[];
  inlineAiStatus?: DocumentAiStatus | null;
  onOpenInlineAiReply?: () => void;
  onAcceptAiDraft?: (draft: CanvasDraftRecord, nextContent: string) => Promise<void>;
  onRejectAiDraft?: (draftId: string) => Promise<void>;
  onRefineAiDraft?: (draft: CanvasDraftRecord, instruction: string) => void;
}

type EditorProps = Props &
  ({ managed: NonNullable<Props["managed"]> } | { onSave: NonNullable<Props["onSave"]> });
export function MarkdownEditor(props: EditorProps) {
  return (
    <MarkdownEditorDocument
      key={props.managed?.id ?? props.documentFilePath ?? props.documentTitle}
      {...props}
    />
  );
}

function MarkdownEditorDocument({
  value,
  documentTitle,
  documentBadge,
  documentFilePath,
  projectRoot,
  isMarkdown = true,
  separateFrontmatter = false,
  compact = false,
  fileActions,
  headerBanner,
  onBack,
  backLabel,
  managed,
  initialMode = "preview",
  autoSaveScope,
  initialLine,
  lineSeq,
  lineLocation,
  placeholder,
  onSave,
  onContentChange,
  onDirtyChange,
  onSelectionChange,
  onAskAiForSelection,
  onAskHere,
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
  const { t } = useT();
  const effectiveDocumentTitle = documentTitle ?? t("cc.mdEditor.untitledDoc");
  const effectiveBackLabel = backLabel ?? t("cc.mdEditor.backToFiles");
  const effectivePlaceholder = placeholder ?? t("cc.mdEditor.placeholder");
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
  const audioBarRef = useRef<MarkdownDocAudioBarHandle | null>(null);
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

  const dirty = managed?.dirty ?? draft !== value;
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

  // Slice leading frontmatter (optional) + leading veloom-audio comments so WYSIWYG never renders/escapes them.
  const { prefix: header, body } = useMemo(
    () => (isMarkdown ? splitLeadingDocMetaPrefix(draft, separateFrontmatter) : { prefix: "", body: draft }),
    [draft, isMarkdown, separateFrontmatter]
  );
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
      flashToast(t("cc.mdEditor.copiedMarkdown"), 1800);
      setTimeout(() => setCopiedAll(false), 1600);
    });
  }, [draft, flashToast, t]);

  const handleCopyBlockLink = useCallback(
    (anchor: string) => {
      const target = documentFilePath ? `${pathToFileUrl(documentFilePath)}#${anchor}` : `#${anchor}`;
      void navigator.clipboard?.writeText(target).then(() => {
        flashToast(t("cc.mdEditor.copiedBlockLink"), 2000);
      });
    },
    [documentFilePath, flashToast, t]
  );

  // Track Changes (Revision Mode) controls
  const toggleRevisionMode = useCallback(() => {
    if (revisionBase === null) {
      if (mode === "preview") setMode(isMarkdown ? "rich" : "edit");
      setRevisionBase(draft);
      flashToast(t("cc.mdEditor.revisionOn"));
      return;
    }
    if (manualRevisions.length > 0) {
      setRevisionExitModal(true);
    } else {
      setRevisionBase(null);
    }
  }, [revisionBase, mode, isMarkdown, draft, manualRevisions.length, flashToast, t]);

  const resolveSingleRevision = useCallback(
    (change: ManualRevision, accept: boolean) => {
      if (revisionBase === null) return;
      if (accept) {
        if (revisionBase.slice(change.offset, change.offset + change.original.length) !== change.original) {
          flashToast(t("cc.mdEditor.revisionBaseChanged"));
          return;
        }
        setRevisionBase(
          replaceRevisionText(revisionBase, change.offset, change.original, change.replacement)
        );
      } else {
        if (
          draft.slice(change.draftOffset, change.draftOffset + change.replacement.length) !==
          change.replacement
        ) {
          flashToast(t("cc.mdEditor.bodyChanged"));
          return;
        }
        const restored = replaceRevisionText(draft, change.draftOffset, change.replacement, change.original);
        commitChange(restored, true);
      }
    },
    [revisionBase, draft, commitChange, flashToast, t]
  );

  const acceptAllRevisions = useCallback(() => {
    if (revisionBase === null) return;
    setRevisionBase(draft);
    flashToast(t("cc.mdEditor.acceptedAllRevisions"));
  }, [revisionBase, draft, flashToast, t]);

  const rejectAllRevisions = useCallback(() => {
    if (revisionBase === null) return;
    commitChange(revisionBase, true);
    flashToast(t("cc.mdEditor.rejectedAllRevisions"));
  }, [revisionBase, commitChange, flashToast, t]);

  const handleExport = useCallback(
    async (format: MarkdownExportFormat) => {
      if (exporting) return;
      setExporting(true);
      try {
        const { exportMarkdownToFile } = await import("./markdown/Export.js");
        const res = await exportMarkdownToFile(
          effectiveDocumentTitle,
          format === "markdown" ? draft : body,
          format,
          {
            documentFilePath,
            projectRoot,
          }
        );
        if (res.canceled) return;
        if (res.ok) {
          const labelMap: Record<MarkdownExportFormat, string> = {
            html: "HTML",
            docx: "Word (.docx)",
            pdf: "PDF",
            png: "PNG",
            markdown: "Markdown",
            print: t("cc.mdEditor.printLabel"),
          };
          flashToast(
            format === "print"
              ? t("cc.mdEditor.openedPrint")
              : t("cc.mdEditor.exportedFormat", { format: labelMap[format] })
          );
        } else if (res.error) {
          flashToast(t("cc.mdEditor.exportFailed", { error: res.error }), 4000);
        }
      } catch (error) {
        flashToast(
          t("cc.mdEditor.exportFailed", { error: error instanceof Error ? error.message : String(error) }),
          4000
        );
      } finally {
        setExporting(false);
      }
    },
    [effectiveDocumentTitle, draft, body, exporting, documentFilePath, projectRoot, flashToast, t]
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
    if (mode === "preview") {
      selectedKey.current = "";
      return;
    }
    if (!range || managed?.dirty || range.key === selectedKey.current) return;
    selectedKey.current = range.key;
    if (mode === "rich") setMode("edit");
    sourceOps.jumpToOffset(range.offset, range.length);
  }, [managed, mode, sourceOps]);

  const handledLineKey = useRef<string | null>(null);
  useEffect(() => {
    const effective =
      lineLocation ??
      (initialLine && initialLine >= 1
        ? { kind: "line" as const, line: initialLine, column: 1, length: 0 }
        : undefined);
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
      items.length === 1
        ? t("cc.mdEditor.insertedOne", { label: items[0].label })
        : t("cc.mdEditor.insertedMany", { count: items.length })
    );
  }

  const isSourceEditing = mode === "edit" || mode === "split";
  const isRichMode = isMarkdown && mode === "rich";
  const editorRootRef = useRef<HTMLDivElement | null>(null);
  const selectionAnchorRectRef = useRef<FloatingSelectionAnchor | null>(null);
  const [audioPlayerState, setAudioPlayerState] = useState<MarkdownDocAudioPlayerState>({
    playing: false,
    viewMode: "closed",
    currentTime: 0,
  });
  const { dictation, linkedAudioPaths, handleToggleDictation, handleTimestampClick, handleBodyBlurCapture } =
    useMarkdownEditorDictation({
      isMarkdown,
      managed: Boolean(managed),
      mode,
      isRichMode,
      draft,
      documentFilePath,
      projectRoot,
      currentDraftRef: currentDraft,
      textareaRef,
      previewRef,
      bodyHostRef,
      richRef,
      audioBarRef,
      audioPlayerState,
      setLocalDraft,
      flashToast,
    });

  const lineCount = useMemo(() => (body ? body.split("\n").length : 0), [body]);
  const readingMinutes = useMemo(() => estimateReadingMinutes(body), [body]);
  const revisionActive = revisionBase !== null;

  return (
    <div
      ref={editorRootRef}
      tabIndex={-1}
      className={`mde-root ${compact ? "compact" : ""}`}
      onKeyDownCapture={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229 || !(e.metaKey || e.ctrlKey)) return;
        if (!e.currentTarget.getClientRects().length) return;
        const k = e.key.toLowerCase();
        if (k === "s") {
          e.preventDefault();
          e.stopPropagation();
          void handleSave();
        } else if (k === "f" && mode !== "preview") {
          e.preventDefault();
          e.stopPropagation();
          setShowFind(true);
        }
      }}
    >
      <MarkdownEditorHeader
        mode={mode}
        embeddedActions={managed?.actions}
        manualSave={managed?.manualSave}
        headerStart={managed && (mode === "preview" ? managed.navigation : managed.titleInput)}
        isMarkdown={isMarkdown}
        isRichMode={isRichMode}
        isSourceEditing={isSourceEditing}
        documentTitle={effectiveDocumentTitle}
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
        backLabel={effectiveBackLabel}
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
          if (nextMode === "preview" && dirty && !managed?.manualSave && !(await handleSave())) return;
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
        onTriggerRewriteDocument={onRewriteDocument}
        rewriteDocumentLabel={rewriteDocumentLabel}
        rewriteDocumentActive={rewriteDocumentActive}
        dictation={dictation}
        onToggleDictation={handleToggleDictation}
        hasLinkedAudio={linkedAudioPaths.length > 0}
        audioCardActive={audioPlayerState.viewMode === "card"}
        onToggleAudioCard={() => audioBarRef.current?.toggleFullCard()}
        onTriggerAskHere={
          onAskHere
            ? () =>
                onAskHere(mode === "preview" ? sourceOps.currentPreviewSelection(selectedText) : selectedText)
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
      <MarkdownDocAudioOverlay
        ref={audioBarRef}
        linkedAudioPaths={linkedAudioPaths}
        documentFilePath={documentFilePath}
        projectRoot={projectRoot}
        editorRootRef={editorRootRef}
        isDictating={dictation.phase !== "idle"}
        activeAudioRelPath={dictation.activeAudioRelPath}
        onPlayerStateChange={setAudioPlayerState}
        onSendToAi={
          onAskHere
            ? () => onAskHere(t("mr.dictation.sendToAiPrompt"))
            : onRewriteDocument
              ? onRewriteDocument
              : undefined
        }
      />
      {recovery.error && (
        <div role="alert" className="disk-conflict-banner">
          {t("cc.mdEditor.draftStorageLow")}
        </div>
      )}

      {recoverableDraft && (
        <MarkdownDraftRecoveryBanner
          savedAt={recoverableDraft.savedAt}
          onRestore={() => {
            const restoredMode = isMarkdown ? (recoverableDraft.mode ?? "edit") : "edit";
            commitChange(recoverableDraft.content, true, restoredMode);
            setMode(restoredMode);
            flashToast(t("cc.mdEditor.restoredDraft"));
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
          hideAiBanner={effectiveAiStatus?.phase === "ready"}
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
              flashToast(t("cc.mdEditor.acceptedAiDraft"));
            } catch (error) {
              flashToast(error instanceof Error ? error.message : String(error));
              throw error;
            }
          }}
          onRejectAiDraft={async (draftId) => {
            try {
              if (onRejectAiDraft) await onRejectAiDraft(draftId);
              flashToast(t("cc.mdEditor.rejectedAiDraft"));
            } catch (error) {
              flashToast(error instanceof Error ? error.message : String(error));
            }
          }}
          onRefineAiDraft={onRefineAiDraft}
        />
      )}

      <div
        ref={bodyHostRef}
        className={`mde-body mode-${mode} ${showOutline ? "with-outline" : ""} ${revisionActive ? "in-revision" : ""}`}
        onClick={handleTimestampClick}
        onBlurCapture={handleBodyBlurCapture}
      >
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
            documentTitle={effectiveDocumentTitle}
            toolbarHost={toolbarHost}
            onAskHere={onAskHere}
            inlineAiStatus={effectiveAiStatus}
            onBrowseAiChanges={handleBrowseAiChanges}
            onOpenInlineAiReply={onOpenInlineAiReply}
            documentFilePath={documentFilePath}
            projectRoot={projectRoot}
            compact={compact}
            placeholder={effectivePlaceholder}
            showFind={showFind}
            onCloseFind={() => setShowFind(false)}
            onChange={(next) => {
              const separator =
                header && next && !header.endsWith("\n") ? (header.includes("\r\n") ? "\r\n" : "\n") : "";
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
            aria-label={managed ? t("cc.mdEditor.bodyAria") : undefined}
            value={draft}
            placeholder={effectivePlaceholder}
            spellCheck={false}
            onChange={(e) => sourceOps.changeSource(e.target.value)}
            onKeyDown={sourceOps.handleEditorKeyDown}
            onSelect={sourceOps.handleEditorSelect}
            onMouseUp={(e) => {
              selectionAnchorRectRef.current = {
                top: e.clientY - 12,
                bottom: e.clientY + 12,
                left: e.clientX,
                right: e.clientX,
              };
              sourceOps.handleEditorSelect();
            }}
          />
        )}

        {(mode === "preview" || mode === "split") && (
          <div
            ref={previewRef}
            className="mde-preview"
            tabIndex={0}
            onMouseUp={() => {
              selectionAnchorRectRef.current = getWindowSelectionAnchor();
              sourceOps.syncPreviewSelection();
            }}
            onKeyUp={() => {
              selectionAnchorRectRef.current = getWindowSelectionAnchor();
              sourceOps.syncPreviewSelection();
            }}
          >
            {managed ? (
              managed.preview(body)
            ) : isMarkdown ? (
              <DocumentMarkdown
                trackSourcePositions={Boolean(onAskAiForSelection)}
                enableTimestampLinks={linkedAudioPaths.length > 0 && dictation.phase === "idle"}
                content={body || t("cc.mdEditor.emptyDoc")}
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
          repositionKey={`${mode}:${selectedText.length}`}
          boundaryRef={mode === "preview" ? previewRef : bodyHostRef}
          getAnchor={() =>
            mode === "preview"
              ? (getWindowSelectionAnchor() ?? selectionAnchorRectRef.current)
              : (selectionAnchorRectRef.current ??
                rectToFloatingAnchor(textareaRef.current?.getBoundingClientRect()))
          }
          onClear={() => {
            window.getSelection()?.removeAllRanges();
            updateSelection("");
          }}
          onSaveAsTodo={() => {
            const text = mode === "preview" ? sourceOps.currentPreviewSelection(selectedText) : selectedText;
            void captureSelectedTextAsTodo(text, effectiveDocumentTitle);
          }}
          onSendToLoom={() => {
            const text = mode === "preview" ? sourceOps.currentPreviewSelection(selectedText) : selectedText;
            void captureSelectedTextToLoom(text, effectiveDocumentTitle);
          }}
          onAskHere={
            onAskHere
              ? () =>
                  onAskHere(
                    mode === "preview" ? sourceOps.currentPreviewSelection(selectedText) : selectedText
                  )
              : undefined
          }
          onAskAiForSelection={
            onAskAiForSelection
              ? () =>
                  onAskAiForSelection(selectedText, undefined, sourceOps.selectedSourceStart(selectedText))
              : undefined
          }
        />
      )}

      <MarkdownStatusBar
        manualSave={managed?.manualSave}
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
        title={t("cc.mdEditor.attachPickerTitle")}
        subtitle={t("cc.mdEditor.attachPickerSub")}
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
