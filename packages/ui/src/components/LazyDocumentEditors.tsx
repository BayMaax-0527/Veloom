import { lazy, Suspense, type ComponentProps } from "react";
import { useT } from "../app/UseLocale.js";

export { MarkdownEditor } from "./LazyMarkdownEditor.js";
const MindMap = lazy(async () => ({ default: (await import("./MindMapCanvas.js")).MindMapCanvas }));
const Office = lazy(async () => ({ default: (await import("./OfficeDocPreview.js")).OfficeDocPreview }));
const Spreadsheet = lazy(async () => ({
  default: (await import("./SpreadsheetPreview.js")).SpreadsheetPreview,
}));
const CodeEditor = lazy(async () => ({ default: (await import("./CodeFileEditor.js")).CodeFileEditor }));
const ChartPreview = lazy(async () => ({
  default: (await import("./charts/ChartPreviewCanvas.js")).ChartPreviewCanvas,
}));
const TerminalTab = lazy(async () => ({ default: (await import("./RightTerminalTab.js")).RightTerminalTab }));

function LoadingDocument() {
  const { t } = useT();
  return (
    <div className="dp-placeholder" role="status">
      {t("cc.lazyDoc.loadingView")}
    </div>
  );
}

export function MindMapCanvas(props: ComponentProps<typeof MindMap>) {
  return (
    <Suspense fallback={<LoadingDocument />}>
      <MindMap {...props} />
    </Suspense>
  );
}

export function OfficeDocPreview(props: ComponentProps<typeof Office>) {
  return (
    <Suspense fallback={<LoadingDocument />}>
      <Office {...props} />
    </Suspense>
  );
}

export function SpreadsheetPreview(props: ComponentProps<typeof Spreadsheet>) {
  return (
    <Suspense fallback={<LoadingDocument />}>
      <Spreadsheet {...props} />
    </Suspense>
  );
}

export function CodeFileEditor(props: ComponentProps<typeof CodeEditor>) {
  return (
    <Suspense fallback={<LoadingDocument />}>
      <CodeEditor {...props} />
    </Suspense>
  );
}

export function ChartPreviewCanvas(props: ComponentProps<typeof ChartPreview>) {
  return (
    <Suspense fallback={<LoadingDocument />}>
      <ChartPreview {...props} />
    </Suspense>
  );
}

export function RightTerminalTab(props: ComponentProps<typeof TerminalTab>) {
  return (
    <Suspense fallback={<LoadingDocument />}>
      <TerminalTab {...props} />
    </Suspense>
  );
}
