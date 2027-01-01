import {
  type CodeBlockEditorProps,
  CodeMirrorEditor,
  readOnly$,
  useCellValue,
  useCodeBlockEditorContext,
} from "@mdxeditor/editor";
import { type I18nKey, t as translateGlobal } from "@veloom/shared/I18n.js";
import { Check, ChevronDown, Copy, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useT } from "../../app/UseLocale.js";

const STATIC_CODE_LANGUAGES: Record<string, string> = {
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

export function getVeloomCodeLanguages(
  translate: (key: I18nKey) => string = (key) => translateGlobal(key)
): Record<string, string> {
  return {
    text: translate("mr.code.plainText"),
    ...STATIC_CODE_LANGUAGES,
  };
}

export function VeloomCodeBlock(props: CodeBlockEditorProps) {
  const { t } = useT();
  const [menuOpen, setMenuOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const readOnly = useCellValue(readOnly$);
  const { parentEditor, lexicalNode, setLanguage } = useCodeBlockEditorContext();

  const languages = useMemo(() => getVeloomCodeLanguages(t), [t]);
  const languageEntries = useMemo(
    () => Object.entries(languages).map(([id, label]) => ({ id, label })),
    [languages]
  );

  const currentLang = props.language || "text";
  const currentLabel = languages[currentLang] ?? currentLang;
  const entries = languageEntries.some((l) => l.id === currentLang)
    ? languageEntries
    : [{ id: currentLang, label: currentLang }, ...languageEntries];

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
          aria-label={t("mr.code.actionsAria")}
        >
          <div className="vl-code-lang-wrap">
            <button
              type="button"
              className="vl-block-tool-pill"
              title={t("mr.code.switchLanguage")}
              aria-label={t("mr.code.switchLanguage")}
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
            title={copied ? t("mr.code.copied") : t("mr.code.copy")}
            aria-label={copied ? t("mr.code.copied") : t("mr.code.copy")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleCopy}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
          <button
            type="button"
            className="vl-block-tool-btn danger"
            title={t("mr.code.delete")}
            aria-label={t("mr.code.delete")}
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
