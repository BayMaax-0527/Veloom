import React, { lazy, Suspense, type ComponentProps } from "react";

const Markdown = lazy(async () => ({ default: (await import("./MarkdownEditor.js")).MarkdownEditor }));
const MindMap = lazy(async () => ({ default: (await import("./MindMapCanvas.js")).MindMapCanvas }));
const Office = lazy(async () => ({ default: (await import("./OfficeDocPreview.js")).OfficeDocPreview }));
const CodeEditor = lazy(async () => ({ default: (await import("./CodeFileEditor.js")).CodeFileEditor }));
const TerminalTab = lazy(async () => ({ default: (await import("./RightTerminalTab.js")).RightTerminalTab }));

function LoadingDocument() {
  return <div className="dp-placeholder" role="status">正在加载视图…</div>;
}

export function MarkdownEditor(props: ComponentProps<typeof Markdown>) {
  return <Suspense fallback={<LoadingDocument />}><Markdown {...props} /></Suspense>;
}

export function MindMapCanvas(props: ComponentProps<typeof MindMap>) {
  return <Suspense fallback={<LoadingDocument />}><MindMap {...props} /></Suspense>;
}

export function OfficeDocPreview(props: ComponentProps<typeof Office>) {
  return <Suspense fallback={<LoadingDocument />}><Office {...props} /></Suspense>;
}

export function CodeFileEditor(props: ComponentProps<typeof CodeEditor>) {
  return <Suspense fallback={<LoadingDocument />}><CodeEditor {...props} /></Suspense>;
}

export function RightTerminalTab(props: ComponentProps<typeof TerminalTab>) {
  return <Suspense fallback={<LoadingDocument />}><TerminalTab {...props} /></Suspense>;
}
