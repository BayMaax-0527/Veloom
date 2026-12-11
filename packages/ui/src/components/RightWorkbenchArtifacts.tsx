import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Eye,
  Layers,
  Maximize2,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import type { PromptAttachment } from "../../../shared/src/Types.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { confirmAction } from "./ConfirmDialog.js";
import { MarkdownEditor } from "./LazyDocumentEditors.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";

export function ArtifactPreviewTab({
  lang,
  code,
  title,
  active,
  onRegisterSendAction,
  onSendToChat,
}: {
  lang: "html" | "svg";
  code: string;
  title: string;
  active: boolean;
  onRegisterSendAction?: (fn: (() => Promise<boolean> | boolean) | null) => void;
  onSendToChat?: (prompt: string) => void;
}) {
  const [mode, setMode] = useState<"preview" | "source">("preview");

  useEffect(() => {
    if (!onRegisterSendAction) return;
    if (active && onSendToChat) {
      onRegisterSendAction(() => {
        onSendToChat(
          `参考当前预览的 ${lang.toUpperCase()} 原型「${title}」：\n\`\`\`${lang}\n${code.slice(0, 4000)}\n\`\`\`\n\n请按以下要求继续迭代优化：`
        );
        return true;
      });
    } else if (active) {
      onRegisterSendAction(null);
    }
    return () => {
      if (active) onRegisterSendAction(null);
    };
  }, [active, lang, code, title, onRegisterSendAction, onSendToChat]);

  const svgSrc = lang === "svg" ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(code)}` : "";

  return (
    <div className="dp-root" style={{ display: active ? "flex" : "none" }}>
      <header className="rp-subtoolbar" role="toolbar" aria-label="原型预览工具栏">
        <div className="editor-header-start">
          <span className="vl-capsule-pill vl-capsule-identity editor-identity" title={title}>
            <Eye size={13} />
            <strong>{title}</strong>
            <span className="vl-capsule-count">{lang.toUpperCase()}</span>
          </span>
        </div>
        <div className="rp-subtoolbar-actions">
          <ViewFilterStrip
            ariaLabel="预览或源码"
            groupKey={`artifact-mode:${title}`}
            items={[
              {
                id: "preview",
                label: "预览",
                active: mode === "preview",
                onSelect: () => setMode("preview"),
              },
              {
                id: "source",
                label: "源码",
                active: mode === "source",
                onSelect: () => setMode("source"),
              },
            ]}
          />
        </div>
      </header>
      <div className="dp-body">
        {mode === "source" ? (
          <pre className="file-preview-body" style={{ fontFamily: "var(--mono)", fontSize: "var(--vl-code-font-size, 12.5px)" }}>
            {code}
          </pre>
        ) : lang === "html" ? (
          <iframe className="vl-html-preview-frame" title={title} sandbox="allow-scripts" srcDoc={code} />
        ) : (
          <div className="dp-image-view vl-svg-preview-stage">
            <div className="dp-image-stage">
              <img src={svgSrc} alt={title} />
            </div>
          </div>
        )}
      </div>
      <footer className="vl-viewer-statusbar">
        <span className="vl-viewer-statusbar-left">
          <Eye size={12} />
          <span>{lang.toUpperCase()} · {mode === "source" ? "源码视图" : "可视化预览"}</span>
        </span>
        <span className="vl-viewer-statusbar-right">只读预览</span>
      </footer>
    </div>
  );
}

interface LoomNoteRightTabProps {
  relativePath: string;
  title: string;
  loomProfileId?: string | null;
  active: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onSaved?: () => Promise<void> | void;
  onOpenLoomView?: (relPath: string) => void;
  onOpenCatalog: () => void;
  onAskAiForSelection: (promptText: string, reference?: PromptAttachment) => void;
  onRegisterSendAction?: (fn: (() => Promise<boolean> | boolean) | null) => void;
  onAttachFileToChat?: (attachment: PromptAttachment) => void;
}

export function LoomNoteRightTab({
  relativePath,
  title,
  loomProfileId,
  active,
  onDirtyChange,
  onSaved,
  onOpenLoomView,
  onOpenCatalog,
  onAskAiForSelection,
  onRegisterSendAction,
  onAttachFileToChat,
}: LoomNoteRightTabProps) {
  const [document, setDocument] = useState<{ path: string; content: string; revision: string } | null>(null);
  const readRequest = useRef(0);
  const [loading, setLoading] = useState(true);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);

  const loadNote = useCallback(async () => {
    const request = ++readRequest.current;
    setLoading(true);
    setErrorText(null);
    try {
      const res = await window.veloom.loom.readFile(relativePath, loomProfileId ?? undefined);
      if (request === readRequest.current) setDocument(res);
    } catch (err) {
      if (request === readRequest.current) setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      if (request === readRequest.current) setLoading(false);
    }
  }, [relativePath, loomProfileId]);

  useEffect(() => {
    void loadNote();
    return () => {
      readRequest.current++;
    };
  }, [loadNote]);

  useEffect(() => {
    if (!onRegisterSendAction) return;
    if (active && document && onAttachFileToChat) {
      onRegisterSendAction(() => {
        onAttachFileToChat({
          id: "loom:" + document.path,
          kind: "loom_note",
          name: title || relativePath,
          path: document.path,
          relativePath,
        });
        return true;
      });
    } else if (active) {
      onRegisterSendAction(null);
    }
    return () => {
      if (active) onRegisterSendAction(null);
    };
  }, [active, document, title, relativePath, onAttachFileToChat, onRegisterSendAction]);

  const loomFileActions = (
    <>
      {onOpenLoomView && (
        <button type="button" onClick={async () => { if (await flushAllAutoSaves("workbench")) onOpenLoomView(relativePath); }}>
          <Maximize2 size={14} />在「脉络」主视图打开
        </button>
      )}
      <button type="button" onClick={async () => { if (await flushAllAutoSaves("workbench")) onOpenCatalog(); }}>
        <Layers size={14} />返回内容索引
      </button>
      <button
        type="button"
        onClick={() => {
          void (async () => {
            if (dirty && !(await flushAllAutoSaves("workbench"))) {
              const discard = await confirmAction({
                title: "笔记自动保存失败",
                description: "是否放弃当前修改并从磁盘重新读取？",
                confirmLabel: "放弃并重读",
                tone: "danger",
              });
              if (!discard) return;
            }
            await loadNote();
          })();
        }}
      >
        <RefreshCw size={14} />从磁盘重新读取
      </button>
    </>
  );

  return (
    <div className="dp-root" style={{ display: active ? "flex" : "none" }}>
      {(loading || errorText || !document) && (
        <div className="rp-subtoolbar" role="toolbar" aria-label="脉络笔记操作">
          <span className="vl-capsule-pill vl-capsule-identity editor-identity" title={`脉络 · ${relativePath}`}>
            <Sparkles size={13} />
            <strong>{title || relativePath}</strong>
          </span>
        </div>
      )}

      <div className="dp-body">
        {loading ? (
          <div className="dp-placeholder">正在读取脉络笔记…</div>
        ) : errorText || !document ? (
          <div className="dp-placeholder">读取失败：{errorText}</div>
        ) : (
          <MarkdownEditor
            autoSaveScope="workbench"
            key={`loom:${loomProfileId ?? "default"}:${relativePath}`}
            value={document.content}
            documentTitle={title || relativePath}
            documentFilePath={document.path}
            isMarkdown
            compact
            initialMode="preview"
            separateFrontmatter={relativePath.startsWith("notes/")}
            fileActions={loomFileActions}
            onSave={async (nextContent) => {
              const request = readRequest.current;
              const saved = await window.veloom.loom.saveFile(
                document.path,
                nextContent,
                loomProfileId ?? undefined,
                document.revision
              );
              if (request !== readRequest.current) return;
              setDocument({ ...document, content: nextContent, revision: saved.revision });
              await onSaved?.();
            }}
            onDirtyChange={(nextDirty) => {
              setDirty(nextDirty);
              onDirtyChange(nextDirty);
            }}
            onAskAiForSelection={(selected, instruction) => {
              const req = instruction
                ? `请按以下要求整理/更新脉络笔记 \`${relativePath}\` 中的这段内容：${instruction}`
                : `请帮我梳理并优化脉络笔记 \`${relativePath}\` 中的这段内容：`;
              onAskAiForSelection(`${req}\n> ${selected.slice(0, 400)}`);
            }}
          />
        )}
      </div>
    </div>
  );
}
