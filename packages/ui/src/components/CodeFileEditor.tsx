import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Edit3,
  Eye,
  FileCode2,
  ListTree,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  WrapText,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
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
import {
  HighlightStyle,
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { tags } from "@lezer/highlight";
import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { json } from "@codemirror/lang-json";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { sql } from "@codemirror/lang-sql";
import { rust } from "@codemirror/lang-rust";
import { go } from "@codemirror/lang-go";
import { yaml } from "@codemirror/lang-yaml";
import { xml } from "@codemirror/lang-xml";
import { java } from "@codemirror/lang-java";
import { cpp } from "@codemirror/lang-cpp";
import { php } from "@codemirror/lang-php";
import { vue } from "@codemirror/lang-vue";
import { sass } from "@codemirror/lang-sass";
import { less } from "@codemirror/lang-less";
import { applyTextReplacement } from "../../../shared/src/text-drafts.js";
import type { CanvasDraftRecord } from "../../../shared/src/types.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import { RevisionReviewLayer } from "./markdown/RevisionReviewLayer.js";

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
  ext: string;
  compact?: boolean;
  initialMode?: "preview" | "edit";
  initialLine?: number;
  fileActions?: React.ReactNode;
  onBack?: () => void;
  backLabel?: string;
  onSave: (nextContent: string) => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  onSelectionChange?: (anchor: CodeSelectionAnchor | null) => void;
  onAskAiForSelection?: (promptText: string) => void;
  onAskHere?: () => void;
  aiDrafts?: CanvasDraftRecord[];
  onAcceptAiDraft?: (draft: CanvasDraftRecord, nextContent: string) => Promise<void>;
  onRejectAiDraft?: (draftId: string) => Promise<void>;
  onRefineAiDraft?: (draft: CanvasDraftRecord, instruction: string) => void;
}

const veloomHighlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.operatorKeyword], color: "var(--vl-syn-keyword)", fontWeight: "500" },
  { tag: [tags.string, tags.special(tags.string), tags.attributeValue], color: "var(--vl-syn-string)" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "var(--vl-syn-number)" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: "var(--vl-syn-comment)", fontStyle: "italic" },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.tagName], color: "var(--vl-syn-type)" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "var(--vl-syn-fn)" },
  { tag: [tags.propertyName, tags.attributeName], color: "var(--vl-syn-prop)" },
  { tag: [tags.operator, tags.punctuation, tags.bracket], color: "var(--vl-syn-punct)" },
]);

const veloomEditorTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--vl-bg)",
    color: "var(--vl-ink)",
    fontSize: "12.5px",
    fontFamily: "var(--mono)",
  },
  ".cm-scroller": {
    overflow: "auto",
    lineHeight: "1.6",
    fontFamily: "var(--mono)",
  },
  ".cm-content": {
    padding: "10px 0 28px",
    caretColor: "var(--vl-accent-blue)",
  },
  ".cm-gutters": {
    backgroundColor: "var(--vl-bg)",
    color: "var(--vl-muted)",
    borderRight: "0.5px solid var(--vl-border-l2)",
    paddingRight: "4px",
    userSelect: "none",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--vl-subtle)",
    color: "var(--vl-ink)",
  },
  ".cm-activeLine": {
    backgroundColor: "color-mix(in srgb, var(--vl-accent-blue) 6%, transparent)",
  },
  ".cm-selectionBackground, ::selection": {
    backgroundColor: "color-mix(in srgb, var(--vl-accent-blue) 22%, transparent) !important",
  },
  ".cm-cursor": {
    borderLeftColor: "var(--vl-accent-blue)",
  },
  ".cm-panels": {
    backgroundColor: "var(--vl-side)",
    color: "var(--vl-ink)",
    borderBottom: "0.5px solid var(--vl-border)",
  },
  ".cm-searchMatch": {
    backgroundColor: "color-mix(in srgb, var(--vl-warn) 28%, transparent)",
    borderRadius: "2px",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "color-mix(in srgb, var(--vl-accent-blue) 34%, transparent)",
  },
  ".cm-line.vl-cm-jump-line": {
    backgroundColor: "color-mix(in srgb, var(--vl-accent-blue) 18%, transparent)",
    transition: "background-color 300ms ease",
  },
});

