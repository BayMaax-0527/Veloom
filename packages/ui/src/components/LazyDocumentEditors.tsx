import React, { lazy, Suspense, type ComponentProps } from "react";

const Markdown = lazy(async () => ({ default: (await import("./MarkdownEditor.js")).MarkdownEditor }));
const MindMap = lazy(async () => ({ default: (await import("./MindMapCanvas.js")).MindMapCanvas }));
const Office = lazy(async () => ({ default: (await import("./OfficeDocPreview.js")).OfficeDocPreview }));

function LoadingDocument() {
  return <div className="dp-placeholder" role="status">正在加载文档…</div>;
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
