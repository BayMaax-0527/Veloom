import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_SRC = path.resolve(__dirname, "../packages/ui/src");

test("Wave7A: Button:disabled stays hoverable for tooltips and Switch styles checked thumb", () => {
  const buttonCss = fs.readFileSync(path.join(UI_SRC, "primitives/Button.module.css"), "utf8");
  const disabledRule = buttonCss.match(/\.button:disabled\s*\{[^}]*\}/)?.[0] ?? "";
  assert.ok(
    !disabledRule.includes("pointer-events: none"),
    "Button:disabled must not set pointer-events: none"
  );

  const switchCss = fs.readFileSync(path.join(UI_SRC, "primitives/Switch.module.css"), "utf8");
  assert.ok(switchCss.includes('.root[data-state="checked"] .thumb'));
  assert.ok(switchCss.includes("var(--vl-switch-thumb-modal)"));
});

test("Wave7B: PdfAnchorHelpers has zero pdfjs-dist imports and MarkdownInlineNodes imports it instead of PdfPreviewHelpers", () => {
  const anchorSrc = fs.readFileSync(path.join(UI_SRC, "components/PdfAnchorHelpers.ts"), "utf8");
  const inlineSrc = fs.readFileSync(path.join(UI_SRC, "components/MarkdownInlineNodes.tsx"), "utf8");
  assert.doesNotMatch(anchorSrc, /\b(?:from|import)\s+["']pdfjs-dist/);
  assert.doesNotMatch(inlineSrc, /PdfPreviewHelpers/);
  assert.match(inlineSrc, /PdfAnchorHelpers/);
});
