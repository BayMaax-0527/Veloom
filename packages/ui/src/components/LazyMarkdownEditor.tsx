import { lazy, Suspense, type ComponentProps } from "react";

const Markdown = lazy(async () => ({ default: (await import("./MarkdownEditor.js")).MarkdownEditor }));

export function MarkdownEditor(props: ComponentProps<typeof Markdown>) {
  return (
    <Suspense
      fallback={
        <div className="dp-placeholder" role="status">
          正在加载视图…
        </div>
      }
    >
      <Markdown {...props} />
    </Suspense>
  );
}
