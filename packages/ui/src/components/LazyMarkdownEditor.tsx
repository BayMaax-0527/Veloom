import { lazy, Suspense, type ComponentProps } from "react";
import { useT } from "../app/UseLocale.js";

const Markdown = lazy(async () => ({ default: (await import("./MarkdownEditor.js")).MarkdownEditor }));

export function MarkdownEditor(props: ComponentProps<typeof Markdown>) {
  const { t } = useT();
  return (
    <Suspense
      fallback={
        <div className="dp-placeholder" role="status">
          {t("cm.md.loadingView")}
        </div>
      }
    >
      <Markdown {...props} />
    </Suspense>
  );
}
