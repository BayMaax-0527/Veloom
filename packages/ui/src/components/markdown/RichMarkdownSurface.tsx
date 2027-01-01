import {
  addTopAreaChild$,
  codeBlockPlugin,
  codeMirrorPlugin,
  editImageToolbarComponent$,
  headingsPlugin,
  imagePlugin,
  linkDialogPlugin,
  linkPlugin,
  listsPlugin,
  MDXEditor,
  type MDXEditorMethods,
  markdownShortcutPlugin,
  quotePlugin,
  realmPlugin,
  searchPlugin,
  tablePlugin,
  thematicBreakPlugin,
} from "@mdxeditor/editor";
import type React from "react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useT } from "../../app/UseLocale.js";
import { tryGetVeloomClient } from "../../services/VeloomClient.js";
import "../../styles/vendor/VendorMdxEditor.css";
import { veloomSyntaxHighlighting } from "../CodeHighlightStyle.js";
import type { DocumentAiStatus } from "../DocumentAiStatusCapsule.js";
import { getVeloomCodeLanguages, VeloomCodeBlock } from "./CodeBlockSurface.js";
import { VeloomImageDialog, VeloomImageTools } from "./ImageControls.js";
import { createVeloomLinkDialog } from "./LinkControls.js";
import {
  isRemoteDocumentImage,
  isSafeDocumentUrl,
  resolveDocumentImagePreviewUrl,
  richMarkdownPlugin,
} from "./RichFormatting.js";
import { RichEditorChrome } from "./RichMarkdownChrome.js";
import {
  loadImageFileAsDataUrl,
  renderEditorIcon,
  type SurfaceBridge,
  SurfaceBridgeContext,
  translateZh,
} from "./RichMarkdownConfig.js";

export interface RichMarkdownSurfaceHandle {
  scrollToHeading: (index: number, text: string) => void;
  scrollToAnchor: (anchorId: string) => void;
  insertMarkdown: (markdown: string) => void;
  getMarkdown: () => string;
  getHostElement: () => HTMLDivElement | null;
}

interface RichMarkdownSurfaceProps {
  isolateResources?: boolean;
  value: string;
  documentTitle?: string;
  documentFilePath?: string;
  projectRoot?: string;
  compact?: boolean;
  placeholder?: string;
  showFind: boolean;
  onCloseFind: () => void;
  onChange: (nextMarkdown: string) => void;
  onSaveShortcut: () => void;
  onOpenFindShortcut: () => void;
  onSelectionChange?: (selectedText: string) => void;
  toolbarHost: HTMLDivElement | null;
  onAskHere?: (selectedText: string) => void;
  onAskAiForSelection?: (selectedText: string, instruction?: string) => void;
  inlineAiStatus?: DocumentAiStatus | null;
  onBrowseAiChanges?: () => void;
  onOpenInlineAiReply?: () => void;
  onCopyBlockLink?: (anchor: string) => void;
  onOpenAttachmentPicker?: () => void;
  onOpenLocalFile?: (filePath: string) => void;
  onOpenWebUrl?: (url: string) => void;
}

/** 富文本代码块的 CodeMirror 扩展：模块级常量，保持 MDXEditor 依赖数组引用稳定。 */
const CODE_BLOCK_EXTENSIONS = [veloomSyntaxHighlighting];

function flashElement(target: HTMLElement, timersRef: React.MutableRefObject<Map<HTMLElement, number>>) {
  target.scrollIntoView({ behavior: "smooth", block: "center" });
  target.tabIndex = -1;
  target.focus({ preventScroll: true });
  target.classList.remove("vl-heading-flash");
  void target.offsetWidth;
  target.classList.add("vl-heading-flash");
  const prevTimer = timersRef.current.get(target);
  if (prevTimer !== undefined) window.clearTimeout(prevTimer);
  const timer = window.setTimeout(() => {
    timersRef.current.delete(target);
    target.classList.remove("vl-heading-flash");
  }, 1400);
  timersRef.current.set(target, timer);
}

const veloomEditorUiPlugin = realmPlugin({
  init(realm) {
    realm.pub(addTopAreaChild$, RichEditorChrome);
    realm.pub(editImageToolbarComponent$, VeloomImageTools);
  },
  update(realm) {
    realm.pub(editImageToolbarComponent$, VeloomImageTools);
  },
});

