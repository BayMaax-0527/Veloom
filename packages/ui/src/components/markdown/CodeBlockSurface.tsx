import React, { useEffect, useState } from "react";
import {
  CodeMirrorEditor,
  readOnly$,
  useCellValue,
  useCodeBlockEditorContext,
  type CodeBlockEditorProps,
} from "@mdxeditor/editor";
import { Check, ChevronDown, Copy, Trash2 } from "lucide-react";

export const VELOOM_CODE_LANGUAGES: Record<string, string> = {
  text: "纯文本",
  ts: "TypeScript",
  tsx: "TSX",
  js: "JavaScript",
  jsx: "JSX",
  py: "Python",
  bash: "Shell",
  json: "JSON",
  sql: "SQL",
  html: "HTML",
  css: "CSS",
  md: "Markdown",
  yaml: "YAML",
  go: "Go",
  rust: "Rust",
};

const LANGUAGE_ENTRIES = Object.entries(VELOOM_CODE_LANGUAGES).map(([id, label]) => ({
  id,
  label,
}));

export function VeloomCodeBlock(props: CodeBlockEditorProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const readOnly = useCellValue(readOnly$);
  const { parentEditor, lexicalNode, setLanguage } = useCodeBlockEditorContext();

  const currentLang = props.language || "text";
  const currentLabel = VELOOM_CODE_LANGUAGES[currentLang] ?? currentLang;
  const entries = LANGUAGE_ENTRIES.some((l) => l.id === currentLang)
    ? LANGUAGE_ENTRIES
    : [{ id: currentLang, label: currentLang }, ...LANGUAGE_ENTRIES];

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if ((e.target as HTMLElement | null)?.closest(".vl-code-lang-wrap")) return;
      setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [menuOpen]);

  function handleCopy() {
    void navigator.clipboard?.writeText(props.code || "").then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    });
  }

  function handleDelete() {
    if (!parentEditor.isEditable()) return;
    parentEditor.update(() => {
      lexicalNode.remove();
    });
  }

  return (
    <div className="vl-code-block-wrap">
      <div className="vl-code-block-body">
        <CodeMirrorEditor {...props} />
      </div>
      {!readOnly && (
        <div
          className={`vl-block-hover-tools vl-code-block-tools ${menuOpen ? "is-open" : ""}`}
          role="toolbar"
          aria-label="代码块操作"
        >
          <div className="vl-code-lang-wrap">
            <button
              type="button"
              className="vl-block-tool-pill"
              title="切换代码语言"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setMenuOpen((v) => !v)}
            >
              <span>{currentLabel}</span>
              <ChevronDown size={11} />
            </button>
            {menuOpen && (
              <div className="vl-rich-popover vl-code-lang-menu">
                {entries.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`vl-rich-menu-item ${currentLang === item.id ? "active" : ""}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setMenuOpen(false);
                      if (parentEditor.isEditable() && item.id !== currentLang) {
                        setLanguage(item.id);
                      }
                    }}
                  >
                    <span>{item.label}</span>
                    {currentLang === item.id && <Check size={12} />}
                  </button>
                ))}
              </div>
            )}
          </div>
          <button
            type="button"
            className="vl-block-tool-btn"
            title={copied ? "已复制代码" : "复制代码"}
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleCopy}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
          <button
            type="button"
            className="vl-block-tool-btn danger"
            title="删除代码块"
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleDelete}
          >
            <Trash2 size={13} />
          </button>
        </div>
      )}
    </div>
  );
}