function resolveLanguageExtension(ext: string, fileName: string): { label: string; ext: Extension[] } {
  const e = ext.toLowerCase();
  const lowerName = fileName.toLowerCase();
  if (e === ".ts" || e === ".mts" || e === ".cts") return { label: "TypeScript", ext: [javascript({ typescript: true })] };
  if (e === ".tsx") return { label: "TSX", ext: [javascript({ typescript: true, jsx: true })] };
  if (e === ".js" || e === ".mjs" || e === ".cjs") return { label: "JavaScript", ext: [javascript()] };
  if (e === ".jsx") return { label: "JSX", ext: [javascript({ jsx: true })] };
  if (e === ".py") return { label: "Python", ext: [python()] };
  if (e === ".json" || e === ".jsonc") return { label: "JSON", ext: [json()] };
  if (e === ".html" || e === ".htm") return { label: "HTML", ext: [html()] };
  if (e === ".svg" || e === ".xml") return { label: e === ".svg" ? "SVG" : "XML", ext: [xml()] };
  if (e === ".css") return { label: "CSS", ext: [css()] };
  if (e === ".scss" || e === ".sass") return { label: "SCSS", ext: [sass()] };
  if (e === ".less") return { label: "Less", ext: [less()] };
  if (e === ".sql") return { label: "SQL", ext: [sql()] };
  if (e === ".rs") return { label: "Rust", ext: [rust()] };
  if (e === ".go") return { label: "Go", ext: [go()] };
  if (e === ".yml" || e === ".yaml") return { label: "YAML", ext: [yaml()] };
  if (e === ".java") return { label: "Java", ext: [java()] };
  if (e === ".c" || e === ".cpp" || e === ".cc" || e === ".h" || e === ".hpp") return { label: "C/C++", ext: [cpp()] };
  if (e === ".php") return { label: "PHP", ext: [php()] };
  if (e === ".vue") return { label: "Vue", ext: [vue()] };
  if (e === ".sh" || e === ".zsh" || e === ".bash" || lowerName === "dockerfile") return { label: "Shell", ext: [] };
  if (e === ".toml" || e === ".ini" || e === ".env" || e === ".conf") return { label: "Config", ext: [] };
  return { label: e ? e.slice(1).toUpperCase() : "Text", ext: [] };
}

// ---------------------------------------------------------------------------
// Interactive Collapsible JSON Tree View
// ---------------------------------------------------------------------------

interface JsonNodeProps {
  name?: string;
  value: unknown;
  path: string;
  depth: number;
  filter: string;
  defaultOpenDepth: number;
  copiedPath: string | null;
  onCopyPath: (path: string) => void;
}

function matchesJsonFilter(name: string | undefined, value: unknown, q: string): boolean {
  if (!q) return true;
  if (name && name.toLowerCase().includes(q)) return true;
  if (value === null || value === undefined) return String(value).toLowerCase().includes(q);
  if (typeof value !== "object") return String(value).toLowerCase().includes(q);
  if (Array.isArray(value)) return value.some((v, idx) => matchesJsonFilter(String(idx), v, q));
  return Object.entries(value as Record<string, unknown>).some(([k, v]) => matchesJsonFilter(k, v, q));
}

