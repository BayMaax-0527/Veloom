import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Eye,
  Layers,
  Maximize2,
  RefreshCw,
  Sparkles,
} from "lucide-react";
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
  active: boolean;
  onOpenCatalog: () => void;
}

export function LoomNoteRightTab({ onOpenCatalog, active }: LoomNoteRightTabProps) {
  if (!active) return null;
  return <div className="vl-empty"><p>此旧版引用已停止使用。</p>
    <button className="vl-btn" type="button" onClick={onOpenCatalog}>选择当前事项</button>
  </div>;
}