export const RichMarkdownSurface = forwardRef<RichMarkdownSurfaceHandle, RichMarkdownSurfaceProps>(
  function RichMarkdownSurface(
    {
      value,
      isolateResources,
      documentTitle,
      documentFilePath,
      projectRoot,
      compact = false,
      placeholder,
      showFind,
      onCloseFind,
      onChange,
      onSaveShortcut,
      onOpenFindShortcut,
      onSelectionChange,
      toolbarHost,
      onAskHere,
      onAskAiForSelection,
      inlineAiStatus,
      onBrowseAiChanges,
      onOpenInlineAiReply,
      onCopyBlockLink,
      onOpenAttachmentPicker,
      onOpenLocalFile,
      onOpenWebUrl,
    },
    ref
  ) {
    const { t, locale } = useT();
    const resolvedTitle = documentTitle ?? t("mr.doc.untitled");
    const resolvedPlaceholder = placeholder ?? t("mr.surface.placeholder");
    const translateEditor = useCallback(
      (key: string, label: string, values?: Record<string, string | number>) =>
        translateZh(key, label, values, locale),
      [locale]
    );
    const editorRef = useRef<MDXEditorMethods | null>(null);
    const containerRef = useRef<HTMLDivElement | null>(null);
    const lastExternalValueRef = useRef(value);
    const fileContextRef = useRef({ documentFilePath, projectRoot });
    fileContextRef.current = { documentFilePath, projectRoot };
    const linkCallbacksRef = useRef({ onOpenLocalFile, onOpenWebUrl });
    linkCallbacksRef.current = { onOpenLocalFile, onOpenWebUrl };
    const flashTimersRef = useRef<Map<HTMLElement, number>>(new Map());
    const [parseError, setParseError] = useState(false);

    useEffect(() => {
      const timers = flashTimersRef.current;
      return () => {
        for (const timer of timers.values()) window.clearTimeout(timer);
        timers.clear();
      };
    }, []);

    useLayoutEffect(() => {
      const instance = editorRef.current;
      if (instance && lastExternalValueRef.current !== value && instance.getMarkdown() !== value) {
        instance.setMarkdown(value);
      }
      lastExternalValueRef.current = value;
    }, [value]);

    useImperativeHandle(
      ref,
      () => ({
        scrollToHeading(index: number, text: string) {
          const root = containerRef.current?.querySelector(".vl-mdx-page");
          if (!root) return;
          const nodes = Array.from(root.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6"));
          const normalized = text.trim();
          const target =
            nodes[index] && nodes[index].textContent?.trim() === normalized
              ? nodes[index]
              : (nodes.find((el) => el.textContent?.trim() === normalized) ?? nodes[index]);
          if (target) flashElement(target, flashTimersRef);
        },
        scrollToAnchor(anchorId: string) {
          const root = containerRef.current?.querySelector(".vl-mdx-page");
          if (!root || !anchorId) return;
          const el = root.querySelector<HTMLElement>(`#${CSS.escape(anchorId)}`);
          if (el) flashElement(el, flashTimersRef);
        },
        insertMarkdown(markdown: string) {
          const instance = editorRef.current;
          if (!instance || !markdown) return;
          instance.focus(undefined, { defaultSelection: "rootEnd" });
          instance.insertMarkdown(markdown);
        },
        getMarkdown() {
          return editorRef.current?.getMarkdown() ?? value;
        },
        getHostElement() {
          return containerRef.current;
        },
      }),
      [value]
    );

    const CustomLinkDialog = useMemo(
      () =>
        createVeloomLinkDialog({
          onOpenWebUrl: (url) => linkCallbacksRef.current.onOpenWebUrl?.(url),
          onOpenLocalFile: (rawPath) => {
            const cb = linkCallbacksRef.current.onOpenLocalFile;
            if (!cb) return;
            const trimmed = rawPath.trim();
            if (trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
              cb(trimmed.replaceAll("\\", "/"));
              return;
            }
            const { documentFilePath: docPath, projectRoot: rootDir } = fileContextRef.current;
            const normDoc = docPath?.replaceAll("\\", "/");
            const normRoot = rootDir?.replaceAll("\\", "/");
            const baseDir = normDoc ? normDoc.replace(/\/[^/]+$/, "") : normRoot?.replace(/\/+$/, "") || "";
            if (!baseDir) {
              cb(trimmed);
              return;
            }
            const isWinDrive = /^[A-Za-z]:(?:\/|$)/.test(baseDir);
            const stack: string[] = [];
            for (const seg of `${baseDir}/${trimmed.replaceAll("\\", "/")}`.split("/")) {
              if (!seg || seg === ".") continue;
              if (seg === "..") {
                if (stack.length > (isWinDrive ? 1 : 0)) stack.pop();
              } else stack.push(seg);
            }
            cb(isWinDrive ? stack.join("/") : `/${stack.join("/")}`);
          },
        }),
      []
    );

    const plugins = useMemo(
      () => [
        headingsPlugin(),
        listsPlugin(),
        quotePlugin(),
        thematicBreakPlugin(),
        linkPlugin({ validateUrl: isSafeDocumentUrl }),
        linkDialogPlugin({ LinkDialog: CustomLinkDialog }),
        imagePlugin({
          ImageDialog: VeloomImageDialog,
          imageUploadHandler: isolateResources
            ? undefined
            : async (file) => {
                const dataUrl = await loadImageFileAsDataUrl(file);
                const { documentFilePath: docPath, projectRoot: rootDir } = fileContextRef.current;
                const saveImageAsset = tryGetVeloomClient()?.files?.saveImageAsset;
                if (rootDir && saveImageAsset) {
                  try {
                    const saved = await saveImageAsset({
                      projectRoot: rootDir,
                      fileName: file.name || "image.png",
                      mimeType: file.type || "image/png",
                      dataBase64: dataUrl,
                      documentPath: docPath ?? null,
                    });
                    return saved.markdownPath;
                  } catch {
                    // fallback to inline data URL if asset write fails
                  }
                }
                return dataUrl;
              },
          allowSetImageDimensions: true,
          imagePreviewHandler: async (src) => {
            // Block untrusted/isolated images and prevent zero-click remote HTTP(S) exfiltration.
            if (isolateResources || isRemoteDocumentImage(src)) return "data:,";
            const { documentFilePath: docPath, projectRoot: rootDir } = fileContextRef.current;
            return (await resolveDocumentImagePreviewUrl(src, docPath, rootDir)) ?? "data:,";
          },
        }),
        tablePlugin(),
        codeBlockPlugin({
          defaultCodeBlockLanguage: "text",
          codeBlockEditorDescriptors: [{ priority: 2, match: () => true, Editor: VeloomCodeBlock }],
        }),
        codeMirrorPlugin({
          codeBlockLanguages: getVeloomCodeLanguages(),
          codeMirrorExtensions: CODE_BLOCK_EXTENSIONS,
        }),
        markdownShortcutPlugin(),
        searchPlugin(),
        richMarkdownPlugin(),
        veloomEditorUiPlugin(),
      ],
      [CustomLinkDialog, isolateResources]
    );

    const bridgeValue = useMemo<SurfaceBridge>(
      () => ({
        containerRef,
        documentTitle: resolvedTitle,
        compact,
        showFind,
        onCloseFind,
        onSelectionChange,
        toolbarHost,
        onAskHere,
        onAskAiForSelection,
        inlineAiStatus,
        onBrowseAiChanges,
        onOpenInlineAiReply,
        onCopyBlockLink,
        isolateResources,
        onOpenAttachmentPicker,
      }),
      [
        resolvedTitle,
        compact,
        showFind,
        onCloseFind,
        onSelectionChange,
        toolbarHost,
        onAskHere,
        onAskAiForSelection,
        inlineAiStatus,
        onBrowseAiChanges,
        onOpenInlineAiReply,
        onCopyBlockLink,
        isolateResources,
        onOpenAttachmentPicker,
      ]
    );

    const handleKeyDownCapture = (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (!(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing) return;
      const key = e.key.toLowerCase();
      if (key === "s") {
        e.preventDefault();
        onSaveShortcut();
      } else if (key === "f") {
        e.preventDefault();
        onOpenFindShortcut();
      }
    };

    if (parseError) {
      return (
        <div className="vl-mdx-fallback">
          <div className="vl-mdx-fallback-banner">
            <span>{t("mr.surface.parseErrorBanner")}</span>
            <button type="button" className="btn-ghost mm-tool-btn" onClick={() => setParseError(false)}>
              {t("mr.surface.retryVisualMode")}
            </button>
          </div>
          <textarea
            className="mde-textarea"
            value={value}
            spellCheck={false}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                onSaveShortcut();
              }
            }}
          />
        </div>
      );
    }

    return (
      <div ref={containerRef} tabIndex={-1} className="vl-mdx-host" onKeyDownCapture={handleKeyDownCapture}>
        <SurfaceBridgeContext.Provider value={bridgeValue}>
          <MDXEditor
            ref={editorRef}
            className="vl-mdx-editor mdxeditor-full-height"
            markdown={value}
            placeholder={resolvedPlaceholder}
            suppressHtmlProcessing
            translation={translateEditor}
            iconComponentFor={renderEditorIcon}
            contentEditableClassName="vl-mdx-page"
            onChange={(next, initialNormalization) => {
              if (initialNormalization) return;
              lastExternalValueRef.current = next;
              onChange(next);
            }}
            onError={() => setParseError(true)}
            plugins={plugins}
          />
        </SurfaceBridgeContext.Provider>
      </div>
    );
  }
);
