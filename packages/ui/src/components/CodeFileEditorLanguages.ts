import { type Extension, Prec } from "@codemirror/state";
import { closeSearchPanel } from "@codemirror/search";
import { EditorView, keymap } from "@codemirror/view";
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

export { veloomHighlightStyle } from "./CodeHighlightStyle.js";

export const veloomEditorTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--vl-bg)",
    color: "var(--vl-ink)",
    fontSize: "var(--vl-code-font-size)",
    fontFamily: "var(--mono)",
  },
  ".cm-scroller": {
    overflow: "auto",
    scrollbarGutter: "stable",
    lineHeight: "1.6",
    fontFamily: "var(--mono)",
  },
  ".cm-content": {
    padding: "12px 16px 28px 0",
    caretColor: "var(--vl-accent)",
  },
  ".cm-gutters": {
    backgroundColor: "var(--vl-bg)",
    color: "var(--vl-muted)",
    borderRight: "0.5px solid var(--vl-modal-hair)",
    paddingRight: "4px",
    userSelect: "none",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--vl-subtle)",
    color: "var(--vl-ink)",
  },
  ".cm-activeLine": {
    backgroundColor: "color-mix(in srgb, var(--vl-accent) 6%, transparent)",
  },
  ".cm-selectionBackground, ::selection": {
    backgroundColor: "color-mix(in srgb, var(--vl-accent) 22%, transparent) !important",
  },
  ".cm-cursor": {
    borderLeftColor: "var(--vl-accent)",
  },
  ".cm-panels": {
    backgroundColor: "var(--vl-menu-fill)",
    color: "var(--vl-ink)",
  },
  ".cm-panels.cm-panels-top": {
    position: "absolute",
    top: "10px",
    right: "16px",
    left: "auto",
    width: "min(420px, calc(100% - 28px))",
    borderRadius: "var(--vl-radius-lg)",
    border: "var(--vl-border-width) solid var(--vl-float-stroke)",
    boxShadow: "var(--vl-float-card-shadow)",
    backdropFilter: "blur(28px) saturate(140%)",
    zIndex: "var(--vl-z-popover)",
    overflow: "hidden",
  },
  ".cm-searchMatch": {
    backgroundColor: "color-mix(in srgb, var(--vl-warn) 28%, transparent)",
    borderRadius: "2px",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "color-mix(in srgb, var(--vl-accent) 34%, transparent)",
  },
  ".cm-line.vl-cm-jump-line": {
    backgroundColor: "color-mix(in srgb, var(--vl-accent) 18%, transparent)",
    transition: "background-color 300ms ease",
  },
});

export function resolveLanguageExtension(ext: string, fileName: string): { label: string; ext: Extension[] } {
  const e = ext.toLowerCase();
  const lowerName = fileName.toLowerCase();
  if (e === ".ts" || e === ".mts" || e === ".cts")
    return { label: "TypeScript", ext: [javascript({ typescript: true })] };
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
  if (e === ".c" || e === ".cpp" || e === ".cc" || e === ".h" || e === ".hpp")
    return { label: "C/C++", ext: [cpp()] };
  if (e === ".php") return { label: "PHP", ext: [php()] };
  if (e === ".vue") return { label: "Vue", ext: [vue()] };
  if (e === ".sh" || e === ".zsh" || e === ".bash" || lowerName === "dockerfile")
    return { label: "Shell", ext: [] };
  if (e === ".toml" || e === ".ini" || e === ".env" || e === ".conf") return { label: "Config", ext: [] };
  return { label: e ? e.slice(1).toUpperCase() : "Text", ext: [] };
}

/**
 * Blur active search input before CodeMirror detaches `.cm-search` on Escape,
 * preventing Chromium's synchronous blur->change event from re-entering `EditorView.update()`.
 */
export function createSafeSearchEscapeExtension(): Extension {
  return Prec.highest(
    keymap.of([
      {
        key: "Escape",
        scope: "search-panel",
        run: (view) => {
          if (document.activeElement instanceof HTMLElement && view.dom.contains(document.activeElement)) {
            document.activeElement.blur();
          }
          return closeSearchPanel(view);
        },
      },
    ])
  );
}