function JsonTreeNode({
  name,
  value,
  path,
  depth,
  filter,
  defaultOpenDepth,
  copiedPath,
  onCopyPath,
}: JsonNodeProps) {
  const isObj = value !== null && typeof value === "object";
  const isArr = Array.isArray(value);
  const [open, setOpen] = useState(depth < defaultOpenDepth);

  useEffect(() => {
    if (filter) setOpen(true);
    else setOpen(depth < defaultOpenDepth);
  }, [filter, depth, defaultOpenDepth]);

  if (filter && !matchesJsonFilter(name, value, filter)) return null;

  if (!isObj) {
    const typeClass =
      value === null
        ? "is-null"
        : typeof value === "string"
          ? "is-string"
          : typeof value === "number"
            ? "is-number"
            : typeof value === "boolean"
              ? "is-bool"
              : "";
    const rendered = typeof value === "string" ? `"${value}"` : String(value);
    return (
      <div className="vl-json-row" style={{ paddingInlineStart: depth * 16 + 8 }}>
        <span className="vl-json-spacer" />
        {name !== undefined && (
          <>
            <span className="vl-json-key">{name}</span>
            <span className="vl-json-colon">:</span>
          </>
        )}
        <span className={`vl-json-val ${typeClass}`} title={rendered}>
          {rendered}
        </span>
        <button
          type="button"
          className="vl-json-copy-path"
          title={`复制路径 ${path}`}
          onClick={() => onCopyPath(path)}
        >
          {copiedPath === path ? <Check size={11} /> : <Copy size={11} />}
        </button>
      </div>
    );
  }

  const entries = isArr
    ? (value as unknown[]).map((v, i) => [String(i), v] as const)
    : Object.entries(value as Record<string, unknown>);
  const summary = isArr ? `Array(${entries.length})` : `{ ${entries.length} }`;

  return (
    <div className="vl-json-branch">
      <div className="vl-json-row" style={{ paddingInlineStart: depth * 16 + 8 }}>
        <button
          type="button"
          className="vl-json-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </button>
        {name !== undefined && (
          <>
            <span className="vl-json-key">{name}</span>
            <span className="vl-json-colon">:</span>
          </>
        )}
        <span className="vl-json-meta">{summary}</span>
        <button
          type="button"
          className="vl-json-copy-path"
          title={`复制路径 ${path}`}
          onClick={() => onCopyPath(path)}
        >
          {copiedPath === path ? <Check size={11} /> : <Copy size={11} />}
        </button>
      </div>
      {open &&
        entries.map(([k, v]) => {
          const childPath = isArr ? `${path}[${k}]` : /^[a-zA-Z_$][\w$]*$/.test(k) ? `${path}.${k}` : `${path}[${JSON.stringify(k)}]`;
          return (
            <JsonTreeNode
              key={childPath}
              name={k}
              value={v}
              path={childPath}
              depth={depth + 1}
              filter={filter}
              defaultOpenDepth={defaultOpenDepth}
              copiedPath={copiedPath}
              onCopyPath={onCopyPath}
            />
          );
        })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main CodeFileEditor Component
// ---------------------------------------------------------------------------

export function CodeFileEditor({
  value,
  fileName,
  relativePath,
  filePath,
  ext,
  compact = false,
  initialMode = "preview",
  initialLine,
  fileActions,
  onBack,
  backLabel = "返回文件列表",
  onSave,
  onDirtyChange,
  onSelectionChange,
  onAskAiForSelection,
  onAskHere,
  aiDrafts = [],
  onAcceptAiDraft,
  onRejectAiDraft,
  onRefineAiDraft,
}: CodeFileEditorProps) {
  const lowerExt = ext.toLowerCase();
  const isHtml = lowerExt === ".html" || lowerExt === ".htm";
  const isSvg = lowerExt === ".svg";
  const isJson = lowerExt === ".json";
  const supportsVisualPreview = isHtml || isSvg;

  const [draft, setDraft] = useState(value);
  const [editing, setEditing] = useState(initialMode === "edit");
  const [viewKind, setViewKind] = useState<"source" | "preview" | "tree">(() =>
    initialMode === "edit" ? "source" : supportsVisualPreview ? "preview" : isJson ? "tree" : "source"
  );
  const [wordWrap, setWordWrap] = useState(true);
  const [saving, setSaving] = useState(false);
  const [copiedAll, setCopiedAll] = useState(false);
  const [selectionAnchor, setSelectionAnchor] = useState<CodeSelectionAnchor | null>(null);
  const [previewKey, setPreviewKey] = useState(0);
  const [svgZoom, setSvgZoom] = useState(1);
  const [jsonFilter, setJsonFilter] = useState("");
  const [jsonOpenDepth, setJsonOpenDepth] = useState(2);
  const [copiedJsonPath, setCopiedJsonPath] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const dirty = draft !== value;
  const hostRef = useRef<HTMLDivElement>(null);
  const bodyHostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const editableCompartment = useRef(new Compartment());
  const wrapCompartment = useRef(new Compartment());
  const jumpHighlightCompartment = useRef(new Compartment());
  const lastExternalValue = useRef(value);

  const langInfo = useMemo(() => resolveLanguageExtension(ext, fileName), [ext, fileName]);

  const flashToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 2000);
  }, []);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  // Sync external updates when not dirty
  useEffect(() => {
    if (value === lastExternalValue.current) return;
    lastExternalValue.current = value;
    if (!dirty) {
      setDraft(value);
      const view = viewRef.current;
      if (view && view.state.doc.toString() !== value) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: value },
        });
      }
    }
  }, [value, dirty]);

  const handleSave = useCallback(async () => {
    if (!dirty || saving) return;
    setSaving(true);
    try {
      await onSave(draft);
      lastExternalValue.current = draft;
      flashToast("已保存");
    } catch (err) {
      flashToast(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving(false);
    }
  }, [dirty, saving, onSave, draft, flashToast]);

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
        setDraft(update.state.doc.toString());
      }
      if (update.selectionSet) {
        const range = update.state.selection.main;
        if (range.empty) {
          setSelectionAnchor(null);
          onSelectionChange?.(null);
        } else {
          const startLine = update.state.doc.lineAt(range.from).number;
          const endLine = update.state.doc.lineAt(range.to).number;
          const text = update.state.sliceDoc(range.from, range.to);
          const anchor = { startLine, endLine, text };
          setSelectionAnchor(anchor);
          onSelectionChange?.(anchor);
        }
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
      doc: draft,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        foldGutter(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        highlightSelectionMatches(),
        search({ top: true }),
        syntaxHighlighting(veloomHighlightStyle, { fallback: true }),
        veloomEditorTheme,
        ...langInfo.ext,
        editableCompartment.current.of([EditorView.editable.of(editing), EditorState.readOnly.of(!editing)]),
        wrapCompartment.current.of(wordWrap ? EditorView.lineWrapping : []),
        jumpHighlightCompartment.current.of([]),
        keymap.of([...defaultKeymap, ...historyKeymap, ...foldKeymap, ...searchKeymap, indentWithTab]),
        saveKeymap,
        updateListener,
      ],
    });

    const view = new EditorView({ state, parent: container });
    viewRef.current = view;

    return () => {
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
      const deco: DecorationSet = Decoration.set([
        Decoration.line({ attributes: { class: "vl-cm-jump-line" } }).range(lineInfo.from),
      ]);
      view.dispatch({
        selection: { anchor: lineInfo.from },
        effects: [
          EditorView.scrollIntoView(lineInfo.from, { y: "center" }),
          jumpHighlightCompartment.current.reconfigure(EditorView.decorations.of(deco)),
        ],
      });
      window.setTimeout(() => {
        viewRef.current?.dispatch({
          effects: jumpHighlightCompartment.current.reconfigure([]),
        });
      }, 2200);
    }, 60);
    return () => window.clearTimeout(timer);
  }, [initialLine]);

  const parsedJson = useMemo(() => {
    if (!isJson || viewKind !== "tree") return null;
    try {
      return { ok: true as const, data: JSON.parse(draft) as unknown };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : "JSON 语法解析失败" };
    }
  }, [isJson, viewKind, draft]);

  const svgDataUrl = useMemo(() => {
    if (!isSvg || viewKind !== "preview") return null;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(draft)}`;
  }, [isSvg, viewKind, draft]);

  const lineCount = useMemo(() => draft.split("\n").length, [draft]);

  const handleCopyAll = () => {
    void navigator.clipboard?.writeText(draft).then(() => {
      setCopiedAll(true);
      window.setTimeout(() => setCopiedAll(false), 1400);
    });
  };

  const handleOpenSearch = () => {
    if (viewKind !== "source") {
      setViewKind("source");
      window.setTimeout(() => {
        if (viewRef.current) openSearchPanel(viewRef.current);
      }, 50);
    } else if (viewRef.current) {
      openSearchPanel(viewRef.current);
    }
  };

  const headerItems: ToolbarActionItem[] = [
    ...(supportsVisualPreview
      ? [
          {
            id: "visual-mode",
            label: viewKind === "preview" ? "查看源码" : "实时预览",
            icon: viewKind === "preview" ? <Code2 size={14} /> : <Eye size={14} />,
            priority: 5,
            onSelect: () => setViewKind((v) => (v === "preview" ? "source" : "preview")),
            control: (
              <div className="vl-capsule-view" role="group" aria-label="预览或源码">
                <button
                  type="button"
                  className="vl-capsule-tab"
                  aria-pressed={viewKind === "preview"}
                  onClick={() => {
                    setEditing(false);
                    setViewKind("preview");
                  }}
                >
                  预览
                </button>
                <button
                  type="button"
                  className="vl-capsule-tab"
                  aria-pressed={viewKind === "source"}
                  onClick={() => setViewKind("source")}
                >
                  源码
                </button>
              </div>
            ),
          },
        ]
      : []),
    ...(isJson
      ? [
          {
            id: "json-mode",
            label: viewKind === "tree" ? "查看源码" : "树形视图",
            icon: viewKind === "tree" ? <Code2 size={14} /> : <ListTree size={14} />,
            priority: 5,
            onSelect: () => setViewKind((v) => (v === "tree" ? "source" : "tree")),
            control: (
              <div className="vl-capsule-view" role="group" aria-label="树形或源码">
                <button
                  type="button"
                  className="vl-capsule-tab"
                  aria-pressed={viewKind === "tree"}
                  onClick={() => {
                    setEditing(false);
                    setViewKind("tree");
                  }}
                >
                  树形
                </button>
                <button
                  type="button"
                  className="vl-capsule-tab"
                  aria-pressed={viewKind === "source"}
                  onClick={() => setViewKind("source")}
                >
                  源码
                </button>
              </div>
            ),
          },
        ]
      : []),
    ...(isSvg && viewKind === "preview"
      ? [
          {
            id: "svg-zoom",
            label: `缩放 (${Math.round(svgZoom * 100)}%)`,
            icon: <ZoomIn size={14} />,
            priority: 25,
            control: (
              <div className="vl-capsule-view" role="group" aria-label="SVG 缩放">
                <button
                  type="button"
                  className="vl-capsule-view-btn"
                  title="缩小"
                  onClick={() => setSvgZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
                >
                  <ZoomOut size={13} />
                </button>
                <span className="dp-zoom-label">{Math.round(svgZoom * 100)}%</span>
                <button
                  type="button"
                  className="vl-capsule-view-btn"
                  title="放大"
                  onClick={() => setSvgZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
                >
                  <ZoomIn size={13} />
                </button>
              </div>
            ),
            submenu: [
              { id: "svg-zoom-in", label: "放大", icon: <ZoomIn size={14} />, onSelect: () => setSvgZoom((z) => Math.min(4, +(z + 0.25).toFixed(2))) },
              { id: "svg-zoom-out", label: "缩小", icon: <ZoomOut size={14} />, onSelect: () => setSvgZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2))) },
              { id: "svg-zoom-reset", label: "重置 100%", onSelect: () => setSvgZoom(1) },
            ],
          },
        ]
      : []),
    ...(isHtml && viewKind === "preview"
      ? [
          {
            id: "reload-preview",
            label: "重新渲染预览",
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
            label: "在此询问",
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
            label: "查找与替换",
            title: "查找与替换 (⌘F)",
            icon: <Search size={13} />,
            priority: 20,
            onSelect: handleOpenSearch,
          },
          {
            id: "wrap",
            label: wordWrap ? "关闭自动换行" : "开启自动换行",
            icon: <WrapText size={13} />,
            menuOnly: true,
            active: wordWrap,
            onSelect: () => setWordWrap((w) => !w),
          },
        ]
      : []),
    {
      id: "copy-all",
      label: copiedAll ? "已复制源码" : "复制源码",
      icon: copiedAll ? <Check size={14} /> : <Copy size={14} />,
      menuOnly: true,
      dividerBefore: true,
      onSelect: handleCopyAll,
    },
  ];

  const primaryButton = editing ? (
    <button
      type="button"
      className="vl-capsule-pill vl-capsule-primary"
      disabled={!dirty || saving}
      title="保存 (Cmd+S)"
      onClick={() => void handleSave()}
    >
      <Save size={14} />
      <span>{saving ? "保存中…" : "保存"}</span>
    </button>
  ) : (
    <button
      type="button"
      className="vl-capsule-pill vl-capsule-primary"
      title="编辑源码"
      onClick={() => {
        setViewKind("source");
        setEditing(true);
      }}
    >
      <Edit3 size={14} />
      <span>编辑</span>
    </button>
  );

  return (
    <div className={`mde-root vl-code-editor-root${compact ? " compact" : ""}`}>
      <header className="editor-header" role="toolbar" aria-label="代码编辑器工具栏">
        <div className="editor-header-start">
          {editing ? (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title="退出编辑"
              aria-label="退出编辑"
              onClick={() => setEditing(false)}
            >
              <ArrowLeft size={15} />
            </button>
          ) : onBack ? (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title={backLabel}
              aria-label={backLabel}
              onClick={onBack}
            >
              <ArrowLeft size={15} />
            </button>
          ) : null}
          <span className="vl-capsule-pill vl-capsule-identity editor-identity" title={filePath || relativePath}>
            <FileCode2 size={14} />
            <strong>{fileName}</strong>
            {dirty && <span className="dp-dirty-dot" title="有未保存修改">●</span>}
          </span>
        </div>

        <div className="editor-header-actions">
          <ResponsiveToolbarActions
            items={headerItems}
            primary={primaryButton}
            menuLabel="更多代码操作"
            extraMenuChildren={fileActions}
          />
        </div>
      </header>

      {toast && <div className="draft-feedback">{toast}</div>}

      {aiDrafts.length > 0 && (
        <RevisionReviewLayer
          hostRef={bodyHostRef}
          body={draft}
          revisionActive={false}
          revisions={[]}
          onResolve={() => {}}
          onAcceptAll={() => {}}
          onRejectAll={() => {}}
          onExitRevision={() => {}}
          aiDrafts={aiDrafts}
          onAcceptAiDraft={async (aiDraft) => {
            try {
              const nextContent = applyTextReplacement(draft, aiDraft.originalText, aiDraft.replacement);
              if (onAcceptAiDraft) await onAcceptAiDraft(aiDraft, nextContent);
              setDraft(nextContent);
              const view = viewRef.current;
              if (view) {
                view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: nextContent } });
              }
              flashToast("已采纳 AI 代码修订");
            } catch (err) {
              flashToast(err instanceof Error ? err.message : String(err));
            }
          }}
          onRejectAiDraft={async (draftId) => {
            if (onRejectAiDraft) await onRejectAiDraft(draftId);
            flashToast("已拒绝该条修订");
          }}
          onRefineAiDraft={onRefineAiDraft}
        />
      )}

      <div className="vl-code-editor-body" ref={bodyHostRef}>
        {viewKind === "preview" && isHtml ? (
          <iframe
            key={previewKey}
            className="vl-html-preview-frame"
            title={`HTML 预览：${fileName}`}
            sandbox="allow-scripts"
            srcDoc={draft}
          />
        ) : viewKind === "preview" && isSvg && svgDataUrl ? (
          <div className="dp-image-view vl-svg-preview-stage">
            <div className="dp-image-stage">
              <img
                src={svgDataUrl}
                alt={fileName}
                style={{ transform: `scale(${svgZoom})`, transformOrigin: "center top" }}
              />
            </div>
          </div>
        ) : viewKind === "tree" && isJson ? (
          <div className="vl-json-tree-wrap">
            <div className="vl-json-tree-bar">
              <div className="vl-capsule-search vl-json-search">
                <Search size={12} className="vl-capsule-search-icon" />
                <input
                  value={jsonFilter}
                  onChange={(e) => setJsonFilter(e.target.value)}
                  placeholder="筛选键名或值…"
                  aria-label="筛选 JSON 节点"
                />
                {jsonFilter && (
                  <button type="button" className="icon-btn-sm" onClick={() => setJsonFilter("")} title="清除">
                    <X size={11} />
                  </button>
                )}
              </div>
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral"
                onClick={() => setJsonOpenDepth((d) => (d >= 8 ? 1 : 9))}
              >
                <span>{jsonOpenDepth >= 8 ? "全部折叠" : "全部展开"}</span>
              </button>
            </div>
            {parsedJson && !parsedJson.ok ? (
              <div className="vl-json-error">
                <span>JSON 语法错误：{parsedJson.error}</span>
                <button type="button" className="btn-primary mm-tool-btn" onClick={() => setViewKind("source")}>
                  切换到源码修复
                </button>
              </div>
            ) : parsedJson ? (
              <div className="vl-json-tree-scroll">
                <JsonTreeNode
                  value={parsedJson.data}
                  path="$"
                  depth={0}
                  filter={jsonFilter.trim().toLowerCase()}
                  defaultOpenDepth={jsonOpenDepth}
                  copiedPath={copiedJsonPath}
                  onCopyPath={(p) => {
                    void navigator.clipboard?.writeText(p).then(() => {
                      setCopiedJsonPath(p);
                      flashToast(`已复制路径 ${p}`);
                      window.setTimeout(() => setCopiedJsonPath((cur) => (cur === p ? null : cur)), 1400);
                    });
                  }}
                />
              </div>
            ) : null}
          </div>
        ) : (
          <div className="vl-cm-host" ref={hostRef} />
        )}
      </div>

      {/* Line-range local revision selection bar */}
      {viewKind === "source" && selectionAnchor && onAskAiForSelection && (
        <div className="selection-bar">
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            已选 L{selectionAnchor.startLine}
            {selectionAnchor.endLine > selectionAnchor.startLine ? `–L${selectionAnchor.endLine}` : ""}（
            {selectionAnchor.endLine - selectionAnchor.startLine + 1} 行）
          </span>
          <button
            type="button"
            className="btn-primary mm-tool-btn"
            onClick={() => {
              const rangeLabel =
                selectionAnchor.startLine === selectionAnchor.endLine
                  ? `${relativePath}:${selectionAnchor.startLine}`
                  : `${relativePath}:${selectionAnchor.startLine}-${selectionAnchor.endLine}`;
              onAskAiForSelection(
                `针对代码文件 \`${rangeLabel}\` 中选中的片段：\n\`\`\`${lowerExt.replace(/^\./, "")}\n${selectionAnchor.text.slice(0, 1200)}\n\`\`\`\n\n请帮我分析或直接按要求修订，并通过 MCP 工具 veloom_propose_edit 提交可对比采纳的修订草稿：`
              );
            }}
          >
            <Sparkles size={12} />
            <span>定点让 AI 修改</span>
          </button>
        </div>
      )}

      <div className="mde-statusbar">
        <span>
          {langInfo.label} · {lineCount} 行 · {draft.length} 字符
        </span>
        <span>{dirty ? "未保存修改" : editing ? "编辑模式" : "只读预览"}</span>
      </div>
    </div>
  );
}
