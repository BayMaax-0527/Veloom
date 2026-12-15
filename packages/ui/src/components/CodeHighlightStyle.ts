import { Prec } from "@codemirror/state";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";

/** Veloom 统一语法高亮：颜色全部取自 ThemeTokens.css 的 --vl-syn-*，随亮/暗主题自动切换。 */
export const veloomHighlightStyle = HighlightStyle.define([
  {
    tag: [tags.keyword, tags.modifier, tags.operatorKeyword],
    color: "var(--vl-syn-keyword)",
    fontWeight: "500",
  },
  { tag: [tags.string, tags.special(tags.string), tags.attributeValue], color: "var(--vl-syn-string)" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "var(--vl-syn-number)" },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
    color: "var(--vl-syn-comment)",
    fontStyle: "italic",
  },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.tagName], color: "var(--vl-syn-type)" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "var(--vl-syn-fn)" },
  { tag: [tags.propertyName, tags.attributeName], color: "var(--vl-syn-prop)" },
  { tag: [tags.operator, tags.punctuation, tags.bracket], color: "var(--vl-syn-punct)" },
]);

/**
 * 供富文本编辑器内嵌 CodeMirror 使用：以最高优先级挂载，使其样式表晚于 MDXEditor 内置的
 * basicLight 高亮插入，从而在两种主题下都以 --vl-syn-* 取色（取代此前暗色下的 brightness 滤镜补丁）。
 * 必须是模块级常量，保证 MDXEditor 依赖数组引用稳定。
 */
export const veloomSyntaxHighlighting = Prec.highest(syntaxHighlighting(veloomHighlightStyle));
