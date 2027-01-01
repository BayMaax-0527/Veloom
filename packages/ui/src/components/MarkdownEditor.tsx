import type { CanvasDraftRecord, SearchLocation } from "@veloom/shared";
import { splitLeadingDocMetaPrefix } from "@veloom/shared/DocDictationHelpers.js";
import { applyTextReplacement } from "@veloom/shared/TextDrafts.js";
import { pathToFileUrl } from "@veloom/shared/WorkspacePath.js";
import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { type AutoSaveScope, useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import type { DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import { type DraftEditMode, useEditorDraft } from "./EditorDrafts.js";
import type { ToolbarActionItem } from "./EditorTools.js";
import { useFloatingToast } from "./FloatingToast.js";
import { MarkdownEditorSurface } from "./MarkdownEditorSurface.js";
import { canIngestDocToLoomi, runIngestMarkdownToLoomi } from "./MediaTranscribeActions.js";
import {
  type MarkdownDocAudioBarHandle,
  MarkdownDocAudioOverlay,
  type MarkdownDocAudioPlayerState,
} from "./markdown/MarkdownDocAudioBar.js";
import {
  countLinesFast,
  estimateReadingMinutes,
  extractHeadings,
  formatPickedAttachmentsAsMarkdown,
  LARGE_MARKDOWN_FILE_CHARS,
  type MarkdownEditorMode,
  pushUndoSnapshot,
  resolveMode,
} from "./markdown/MarkdownEditorHelpers.js";
import {
  MarkdownDraftRecoveryBanner,
  MarkdownRevisionExitModal,
  MarkdownStatusBar,
} from "./markdown/MarkdownEditorOverlays.js";
import { useMarkdownSourceOps, usePreviewReadingPosition } from "./markdown/MarkdownEditorSourceOps.js";
import { MarkdownEditorHeader } from "./markdown/MarkdownEditorToolbar.js";
import { RevisionReviewLayer } from "./markdown/RevisionReviewLayer.js";
import type { RichMarkdownSurfaceHandle } from "./markdown/RichMarkdownSurface.js";
import { useMarkdownEditorDictation } from "./markdown/UseMarkdownEditorDictation.js";
import { useMarkdownRevisions } from "./UseMarkdownRevisions.js";
import { type PickedAttachmentItem, WorkspaceAttachmentPicker } from "./WorkspaceAttachmentPicker.js";

export type { MarkdownEditorMode };

interface Props {
  value: string;
  documentTitle?: string;
  documentBadge?: string;
  documentFilePath?: string;
  projectRoot?: string;
  projectId?: string | null;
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
  audioLocation?: Extract<SearchLocation, { kind: "audio" }>;
  audioSeq?: number;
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
  projectId,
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
  audioLocation,
  audioSeq,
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
  const isManaged = Boolean(managed);
  const effectiveDocumentTitle = documentTitle ?? t("cc.mdEditor.untitledDoc");
  const effectiveBackLabel = backLabel ?? t("cc.mdEditor.backToFiles");
  const effectivePlaceholder = placeholder ?? t("cc.mdEditor.placeholder");
  const [requestedMode, setMode] = useState<MarkdownEditorMode>(() => {
    const resolved = resolveMode(managed?.dirty ? "edit" : initialMode, isMarkdown);
    if (
      isMarkdown &&
      value.length > LARGE_MARKDOWN_FILE_CHARS &&
      (resolved === "rich" || resolved === "split")
    ) {
      return "edit";
    }
    return resolved;
  });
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

  // Utility panels
  const [showOutline, setShowOutline] = useState(false);
  const [showFind, setShowFind] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const bodyHostRef = useRef<HTMLDivElement | null>(null);
  const richRef = useRef<RichMarkdownSurfaceHandle | null>(null);
  const audioBarRef = useRef<MarkdownDocAudioBarHandle | null>(null);
  const fileImageInputRef = useRef<HTMLInputElement | null>(null);
  const editorRootRef = useRef<HTMLDivElement | null>(null);
  const lastPushAtRef = useRef<number>(0);
  const copyTimerRef = useRef<number | null>(null);
  const rebaseRevisionBaseRef = useRef<((transform: (base: string) => string) => void) | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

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
    if (isManaged && value === currentDraft.current) {
      source.current = value;
      return;
    }
    const previouslyClean = isManaged || currentDraft.current === source.current;
    source.current = value;
    if (!previouslyClean && currentDraft.current !== value) return;
    currentDraft.current = value;
    rebaseRevisionBaseRef.current?.(() => value);
    setDraft(value);
    setPast([]);
    setFuture([]);
    setSelectedText("");
  }, [value, isManaged]);

  useEffect(() => {
    if (!isManaged) {
      const resolved = resolveMode(initialMode, isMarkdown);
      setMode(
        isMarkdown &&
          currentDraft.current.length > LARGE_MARKDOWN_FILE_CHARS &&
          (resolved === "rich" || resolved === "split")
          ? "edit"
          : resolved
      );
    }
  }, [initialMode, isMarkdown, isManaged]);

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
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    onContentChange?.(draft);
  }, [draft, onContentChange]);

  // Slice leading frontmatter (optional) + leading veloom-audio comments so WYSIWYG never renders/escapes them.
  const { prefix: header, body } = useMemo(
    () => (isMarkdown ? splitLeadingDocMetaPrefix(draft, separateFrontmatter) : { prefix: "", body: draft }),
    [draft, isMarkdown, separateFrontmatter]
  );
  const isLargeMarkdown = isMarkdown && body.length > LARGE_MARKDOWN_FILE_CHARS;
  const headings = useMemo(
    () =>
      isMarkdown && (!isLargeMarkdown || showOutline)
        ? extractHeadings(body).map((h) => ({
            ...h,
            offset: h.offset + header.length,
            line: h.line + (header.match(/\n/g)?.length ?? 0),
          }))
        : [],
    [body, header, isMarkdown, isLargeMarkdown, showOutline]
  );
  const minHeadingLevel = useMemo(
    () => (headings.length > 0 ? Math.min(...headings.map((h) => h.level)) : 1),
    [headings]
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
        setPast((p) => pushUndoSnapshot(p, draft));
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
    setFuture((f) => pushUndoSnapshot([...f].reverse(), draft).reverse());
    setLocalDraft(prev);
  }, [past, draft, setLocalDraft]);

  const handleRedo = useCallback(() => {
    if (future.length === 0) return;
    const next = future[0];
    setFuture((f) => f.slice(1));
    setPast((p) => pushUndoSnapshot(p, draft));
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
    isDirty: () => (managed ? managed.dirty : currentDraft.current !== source.current),
    enabled: !isManaged && !recoveryPending,
    changeKey: draft,
    getChangeKey: () => currentDraft.current,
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
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedAll(false);
      }, 1600);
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

  const {
    revisionActive,
    revisionExitModal,
    setRevisionExitModal,
    manualRevisions,
    exporting,
    toggleRevisionMode,
    resolveSingleRevision,
    acceptAllRevisions,
    rejectAllRevisions,
    confirmExitRevision,
    rebaseRevisionBase,
    handleExport,
  } = useMarkdownRevisions({
    draft,
    body,
    mode,
    isMarkdown,
    effectiveDocumentTitle,
    documentFilePath,
    projectRoot,
    setMode,
    commitChange,
    flashToast,
  });
  rebaseRevisionBaseRef.current = rebaseRevisionBase;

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
  }, [lineLocation, initialLine, lineSeq, mode, recoveryPending, sourceOps]);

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
  const [audioPlayerState, setAudioPlayerState] = useState<MarkdownDocAudioPlayerState>({
    playing: false,
    viewMode: "closed",
    currentTime: 0,
  });
  const [ingestingToLoomi, setIngestingToLoomi] = useState(false);
  const ensurePreviewForAudio = useCallback(() => {
    if (!dirty) setMode("preview");
  }, [dirty]);
  const { dictation, linkedAudioPaths, handleToggleDictation, handleTimestampClick, handleBodyBlurCapture } =
    useMarkdownEditorDictation({
      isMarkdown,
      managed: isManaged,
      mode,
      isRichMode,
      draft,
      documentFilePath,
      projectRoot,
      audioLocation,
      audioSeq,
      onEnsurePreviewMode: ensurePreviewForAudio,
      currentDraftRef: currentDraft,
      textareaRef,
      previewRef,
      bodyHostRef,
      richRef,
      audioBarRef,
      audioPlayerState,
      setLocalDraft,
      onFlushAutoSave: () => {
        void handleSave();
      },
      flashToast,
    });
  const canIngestTranscript =
    isMarkdown &&
    !isManaged &&
    linkedAudioPaths.length > 0 &&
    Boolean(documentFilePath && projectRoot && canIngestDocToLoomi());
  const handleIngestDocToLoomi = useCallback(() => {
    if (!documentFilePath || !projectRoot || ingestingToLoomi) return;
    setIngestingToLoomi(true);
    void (async () => {
      try {
        if (dirty) await handleSave();
        await runIngestMarkdownToLoomi({
          projectId,
          projectRoot,
          filePath: documentFilePath,
          t,
          toast,
        });
      } finally {
        setIngestingToLoomi(false);
      }
    })();
  }, [dirty, documentFilePath, handleSave, ingestingToLoomi, projectId, projectRoot, t, toast]);

  const lineCount = useMemo(() => countLinesFast(body), [body]);
  const readingMinutes = useMemo(
    () => (isLargeMarkdown ? Math.max(1, Math.ceil(body.length / 1000)) : estimateReadingMinutes(body)),
    [body, isLargeMarkdown]
  );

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
                if (dictation.phase === "recording" || dictation.phase === "paused") {
                  await dictation.stop();
                } else if (dictation.phase === "starting") {
                  await dictation.cancel();
                }
                if (await handleSave()) onBack();
              }
            : undefined
        }
        onSetMode={async (nextMode) => {
          if (nextMode === "preview" && dirty && !managed?.manualSave && !(await handleSave())) return;
          if (isLargeMarkdown && (nextMode === "rich" || nextMode === "split")) {
            flashToast(t("mr.mdEditor.largeFileRichGuard"), 3200);
            setMode("edit");
            return;
          }
          setMode(nextMode);
        }}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onApplyWrap={sourceOps.applyWrap}
        onApplyLinePrefix={sourceOps.applyLinePrefix}
        onInsertSnippet={sourceOps.insertSnippet}
        onOpenAttachmentPicker={isManaged ? undefined : () => setShowAttachmentPicker(true)}
        onOpenImageUpload={isManaged ? undefined : () => fileImageInputRef.current?.click()}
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
        onIngestToLoomi={canIngestTranscript ? handleIngestDocToLoomi : undefined}
        ingestingToLoomi={ingestingToLoomi}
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
              // Keep accepted AI draft out of Manual Revision Mode diffs so Revert All never undoes it.
              rebaseRevisionBase((prevBase) => {
                if (!aiDraft.originalText) return nextContent;
                try {
                  return applyTextReplacement(prevBase, aiDraft.originalText, aiDraft.replacement);
                } catch {
                  return prevBase === latestText ? nextContent : prevBase;
                }
              });
              setPast((p) => pushUndoSnapshot(p, latestText));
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

      <MarkdownEditorSurface
        mode={mode}
        isMarkdown={isMarkdown}
        isRichMode={isRichMode}
        isManaged={isManaged}
        managedPreview={managed?.preview}
        compact={compact}
        draft={draft}
        header={header}
        body={body}
        effectiveDocumentTitle={effectiveDocumentTitle}
        effectivePlaceholder={effectivePlaceholder}
        documentFilePath={documentFilePath}
        projectRoot={projectRoot}
        toolbarHost={toolbarHost}
        showFind={showFind}
        onCloseFind={() => setShowFind(false)}
        onOpenFind={() => setShowFind(true)}
        showOutline={showOutline}
        revisionActive={revisionActive}
        headings={headings}
        minHeadingLevel={minHeadingLevel}
        selectedText={selectedText}
        effectiveAiStatus={effectiveAiStatus}
        enableTimestampLinks={linkedAudioPaths.length > 0 && dictation.phase === "idle"}
        sourceOps={sourceOps}
        bodyHostRef={bodyHostRef}
        textareaRef={textareaRef}
        previewRef={previewRef}
        richRef={richRef}
        onTimestampClick={handleTimestampClick}
        onBodyBlurCapture={handleBodyBlurCapture}
        onCommitChange={commitChange}
        onSaveShortcut={() => void handleSave()}
        onSelectionChange={updateSelection}
        onBrowseAiChanges={handleBrowseAiChanges}
        onOpenInlineAiReply={onOpenInlineAiReply}
        onAskHere={onAskHere}
        onAskAiForSelection={onAskAiForSelection}
        onCopyBlockLink={isManaged ? undefined : handleCopyBlockLink}
        onOpenAttachmentPicker={isManaged ? undefined : () => setShowAttachmentPicker(true)}
        onOpenLocalFile={onOpenLocalFile}
        onOpenWebUrl={onOpenWebUrl}
      />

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
          onConfirm={confirmExitRevision}
        />
      )}
    </div>
  );
}
