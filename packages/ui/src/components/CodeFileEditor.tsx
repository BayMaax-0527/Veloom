import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  Code2,
  Copy,
  Download,
  Edit3,
  Eye,
  FileCode2,
  Globe,
  Image as ImageIcon,
  ListTree,
  RefreshCw,
  Search,
  Sparkles,
  WrapText,
  X,
} from "lucide-react";
import { Compartment, EditorState } from "@codemirror/state";
import { isImeComposing } from "../app/ImeGuard.js";
import { exportHtmlDocument, openLocalHtmlInBrowser } from "./CodeFileHtmlActions.js";
import { HtmlPreviewStage } from "./HtmlPreviewStage.js";
import { ImageZoomStage } from "./ImageZoomStage.js";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { useDebouncedAutoSave, type AutoSaveScope } from "./AutoSaveRegistry.js";
import { clearEditorDraft, useEditorDraft } from "./EditorDrafts.js";
import { useFloatingToast } from "./FloatingToast.js";
import { FloatingSelectionBar, rectToFloatingAnchor } from "./FloatingSelectionBar.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { applyTextReplacement } from "../../../shared/src/TextDrafts.js";
import type { CanvasDraftRecord, SearchLocation } from "../../../shared/src/Types.js";
import { DocumentAiStatusCapsule, type DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import { RevisionReviewLayer } from "./markdown/RevisionReviewLayer.js";
import {
  createSafeSearchEscapeExtension,
  resolveLanguageExtension,
  veloomEditorTheme,
  veloomHighlightStyle,
} from "./CodeFileEditorLanguages.js";
import { CodeFileEditorJsonTree } from "./CodeFileEditorJsonTree.js";
import { assessCodeFilePerformance } from "./CodeFileEditorGuards.js";
import { useT } from "../app/UseLocale.js";

const SENSITIVE_DRAFT_EXT_RE =
  /^\.(?:env|conf|ini|pem|key|p12|pfx|jks|keystore|crt|cer|kdbx|netrc|npmrc|pypirc|pgpass|htpasswd|secret|secrets)$/i;
const SENSITIVE_DRAFT_SEG_RE = /^\.(?:ssh|aws|gnupg|kube)$/i;
const SENSITIVE_DRAFT_NAME_RE =
  /^(?:\.env(?:\.|$)|\.(?:npmrc|pypirc|netrc|pgpass|htpasswd|git-credentials|dockercfg)$|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$)|(?:^|[._-])(?:secret|secrets|credential|credentials|token|tokens|password|passwd|private[_-]?key)(?:[._-]|$)|\.(?:env|conf|ini|pem|key|p12|pfx|jks|keystore|kdbx|secret|secrets)$/i;

/** Returns true for files whose plaintext contents must never be persisted to browser storage. */
export function isSensitiveCodeDraftTarget(fileName: string, relativePath?: string, ext?: string): boolean {
  if (ext && SENSITIVE_DRAFT_EXT_RE.test(ext.trim())) return true;
  const segments = (relativePath || fileName || "").replaceAll("\\", "/").split("/").filter(Boolean);
  const base = (segments[segments.length - 1] || fileName || "").trim();
  return SENSITIVE_DRAFT_NAME_RE.test(base) || segments.some((seg) => SENSITIVE_DRAFT_SEG_RE.test(seg));
}

export interface CodeSelectionAnchor {
  startLine: number;
  endLine: number;
  text: string;
}

interface CodeFileEditorProps {
  value: string;
  fileName: string;
  relativePath: string;
  filePath?: string;
  projectRoot?: string;
  ext: string;
  compact?: boolean;
  initialMode?: "preview" | "edit";
  autoSaveScope?: AutoSaveScope;
  initialLine?: number;
  lineSeq?: number;
  lineLocation?: Extract<SearchLocation, { kind: "line" }>;
  fileActions?: React.ReactNode;
  onBack?: () => void;
  backLabel?: string;
  onSave: (nextContent: string) => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  onSelectionChange?: (anchor: CodeSelectionAnchor | null) => void;
  onAskAiForSelection?: (promptText: string) => void;
  onAskHere?: () => void;
  inlineAiStatus?: DocumentAiStatus | null;
  onOpenInlineAiReply?: () => void;
  aiDrafts?: CanvasDraftRecord[];
  onAcceptAiDraft?: (draft: CanvasDraftRecord, nextContent: string) => Promise<void>;
  onRejectAiDraft?: (draftId: string) => Promise<void>;
  onRefineAiDraft?: (draft: CanvasDraftRecord, instruction: string) => void;
}

// ---------------------------------------------------------------------------
// Main CodeFileEditor Component
// ---------------------------------------------------------------------------

export function CodeFileEditor({
  value,
  fileName,
  relativePath,
  filePath,
  projectRoot,
  ext,
  compact = false,
  initialMode = "preview",
  autoSaveScope,
  initialLine,
  lineSeq,
  lineLocation,
  fileActions,
  onBack,
  backLabel,
  onSave,
  onDirtyChange,
  onSelectionChange,
  onAskAiForSelection,
  onAskHere,
  inlineAiStatus = null,
  onOpenInlineAiReply,
  aiDrafts = [],
  onAcceptAiDraft,
  onRejectAiDraft,
  onRefineAiDraft,
}: CodeFileEditorProps) {
  const { t } = useT();
  const resolvedBackLabel = backLabel ?? t("sf.common.backToFiles");
  const lowerExt = ext.toLowerCase();
  const isHtml = lowerExt === ".html" || lowerExt === ".htm";
  const isSvg = lowerExt === ".svg";
  const isJson = lowerExt === ".json";
  const supportsVisualPreview = isHtml || isSvg;
  const perf = useMemo(() => assessCodeFilePerformance(value, lowerExt), [value, lowerExt]);

  const [draft, setDraft] = useState(value);
  const [editing, setEditing] = useState(initialMode === "edit");
  const [viewKind, setViewKind] = useState<"source" | "preview" | "tree">(() =>
    initialMode === "edit"
      ? "source"
      : supportsVisualPreview
        ? "preview"
        : isJson && !perf.disableJsonTree
          ? "tree"
          : "source"
  );
  const [wordWrap, setWordWrap] = useState(true);
  const [copiedAll, setCopiedAll] = useState(false);
  const [selectionAnchor, setSelectionAnchor] = useState<CodeSelectionAnchor | null>(null);
  const [selectionInstruction, setSelectionInstruction] = useState("");
  const [previewKey, setPreviewKey] = useState(0);
  const [svgZoom, setSvgZoom] = useState(1);
  const [jsonFilter, setJsonFilter] = useState("");
  const [jsonOpenDepth, setJsonOpenDepth] = useState(2);
  const [copiedJsonPath, setCopiedJsonPath] = useState<string | null>(null);
  const toast = useFloatingToast();

  const lastExternalValue = useRef(value);
  const dirty = draft !== lastExternalValue.current;
  const draftRef = useRef(draft);
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;
  const highlightTimerRef = useRef<number | null>(null);
  const timersRef = useRef<{ copyAll?: number; openSearch?: number; copyJson?: number }>({});
  const mountedRef = useRef(true);
  const hostRef = useRef<HTMLDivElement>(null);
  const bodyHostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const editableCompartment = useRef(new Compartment());
  const wrapCompartment = useRef(new Compartment());
  const jumpHighlightCompartment = useRef(new Compartment());
  const isSensitiveDraft = useMemo(
    () => isSensitiveCodeDraftTarget(fileName, relativePath, ext),
    [fileName, relativePath, ext]
  );
  const recovery = useEditorDraft(isSensitiveDraft ? undefined : filePath, "md", value);
  const recoverableDraft = !dirty ? recovery.candidate : undefined;
  const recoveryPending = recovery.checking || Boolean(recoverableDraft);

  useEffect(() => {
    if (isSensitiveDraft && filePath) clearEditorDraft(filePath, "md");
  }, [isSensitiveDraft, filePath]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const id of Object.values(timersRef.current)) {
        if (id !== undefined) window.clearTimeout(id);
      }
      timersRef.current = {};
    };
  }, []);

  const [browseAiSignal, setBrowseAiSignal] = useState(0);
  const effectiveAiStatus = useMemo<DocumentAiStatus | null>(() => {
    if (inlineAiStatus) return inlineAiStatus;
    if (aiDrafts.length > 0) return { phase: "ready", count: aiDrafts.length };
    return null;
  }, [inlineAiStatus, aiDrafts.length]);
  const langInfo = useMemo(() => resolveLanguageExtension(ext, fileName), [ext, fileName]);

  const flashToast = useCallback(
    (msg: string) => {
      toast.show(msg);
    },
    [toast]
  );

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  // Sync external/AI updates when the user has no unsaved local edits
  useEffect(() => {
    if (value === lastExternalValue.current) return;
    const hadUnsavedLocalEdits = draftRef.current !== lastExternalValue.current;
    lastExternalValue.current = value;
    if (!hadUnsavedLocalEdits) {
      draftRef.current = value;
      setDraft(value);
      const view = viewRef.current;
      if (view && view.state.doc.toString() !== value) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: value },
        });
      }
    }
  }, [value]);

  const readLatestDraft = useCallback(() => {
    const view = viewRef.current;
    if (view) {
      const docText = view.state.doc.toString();
      draftRef.current = docText;
      return docText;
    }
    return draftRef.current;
  }, []);

  const persistCode = useCallback(async () => {
    const contentToSave = readLatestDraft();
    if (contentToSave === lastExternalValue.current) return;
    await onSave(contentToSave);
    lastExternalValue.current = contentToSave;
    recovery.forget(contentToSave);
  }, [onSave, readLatestDraft, recovery.forget]);

  const { saving: autoSaving, flushNow: handleSave } = useDebouncedAutoSave({
    dirty,
    enabled: !recoveryPending,
    changeKey: draft,
    isDirty: () => readLatestDraft() !== lastExternalValue.current,
    getChangeKey: readLatestDraft,
    delayMs: 650,
    scope: autoSaveScope,
    onSave: persistCode,
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t("sf.code.saveFailed"));
    },
  });

  const finishEditing = useCallback(
    async (nextViewKind?: "source" | "preview" | "tree") => {
      while (readLatestDraft() !== lastExternalValue.current) {
        const target = readLatestDraft();
        const saved = await handleSave();
        if (!saved) return;
        if (readLatestDraft() === target && target !== lastExternalValue.current) return;
      }
      setEditing(false);
      if (nextViewKind) setViewKind(nextViewKind);
    },
    [handleSave, readLatestDraft]
  );

  const saveRef = useRef(handleSave);
  saveRef.current = handleSave;

  // Mount CodeMirror 6 when viewing source
  useEffect(() => {
    if (viewKind !== "source") {
      viewRef.current?.destroy();
      viewRef.current = null;
      return;
    }
    const container = hostRef.current;
    if (!container) return;

    const updateListener = EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        const nextText = update.state.doc.toString();
        draftRef.current = nextText;
        if (nextText !== lastExternalValue.current) {
          recovery.record(nextText, "edit");
        } else {
          recovery.forget(nextText);
        }
        setDraft(nextText);
      }
      if (update.selectionSet) {
        const range = update.state.selection.main;
        const anchor = range.empty
          ? null
          : {
              startLine: update.state.doc.lineAt(range.from).number,
              endLine: update.state.doc.lineAt(range.to).number,
              text: update.state.sliceDoc(range.from, range.to),
            };
        queueMicrotask(() => {
          if (!mountedRef.current) return;
          setSelectionAnchor(anchor);
          onSelectionChangeRef.current?.(anchor);
        });
      }
    });

    const saveKeymap = keymap.of([
      {
        key: "Mod-s",
        run: () => {
          void saveRef.current();
          return true;
        },
      },
    ]);

    const state = EditorState.create({
      doc: draftRef.current,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        ...(perf.disableHeavyHighlighting
          ? []
          : [foldGutter(), indentOnInput(), bracketMatching(), highlightSelectionMatches()]),
        drawSelection(),
        search({ top: true }),
        ...(perf.disableHeavyHighlighting
          ? []
          : [syntaxHighlighting(veloomHighlightStyle, { fallback: true }), ...langInfo.ext]),
        veloomEditorTheme,
        editableCompartment.current.of([EditorView.editable.of(editing), EditorState.readOnly.of(!editing)]),
        wrapCompartment.current.of(wordWrap ? EditorView.lineWrapping : []),
        jumpHighlightCompartment.current.of([]),
        keymap.of([...defaultKeymap, ...historyKeymap, ...foldKeymap, ...searchKeymap, indentWithTab]),
        createSafeSearchEscapeExtension(),
        saveKeymap,
        updateListener,
      ],
    });

    const view = new EditorView({ state, parent: container });
    viewRef.current = view;

    return () => {
      draftRef.current = view.state.doc.toString();
      view.destroy();
      viewRef.current = null;
    };
  }, [viewKind, langInfo]);

  // Dynamically toggle editable/readOnly without remounting
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: editableCompartment.current.reconfigure([
        EditorView.editable.of(editing),
        EditorState.readOnly.of(!editing),
      ]),
    });
  }, [editing]);

  // Dynamically toggle line wrap
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: wrapCompartment.current.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    });
  }, [wordWrap]);

  // Jump to initialLine (e.g. from Full-Text Search, Git Diff, or chat file:line link)
  useEffect(() => {
    if (!initialLine || initialLine < 1) return;
    setViewKind("source");
    const timer = window.setTimeout(() => {
      const view = viewRef.current;
      if (!view) return;
      const clampedLine = Math.max(1, Math.min(view.state.doc.lines, initialLine));
      const lineInfo = view.state.doc.line(clampedLine);
      const position = Math.min(lineInfo.to, lineInfo.from + Math.max(0, (lineLocation?.column ?? 1) - 1));
      const deco: DecorationSet = Decoration.set([
        Decoration.line({ attributes: { class: "vl-cm-jump-line" } }).range(lineInfo.from),
      ]);
      view.dispatch({
        selection: { anchor: position, head: Math.min(lineInfo.to, position + (lineLocation?.length ?? 0)) },
        effects: [
          EditorView.scrollIntoView(position, { y: "center" }),
          jumpHighlightCompartment.current.reconfigure(EditorView.decorations.of(deco)),
        ],
      });
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = window.setTimeout(() => {
        highlightTimerRef.current = null;
        viewRef.current?.dispatch({
          effects: jumpHighlightCompartment.current.reconfigure([]),
        });
      }, 2200);
    }, 60);
    return () => {
      window.clearTimeout(timer);
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, [initialLine, lineLocation, lineSeq]);

  const parsedJson = useMemo(() => {
    if (!isJson || viewKind !== "tree") return null;
    try {
      return { ok: true as const, data: JSON.parse(draft) as unknown };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : t("sf.code.jsonParseFailed") };
    }
  }, [isJson, viewKind, draft, t]);

  const svgDataUrl = useMemo(() => {
    if (!isSvg || viewKind !== "preview") return null;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(draft)}`;
  }, [isSvg, viewKind, draft]);

  const lineCount = useMemo(() => draft.split("\n").length, [draft]);

  const handleCopyAll = () => {
    void navigator.clipboard?.writeText(draft).then(() => {
      if (!mountedRef.current) return;
      setCopiedAll(true);
      if (timersRef.current.copyAll !== undefined) window.clearTimeout(timersRef.current.copyAll);
      timersRef.current.copyAll = window.setTimeout(() => {
        timersRef.current.copyAll = undefined;
        if (mountedRef.current) setCopiedAll(false);
      }, 1400);
    });
  };

  const handleOpenSearch = () => {
    const switching = viewKind !== "source";
    if (switching) setViewKind("source");
    if (timersRef.current.openSearch !== undefined) window.clearTimeout(timersRef.current.openSearch);
    timersRef.current.openSearch = window.setTimeout(
      () => {
        timersRef.current.openSearch = undefined;
        if (mountedRef.current && viewRef.current) openSearchPanel(viewRef.current);
      },
      switching ? 50 : 0
    );
  };

  const notifyHtml = (msg: string, tone?: string) => (tone === "error" ? toast.error(msg) : flashToast(msg));

  const buildModeItem = (
    id: string,
    altKind: "preview" | "tree",
    altLabel: string,
    altTabLabel: string,
    altIcon: React.ReactNode,
    ariaLabel: string,
    groupKey: string
  ): ToolbarActionItem => ({
    id,
    label: viewKind === altKind ? t("sf.code.viewSource") : altLabel,
    icon: viewKind === altKind ? <Code2 size={14} /> : altIcon,
    priority: 5,
    onSelect: () => {
      if (viewKind === "source") void finishEditing(altKind);
      else setViewKind("source");
    },
    control: (
      <ViewFilterStrip
        ariaLabel={ariaLabel}
        groupKey={groupKey}
        items={[
          {
            id: altKind,
            label: altTabLabel,
            active: viewKind === altKind,
            onSelect: () => void finishEditing(altKind),
          },
          {
            id: "source",
            label: t("sf.code.sourceTab"),
            active: viewKind === "source",
            onSelect: () => setViewKind("source"),
          },
        ]}
      />
    ),
  });

  const headerItems: ToolbarActionItem[] = [
    ...(supportsVisualPreview
      ? [
          buildModeItem(
            "visual-mode",
            "preview",
            t("sf.code.livePreview"),
            t("sf.code.previewTab"),
            <Eye size={14} />,
            t("sf.code.previewOrSourceAria"),
            `code-preview:${relativePath}`
          ),
        ]
      : []),
    ...(isJson
      ? [
          buildModeItem(
            "json-mode",
            "tree",
            t("sf.code.treeView"),
            t("sf.code.treeTab"),
            <ListTree size={14} />,
            t("sf.code.treeOrSourceAria"),
            `json-mode:${relativePath}`
          ),
        ]
      : []),
    ...(isHtml && viewKind === "preview"
      ? [
          {
            id: "reload-preview",
            label: t("sf.code.reloadPreview"),
            icon: <RefreshCw size={13} />,
            priority: 22,
            onSelect: () => setPreviewKey((k) => k + 1),
          },
        ]
      : []),
    ...(onAskHere
      ? [
          {
            id: "ask-here",
            label: t("sf.common.askHere"),
            icon: <Sparkles size={14} />,
            display: "pill" as const,
            priority: 10,
            onSelect: onAskHere,
          },
        ]
      : []),
    ...(viewKind === "source"
      ? [
          {
            id: "search",
            label: t("sf.code.findReplace"),
            title: t("sf.code.findReplaceTitle"),
            icon: <Search size={13} />,
            priority: 20,
            onSelect: handleOpenSearch,
          },
          {
            id: "wrap",
            label: wordWrap ? t("sf.code.disableWordWrap") : t("sf.code.enableWordWrap"),
            icon: <WrapText size={13} />,
            menuOnly: true,
            active: wordWrap,
            onSelect: () => setWordWrap((w) => !w),
          },
        ]
      : []),
    ...(isHtml
      ? [
          {
            id: "export-html-pdf",
            label: t("ms.app.exportPdf"),
            icon: <Download size={14} />,
            menuOnly: true,
            dividerBefore: true,
            onSelect: () => void exportHtmlDocument(draftRef.current, fileName, "pdf", notifyHtml),
          },
          {
            id: "export-html-png",
            label: t("ms.app.exportPng"),
            icon: <ImageIcon size={14} />,
            menuOnly: true,
            onSelect: () => void exportHtmlDocument(draftRef.current, fileName, "png", notifyHtml),
          },
          ...(filePath && projectRoot
            ? [
                {
                  id: "open-html-browser",
                  label: t("ms.app.openInBrowser"),
                  icon: <Globe size={14} />,
                  menuOnly: true,
                  onSelect: () => void openLocalHtmlInBrowser(filePath, projectRoot, undefined, notifyHtml),
                },
              ]
            : []),
        ]
      : []),
    {
      id: "copy-all",
      label: copiedAll ? t("sf.code.copiedSource") : t("sf.code.copySource"),
      icon: copiedAll ? <Check size={14} /> : <Copy size={14} />,
      menuOnly: true,
      dividerBefore: true,
      onSelect: handleCopyAll,
    },
  ];

  const primaryButton = editing ? (
    <button
      type="button"
      className="vl-capsule-pill vl-capsule-neutral"
      title={t("sf.code.finishEditTitle")}
      onClick={() => void finishEditing()}
    >
      <Check size={14} />
      <span>{autoSaving ? t("sf.common.saving") : t("sf.common.done")}</span>
    </button>
  ) : (
    <button
      type="button"
      className={`vl-capsule-pill ${effectiveAiStatus?.phase === "ready" ? "vl-capsule-neutral" : "vl-capsule-primary"}`}
      title={t("sf.code.editSourceTitle")}
      onClick={() => {
        setViewKind("source");
        setEditing(true);
      }}
    >
      <Edit3 size={14} />
      <span>{t("sf.common.edit")}</span>
    </button>
  );

  const submitSelectionPrompt = () => {
    if (!selectionAnchor || !onAskAiForSelection) return;
    const rangeLabel =
      selectionAnchor.startLine === selectionAnchor.endLine
        ? `${relativePath}:${selectionAnchor.startLine}`
        : `${relativePath}:${selectionAnchor.startLine}-${selectionAnchor.endLine}`;
    const trimmed = selectionInstruction.trim();
    const request = trimmed
      ? t("sf.code.selectionReqWithInstr", { instruction: trimmed })
      : t("sf.code.selectionReqDefault");
    onAskAiForSelection(
      t("sf.code.selectionPrompt", {
        range: rangeLabel,
        lang: lowerExt.replace(/^\./, ""),
        snippet: selectionAnchor.text.slice(0, 1200),
        request,
      })
    );
    setSelectionInstruction("");
  };

  return (
    <div className={`mde-root vl-code-editor-root${compact ? " compact" : ""}`}>
      <header className="editor-header" role="toolbar" aria-label={t("sf.code.toolbarAria")}>
        <div className="editor-header-start">
          {editing ? (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title={t("sf.code.exitEdit")}
              aria-label={t("sf.code.exitEdit")}
              onClick={() => void finishEditing()}
            >
              <ArrowLeft size={15} />
            </button>
          ) : onBack ? (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title={resolvedBackLabel}
              aria-label={resolvedBackLabel}
              onClick={onBack}
            >
              <ArrowLeft size={15} />
            </button>
          ) : null}
          <span
            className="vl-capsule-pill vl-capsule-identity editor-identity"
            title={filePath || relativePath}
          >
            <FileCode2 size={14} />
            <strong>{fileName}</strong>
          </span>
          <span className="vl-right-header-meta">
            <FileCode2 size={13} />
            <span>{langInfo.label}</span>
          </span>
        </div>

        <div className="editor-header-actions">
          {effectiveAiStatus && (
            <DocumentAiStatusCapsule
              status={effectiveAiStatus}
              inToolbar
              onBrowseChanges={() => setBrowseAiSignal((n) => n + 1)}
              onOpenReply={onOpenInlineAiReply}
            />
          )}
          <ResponsiveToolbarActions
            items={headerItems}
            primary={primaryButton}
            menuLabel={t("sf.code.moreActions")}
            extraMenuChildren={fileActions}
          />
        </div>
      </header>

      {recoverableDraft && (
        <div className="disk-conflict-banner">
          <span>
            {t("sf.code.recoverableDraft", { time: new Date(recoverableDraft.savedAt).toLocaleTimeString() })}
          </span>
          <div className="disk-conflict-actions">
            <button
              type="button"
              className="btn-primary mm-tool-btn"
              onClick={() => {
                draftRef.current = recoverableDraft.content;
                recovery.record(recoverableDraft.content);
                setDraft(recoverableDraft.content);
                setEditing(true);
                setViewKind("source");
                const view = viewRef.current;
                if (view && view.state.doc.toString() !== recoverableDraft.content) {
                  view.dispatch({
                    changes: { from: 0, to: view.state.doc.length, insert: recoverableDraft.content },
                  });
                }
                flashToast(t("sf.code.draftRestored"));
              }}
            >
              {t("sf.code.restoreDraft")}
            </button>
            <button
              type="button"
              className="btn-ghost mm-tool-btn"
              onClick={() => recovery.forget(recoverableDraft.content)}
            >
              {t("sf.common.ignore")}
            </button>
          </div>
        </div>
      )}

      {aiDrafts.length > 0 && (
        <RevisionReviewLayer
          hostRef={bodyHostRef}
          body={draft}
          viewMode={viewKind}
          revisionActive={false}
          revisions={[]}
          onResolve={() => {}}
          onAcceptAll={() => {}}
          onRejectAll={() => {}}
          onExitRevision={() => {}}
          aiDrafts={aiDrafts}
          browseAiSignal={browseAiSignal}
          hideAiBanner={effectiveAiStatus?.phase === "ready"}
          onAcceptAiDraft={async (aiDraft) => {
            try {
              const latestText = draftRef.current;
              const nextContent = applyTextReplacement(latestText, aiDraft.originalText, aiDraft.replacement);
              if (onAcceptAiDraft) await onAcceptAiDraft(aiDraft, nextContent);
              draftRef.current = nextContent;
              lastExternalValue.current = nextContent;
              recovery.forget(nextContent);
              setDraft(nextContent);
              const view = viewRef.current;
              if (view) {
                view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: nextContent } });
              }
              flashToast(t("sf.code.aiRevisionAccepted"));
            } catch (err) {
              flashToast(err instanceof Error ? err.message : String(err));
              throw err;
            }
          }}
          onRejectAiDraft={async (draftId) => {
            try {
              if (onRejectAiDraft) await onRejectAiDraft(draftId);
              flashToast(t("sf.code.aiRevisionRejected"));
            } catch (err) {
              flashToast(err instanceof Error ? err.message : String(err));
              throw err;
            }
          }}
          onRefineAiDraft={onRefineAiDraft}
        />
      )}

      <div className="vl-code-editor-body" ref={bodyHostRef}>
        {viewKind === "preview" && isHtml ? (
          <HtmlPreviewStage
            frameKey={previewKey}
            title={t("sf.code.htmlPreviewTitle", { fileName })}
            html={draft}
            compact={compact}
          />
        ) : viewKind === "preview" && isSvg && svgDataUrl ? (
          <ImageZoomStage
            src={svgDataUrl}
            alt={fileName}
            compact={compact}
            zoom={svgZoom}
            onZoomChange={setSvgZoom}
          />
        ) : viewKind === "tree" && isJson ? (
          <CodeFileEditorJsonTree
            parsedJson={parsedJson}
            jsonFilter={jsonFilter}
            onJsonFilterChange={setJsonFilter}
            jsonOpenDepth={jsonOpenDepth}
            onToggleOpenDepth={() => setJsonOpenDepth((d) => (d >= 8 ? 1 : 9))}
            copiedJsonPath={copiedJsonPath}
            onCopyPath={(p) => {
              void navigator.clipboard?.writeText(p).then(() => {
                if (!mountedRef.current) return;
                setCopiedJsonPath(p);
                flashToast(t("sf.code.copiedPath", { path: p }));
                if (timersRef.current.copyJson !== undefined) window.clearTimeout(timersRef.current.copyJson);
                timersRef.current.copyJson = window.setTimeout(() => {
                  timersRef.current.copyJson = undefined;
                  if (mountedRef.current) setCopiedJsonPath((cur) => (cur === p ? null : cur));
                }, 1400);
              });
            }}
            onSwitchToSource={() => setViewKind("source")}
          />
        ) : (
          <div className="vl-cm-host" ref={hostRef} />
        )}
      </div>

      {/* Line-range local revision floating selection capsule */}
      {viewKind === "source" && selectionAnchor && onAskAiForSelection && (
        <FloatingSelectionBar
          className="is-input-open"
          ariaLabel={t("cm.quote.toolbarAria")}
          boundaryRef={hostRef}
          repositionKey={`${selectionAnchor.startLine}-${selectionAnchor.endLine}`}
          getAnchor={() => {
            const view = viewRef.current;
            const sel = view?.state.selection.main;
            const a = view && sel ? view.coordsAtPos(sel.from) : null;
            const b = view && sel ? view.coordsAtPos(sel.to) : null;
            if (a && b) {
              return {
                top: Math.min(a.top, b.top),
                bottom: Math.max(a.bottom, b.bottom),
                left: Math.min(a.left, b.left),
                right: Math.max(a.right, b.right),
              };
            }
            return rectToFloatingAnchor(hostRef.current?.getBoundingClientRect());
          }}
        >
          <span className="vl-doc-selection-float-label">
            {selectionAnchor.endLine > selectionAnchor.startLine
              ? t("sf.code.selectedLineRange", {
                  start: selectionAnchor.startLine,
                  end: selectionAnchor.endLine,
                  count: selectionAnchor.endLine - selectionAnchor.startLine + 1,
                })
              : t("sf.code.selectedSingleLine", { start: selectionAnchor.startLine, count: 1 })}
          </span>
          <input
            type="text"
            className="vl-doc-selection-float-input"
            value={selectionInstruction}
            onChange={(e) => setSelectionInstruction(e.target.value)}
            placeholder={t("sf.code.selectionInputPlaceholder")}
            aria-label={t("sf.code.selectionInputAria")}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                submitSelectionPrompt();
              } else if (e.key === "Escape") {
                setSelectionAnchor(null);
              }
            }}
          />
          <button type="button" className="btn-primary mm-tool-btn" onClick={submitSelectionPrompt}>
            <Sparkles size={12} />
            <span>{t("sf.common.askAiTargetedEdit")}</span>
          </button>
          <button
            type="button"
            className="icon-btn-sm"
            onClick={() => setSelectionAnchor(null)}
            title={t("sf.common.clearAnchor")}
            aria-label={t("sf.common.clearAnchor")}
          >
            <X size={13} />
          </button>
        </FloatingSelectionBar>
      )}

      <div className="mde-statusbar">
        <span>
          {viewKind === "preview" && isSvg
            ? t("sf.code.statusSummaryZoom", {
                lang: langInfo.label,
                lines: lineCount,
                chars: draft.length,
                zoom: Math.round(svgZoom * 100),
              })
            : t("sf.code.statusSummary", { lang: langInfo.label, lines: lineCount, chars: draft.length })}
        </span>
        <span>
          {autoSaving
            ? t("sf.common.saving")
            : dirty
              ? t("sf.code.pendingAutoSave")
              : editing
                ? t("sf.code.autoSaved")
                : t("sf.common.readOnlyPreview")}
        </span>
      </div>
    </div>
  );
}
